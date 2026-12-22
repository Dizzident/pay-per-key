/**
 * A search index anyone can rebuild, split into shards that paid nodes store
 * and serve (docs/DISTRIBUTED_SEARCH.md). Built only from public NIP-71 video
 * events (and creators' names), so anyone can rebuild it and check a node.
 *
 * Layout:
 * - Documents get numbers in a fixed order (newest first, then by address),
 *   and are kept, as the signed Nostr events themselves, in **doc shards** of
 *   `docsPerShard` each.
 * - Every word of a title, tag, creator name or description, and every
 *   prefix of it from `minPrefix` letters, is a **term**. A term's entry
 *   lists the documents it occurs in, each with 8 bits: in which fields it is
 *   the whole word (bits 0-3: title, tags, creator, description) and in which
 *   a word starts with it (bits 4-7). From these the client ranks exactly as
 *   the on-device index does (src/tube/search-index.ts).
 * - Entries are spread over **term shards** by a hash of the term, sorted
 *   within each shard.
 * - Each shard is a Merkle tree (RFC 6962 hashing: 0x00 leaves, 0x01 nodes,
 *   as src/lib/merkle.ts) over its records. A node proves a term's entry, or
 *   its absence (the two neighbours around where it would be), and a
 *   document, against the shard's root.
 * - Shards are packed into **packs**, the pieces storage hosts are paid to
 *   keep (src/tube/storage.ts: a Merkle root over 4 KiB chunks).
 * - The **manifest** lists every shard's hash, root, size and place, and
 *   every pack. Its sha256 is what the publisher signs, in a Nostr event
 *   (kind 30069, below). Everything else is checked against it.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { verifyEvent } from 'nostr-tools/pure';
import { tokens } from '../search-index.ts';
import { parseVideo, sign, type NostrEvent, type VideoInfo } from '../nostr.ts';
import { merkleRoot } from '../../lib/merkle.ts';

/** pay-per-key (non-standard), addressable per (publisher, index name): "this is my index of these events", pinning its manifest's sha256. */
export const KIND_INDEX = 30069;
/** pay-per-key (non-standard), replaceable per node: "I serve these indexes, at these prices", with its OHTTP gateway keys. */
export const KIND_SEARCH_NODE = 10069;
export const TOKENIZER = 'ppk-tokens-1';
/**
 * Packs are at most this large by default: half of one OHTTP message (16 MiB,
 * src/lib/ohttp.ts), so a full copy can be fetched through the relay, pack by
 * pack, with room for the encapsulation.
 */
export const DEFAULT_PACK_BYTES = 8 * 1024 * 1024;

/** Field bits: whole word (0-3), a word starting with the term (4-7). */
export const F = { title: 0, tags: 1, creator: 2, summary: 3 } as const;
const WEIGHT = [3, 2.5, 2, 1];
const PREFIX = 4;

// ------------------------------------------------------------------ bytes

const enc = new TextEncoder();
const dec = new TextDecoder();

function putVarint(out: Growable, n: number) {
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
}
function readVarint(b: Uint8Array, at: { i: number }): number {
  let n = 0;
  let mul = 1;
  for (;;) {
    if (at.i >= b.length) throw new Error('truncated varint');
    const x = b[at.i++]!;
    n += (x & 0x7f) * mul;
    if (x < 0x80) return n;
    mul *= 128;
    if (mul > 2 ** 49) throw new Error('varint too long');
  }
}

/** A byte buffer that grows. */
export class Growable {
  bytes: Uint8Array;
  length = 0;
  constructor(cap = 16) {
    this.bytes = new Uint8Array(cap);
  }
  private room(n: number) {
    if (this.length + n <= this.bytes.length) return;
    let cap = this.bytes.length * 2;
    while (cap < this.length + n) cap *= 2;
    const b = new Uint8Array(cap);
    b.set(this.bytes.subarray(0, this.length));
    this.bytes = b;
  }
  push(x: number) {
    this.room(1);
    this.bytes[this.length++] = x;
  }
  append(b: Uint8Array) {
    this.room(b.length);
    this.bytes.set(b, this.length);
    this.length += b.length;
  }
  done(): Uint8Array {
    return this.bytes.slice(0, this.length);
  }
}

/** Records joined into one shard file: each prefixed by its length. */
export function joinRecords(records: Uint8Array[]): Uint8Array {
  const g = new Growable(records.reduce((t, r) => t + r.length + 4, 16));
  for (const r of records) {
    putVarint(g, r.length);
    g.append(r);
  }
  return g.done();
}
export function splitRecords(file: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const at = { i: 0 };
  while (at.i < file.length) {
    const n = readVarint(file, at);
    if (at.i + n > file.length) throw new Error('truncated record');
    out.push(file.subarray(at.i, at.i + n));
    at.i += n;
  }
  return out;
}

// ------------------------------------------------------------------ term entries

/** One term's entry: the documents it occurs in (ascending) and, for each, its field bits. */
export interface Entry {
  term: string;
  docs: number[];
  bits: number[];
}

export function encodeEntry(term: string, posting: Uint8Array, count: number): Uint8Array {
  const t = enc.encode(term);
  const g = new Growable(t.length + posting.length + 8);
  putVarint(g, t.length);
  g.append(t);
  putVarint(g, count);
  g.append(posting);
  return g.done();
}

/** The term an encoded entry is for (without decoding its postings). */
export function entryTerm(b: Uint8Array): string {
  const at = { i: 0 };
  const n = readVarint(b, at);
  return dec.decode(b.subarray(at.i, at.i + n));
}

export function decodeEntry(b: Uint8Array): Entry {
  const at = { i: 0 };
  const n = readVarint(b, at);
  const term = dec.decode(b.subarray(at.i, at.i + n));
  at.i += n;
  const count = readVarint(b, at);
  const docs: number[] = [];
  const bits: number[] = [];
  let doc = 0;
  for (let k = 0; k < count; k++) {
    doc += readVarint(b, at);
    if (k > 0 && docs.length && doc <= docs.at(-1)!) throw new Error('postings out of order');
    if (at.i >= b.length) throw new Error('truncated posting');
    docs.push(doc);
    bits.push(b[at.i++]!);
  }
  if (at.i !== b.length) throw new Error('trailing bytes in entry');
  return { term, docs, bits };
}

/** Which term shard a term lives in: a hash of the term, so a shard is a random mix of unrelated words. */
export function shardOf(term: string, shards: number): number {
  const h = sha256(utf8ToBytes(`ppk-dsearch-term\0${term}`));
  return (((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0) % shards;
}

// ------------------------------------------------------------------ Merkle trees over records

const leafHash = (rec: Uint8Array) => {
  const b = new Uint8Array(rec.length + 1);
  b.set(rec, 1);
  return sha256(b);
};
function nodeHash(l: Uint8Array, r: Uint8Array) {
  const b = new Uint8Array(65);
  b[0] = 1;
  b.set(l, 1);
  b.set(r, 33);
  return sha256(b);
}
/** Every level of the tree, leaves first; an odd node is carried up unchanged (as src/lib/merkle.ts). */
export function treeLevels(records: Uint8Array[]): Uint8Array[][] {
  const out: Uint8Array[][] = [records.map(leafHash)];
  if (!records.length) return [[new Uint8Array(32)]];
  while (out.at(-1)!.length > 1) {
    const prev = out.at(-1)!;
    const next: Uint8Array[] = [];
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? nodeHash(prev[i]!, prev[i + 1]!) : prev[i]!);
    out.push(next);
  }
  return out;
}
export const treeRoot = (levels: Uint8Array[][]) => bytesToHex(levels.at(-1)![0]!);

export function pathOf(levels: Uint8Array[][], index: number): string[] {
  const path: string[] = [];
  let i = index;
  for (let l = 0; l < levels.length - 1; l++) {
    const sib = i ^ 1;
    if (sib < levels[l]!.length) path.push(bytesToHex(levels[l]![sib]!));
    i >>= 1;
  }
  return path;
}

/** Is `rec` record `index` of `count` under `root`? */
export function verifyRecord(root: string, count: number, index: number, rec: Uint8Array, path: string[]): boolean {
  try {
    if (!Number.isInteger(index) || index < 0 || index >= count) return false;
    let h = leafHash(rec);
    let i = index;
    let width = count;
    let used = 0;
    while (width > 1) {
      const sib = i ^ 1;
      if (sib < width) {
        const s = path[used++];
        if (!s || !/^[0-9a-f]{64}$/.test(s)) return false;
        h = i & 1 ? nodeHash(hexToBytes(s), h) : nodeHash(h, hexToBytes(s));
      }
      i >>= 1;
      width = Math.ceil(width / 2);
    }
    return used === path.length && bytesToHex(h) === root;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ documents

/** A document as stored: the signed video event, and the creator's name it was indexed under. */
export interface DocRecord {
  e: NostrEvent;
  n: string;
}
export const encodeDoc = (d: DocRecord) => enc.encode(JSON.stringify({ e: d.e, n: d.n }));
export function decodeDoc(b: Uint8Array): DocRecord {
  const d = JSON.parse(dec.decode(b)) as DocRecord;
  if (!d || typeof d !== 'object' || !d.e || typeof d.n !== 'string') throw new Error('not a document record');
  return d;
}

/**
 * The field bits a document has for term `s` (what its entry must say), or 0
 * if it has no entry for it: as IndexBuilder.add sets them.
 */
export function docBits(fields: string[][], s: string, minPrefix = 2): number {
  let bits = 0;
  for (let f = 0; f < 4; f++) {
    for (const w of fields[f]!) {
      if (w === s) bits |= (1 << f) | (s.length >= 2 ? 1 << (f + PREFIX) : 0);
      else if (s.length >= Math.max(2, minPrefix) && w.startsWith(s)) bits |= 1 << (f + PREFIX);
    }
  }
  return bits;
}

/** A video's four fields, tokenized as the on-device index does. */
export function fieldsOf(v: Pick<VideoInfo, 'title' | 'hashtags' | 'summary'>, name: string): string[][] {
  return [tokens(v.title), v.hashtags.flatMap(tokens), tokens(name), tokens(v.summary)];
}

// ------------------------------------------------------------------ the manifest and the signed commitment

/** A shard: [sha256 of its file, Merkle root of its records, records, bytes, pack, offset in the pack]. */
export type ShardRef = [sha: string, root: string, count: number, size: number, pack: number, offset: number];

export interface Manifest {
  v: 1;
  tokenizer: string;
  /** Unix seconds. */
  createdAt: number;
  docs: number;
  terms: number;
  minPrefix: number;
  docsPerShard: number;
  termShards: ShardRef[];
  docShards: ShardRef[];
  /** The pieces storage hosts keep: [sha256, bytes, Merkle root over 4 KiB chunks (src/lib/merkle.ts)]. */
  packs: [sha: string, size: number, chunkRoot: string][];
  /** Shards are padded to these sizes when served whole (so their size does not tell them apart). */
  pad: { term: number; doc: number };
  /** sha256 over the sorted ids of every event included: rebuilding from the same events gives the same index. */
  sources: string;
}

export const manifestBytes = (m: Manifest) => enc.encode(JSON.stringify(m));
export const sha256Hex = (b: Uint8Array) => bytesToHex(sha256(b));

/** The publisher's signed commitment: an addressable event naming the manifest by hash. */
export function indexEvent(name: string, m: Manifest, sk: string, created_at?: number): NostrEvent {
  return sign(
    {
      kind: KIND_INDEX,
      content: '',
      tags: [
        ['d', name],
        ['x', sha256Hex(manifestBytes(m))],
        ['docs', String(m.docs)],
        ['terms', String(m.terms)],
        ['sources', m.sources],
        ['tokenizer', m.tokenizer],
        ['alt', `Search index of ${m.docs} pay-per-key videos (manifest sha256 in the x tag)`],
      ],
      ...(created_at !== undefined && { created_at }),
    },
    sk,
  );
}

export interface IndexCommitment {
  publisher: string;
  name: string;
  manifestSha: string;
  docs: number;
  createdAt: number;
  event: NostrEvent;
}

export function parseIndexEvent(ev: NostrEvent): IndexCommitment | undefined {
  if (ev.kind !== KIND_INDEX || !verifyEvent(ev)) return undefined;
  const t = (k: string) => ev.tags.find((x) => x[0] === k)?.[1];
  const x = t('x');
  if (!x || !/^[0-9a-f]{64}$/.test(x)) return undefined;
  return { publisher: ev.pubkey, name: t('d') ?? '', manifestSha: x, docs: Number(t('docs') ?? 0), createdAt: ev.created_at, event: ev };
}

/** The newest commitment per (publisher, name) among those trusted: what a client should search. */
export function latestCommitment(events: NostrEvent[], publishers: string[], name: string): IndexCommitment | undefined {
  return events
    .map(parseIndexEvent)
    .filter((c): c is IndexCommitment => !!c && publishers.includes(c.publisher) && c.name === name)
    .sort((a, b) => b.createdAt - a.createdAt || (a.event.id < b.event.id ? -1 : 1))[0];
}

// ------------------------------------------------------------------ building

export interface BuildOptions {
  /** Index prefixes of words from this many letters (2: the same matches as the on-device index). */
  minPrefix?: number;
  docsPerShard?: number;
  /** Target size of a term shard. */
  termShardBytes?: number;
  /** Largest pack (one storage piece; default DEFAULT_PACK_BYTES). */
  packBytes?: number;
  createdAt?: number;
}

export interface BuiltIndex {
  manifest: Manifest;
  manifestSha: string;
  termShards: Uint8Array[];
  docShards: Uint8Array[];
  packs: Uint8Array[];
}

/**
 * Builds an index from documents added in their final order (newest first).
 * `buildIndex` sorts and adds; the measurement script adds synthetic
 * documents directly.
 */
export class IndexBuilder {
  private readonly postings = new Map<string, { g: Growable; last: number; n: number }>();
  private readonly docRecords: Uint8Array[] = [];
  private readonly docShardFiles: Uint8Array[] = [];
  private readonly ids: string[] = [];
  readonly minPrefix: number;
  readonly docsPerShard: number;

  constructor(private readonly o: BuildOptions = {}) {
    this.minPrefix = o.minPrefix ?? 2;
    this.docsPerShard = o.docsPerShard ?? 128;
  }

  get docs() {
    return this.ids.length;
  }

  /** Add the next document (numbered in the order added). */
  add(v: Pick<VideoInfo, 'title' | 'hashtags' | 'summary' | 'event'>, name: string) {
    const no = this.ids.length;
    this.ids.push(v.event.id);
    const fields = fieldsOf(v, name);
    const mine = new Map<string, number>();
    const or = (s: string, b: number) => mine.set(s, (mine.get(s) ?? 0) | b);
    for (let f = 0; f < 4; f++) {
      for (const w of fields[f]!) {
        or(w, (1 << f) | (w.length >= 2 ? 1 << (f + PREFIX) : 0));
        for (let k = Math.max(2, this.minPrefix); k < w.length; k++) {
          const s = w.slice(0, k);
          if (/[\ud800-\udbff]$/.test(s)) continue; // never ends inside a character
          or(s, 1 << (f + PREFIX));
        }
      }
    }
    for (const [s, bits] of mine) {
      let p = this.postings.get(s);
      if (!p) this.postings.set(s, (p = { g: new Growable(8), last: 0, n: 0 }));
      putVarint(p.g, no - p.last);
      p.g.push(bits);
      p.last = no;
      p.n++;
    }
    this.docRecords.push(encodeDoc({ e: v.event, n: name }));
    if (this.docRecords.length === this.docsPerShard) this.flushDocs();
  }

  private flushDocs() {
    if (!this.docRecords.length) return;
    this.docShardFiles.push(joinRecords(this.docRecords));
    this.docRecords.length = 0;
  }

  finish(): BuiltIndex {
    this.flushDocs();
    // Term entries, then shards of about termShardBytes.
    let total = 0;
    const entries: { term: string; bytes: Uint8Array }[] = [];
    for (const [term, p] of this.postings) {
      const bytes = encodeEntry(term, p.g.done(), p.n);
      total += bytes.length + 3;
      entries.push({ term, bytes });
    }
    this.postings.clear();
    const S = Math.max(1, Math.ceil(total / (this.o.termShardBytes ?? 64 * 1024)));
    const byShard: { term: string; bytes: Uint8Array }[][] = Array.from({ length: S }, () => []);
    for (const e of entries) byShard[shardOf(e.term, S)]!.push(e);
    const termShards: Uint8Array[] = [];
    const termRoots: string[] = [];
    const termCounts: number[] = [];
    for (const list of byShard) {
      list.sort((a, b) => (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
      const recs = list.map((e) => e.bytes);
      termShards.push(joinRecords(recs));
      termRoots.push(treeRoot(treeLevels(recs)));
      termCounts.push(recs.length);
    }
    const docShards = this.docShardFiles;
    const docRoots = docShards.map((f) => treeRoot(treeLevels(splitRecords(f))));
    // Packs: shards in order (term shards, then doc shards), cut at packBytes.
    const packMax = this.o.packBytes ?? DEFAULT_PACK_BYTES;
    const packs: Uint8Array[] = [];
    let cur: Uint8Array[] = [];
    let curSize = 0;
    const place = (f: Uint8Array): [number, number] => {
      if (curSize && curSize + f.length > packMax) {
        packs.push(concat(cur));
        cur = [];
        curSize = 0;
      }
      const at: [number, number] = [packs.length, curSize];
      cur.push(f);
      curSize += f.length;
      return at;
    };
    const termRefs: ShardRef[] = termShards.map((f, i) => [sha256Hex(f), termRoots[i]!, termCounts[i]!, f.length, ...place(f)]);
    const docRefs: ShardRef[] = docShards.map((f, i) => [sha256Hex(f), docRoots[i]!, splitRecords(f).length, f.length, ...place(f)]);
    if (cur.length) packs.push(concat(cur));
    const manifest: Manifest = {
      v: 1,
      tokenizer: TOKENIZER,
      createdAt: this.o.createdAt ?? Math.floor(Date.now() / 1000),
      docs: this.ids.length,
      terms: entries.length,
      minPrefix: this.minPrefix,
      docsPerShard: this.docsPerShard,
      termShards: termRefs,
      docShards: docRefs,
      packs: packs.map((p) => [sha256Hex(p), p.length, merkleRoot(p)]),
      pad: { term: Math.max(0, ...termShards.map((f) => f.length)), doc: Math.max(0, ...docShards.map((f) => f.length)) },
      sources: sha256Hex(enc.encode([...this.ids].sort().join(','))),
    };
    return { manifest, manifestSha: sha256Hex(manifestBytes(manifest)), termShards, docShards, packs };
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((t, p) => t + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The document order: newest first, then by address (the on-device index breaks score ties by newest). */
export function docOrder(videos: VideoInfo[]): VideoInfo[] {
  const latest = new Map<string, VideoInfo>();
  for (const v of videos) {
    const old = latest.get(v.address);
    if (!old || old.event.created_at < v.event.created_at) latest.set(v.address, v);
  }
  return [...latest.values()].sort((a, b) => b.publishedAt - a.publishedAt || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
}

/** Build the index of these video events (with their creators' names): deterministic, so anyone can rebuild it. */
export function buildIndex(videos: VideoInfo[], names: Map<string, string> | Record<string, string>, o: BuildOptions = {}): BuiltIndex {
  const name = (pk: string) => (names instanceof Map ? names.get(pk) : names[pk]) ?? '';
  const b = new IndexBuilder(o);
  for (const v of docOrder(videos)) b.add(v, name(v.pubkey));
  return b.finish();
}

// ------------------------------------------------------------------ queries and ranking (the same as LocalIndex.search)

export interface QueryTerm {
  t: string;
  tagOnly: boolean;
}
export function parseQuery(query: string): { terms: QueryTerm[]; phrase: string; lookups: string[] } {
  const raw = query.trim().split(/\s+/).filter(Boolean);
  const terms = raw.flatMap((w) => (w.startsWith('#') ? tokens(w.slice(1)).map((t) => ({ t, tagOnly: true })) : tokens(w).map((t) => ({ t, tagOnly: false }))));
  const phrase = tokens(query.replace(/#/g, '')).join(' ');
  return { terms, phrase, lookups: [...new Set(terms.map((x) => x.t))] };
}

/** One query word's score for a document with these field bits: the best field, whole word or (0.6×) prefix. */
export function termScore(bits: number, q: QueryTerm): number {
  const fields = q.tagOnly ? [F.tags] : [F.title, F.tags, F.creator, F.summary];
  let best = 0;
  for (const f of fields) {
    const w = q.tagOnly ? 3 : WEIGHT[f]!;
    if (bits & (1 << f)) best = Math.max(best, w);
    else if (q.t.length >= 2 && bits & (1 << (f + PREFIX))) best = Math.max(best, w * 0.6);
  }
  return best;
}

export interface Candidate {
  no: number;
  base: number;
}

/** Documents matching every word, with their scores before the title-phrase bonus, best first (ties: lower number = newer). */
export function candidates(terms: QueryTerm[], entries: Map<string, Entry | null>): Candidate[] {
  if (!terms.length) return [];
  const lists = terms.map((q) => ({ q, e: entries.get(q.t) }));
  if (lists.some((l) => !l.e)) return [];
  const maps = lists.map((l) => {
    const m = new Map<number, number>();
    l.e!.docs.forEach((d, i) => {
      const s = termScore(l.e!.bits[i]!, l.q);
      if (s > 0) m.set(d, s);
    });
    return m;
  });
  const smallest = maps.reduce((a, b) => (b.size < a.size ? b : a));
  const out: Candidate[] = [];
  for (const d of smallest.keys()) {
    let base = 0;
    let all = true;
    for (const m of maps) {
      const s = m.get(d);
      if (!s) {
        all = false;
        break;
      }
      base += s;
    }
    if (all) out.push({ no: d, base });
  }
  return out.sort((a, b) => b.base - a.base || a.no - b.no);
}

/** The title-phrase bonus (on-device: +2 when several words appear as a phrase in the title). */
export const PHRASE_BONUS = 2;

/**
 * Which candidates' documents are needed to rank the top `limit` exactly:
 * the top `limit`, and any that the phrase bonus could lift into it. At most
 * `cap` (beyond it the order is approximate).
 */
export function docsNeeded(cs: Candidate[], limit: number, multiWord: boolean, cap = limit * 4): number[] {
  if (cs.length <= limit) return cs.map((c) => c.no);
  const floor = cs[limit - 1]!.base - (multiWord ? PHRASE_BONUS : 0);
  return cs
    .filter((c, i) => i < limit || c.base >= floor)
    .slice(0, cap)
    .map((c) => c.no);
}

export interface RankedHit {
  no: number;
  v: VideoInfo;
  name: string;
  score: number;
}

/** Final order: base score plus the phrase bonus, then newest (lower number). */
export function rank(cs: Candidate[], docs: Map<number, DocRecord>, phrase: string, multiWord: boolean, limit: number): RankedHit[] {
  const out: RankedHit[] = [];
  for (const c of cs) {
    const d = docs.get(c.no);
    if (!d) continue;
    const v = parseVideo(d.e);
    if (!v) continue;
    const bonus = multiWord && phrase && tokens(v.title).join(' ').includes(phrase) ? PHRASE_BONUS : 0;
    out.push({ no: c.no, v, name: d.n, score: c.base + bonus });
  }
  return out.sort((a, b) => b.score - a.score || a.no - b.no).slice(0, limit);
}
