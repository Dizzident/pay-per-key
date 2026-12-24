/**
 * A search index anyone can rebuild, split into shards that paid nodes store
 * and serve (docs/DISTRIBUTED_SEARCH.md). Built only from public NIP-71 video
 * events (and creators' names), so anyone can rebuild it and check a node.
 *
 * Layout:
 * - The index is a list of **segments**. The first build makes one; each
 *   later version keeps every segment as it is and appends one with the
 *   documents new or changed since (append-only: a client that holds the
 *   earlier packs fetches only the new ones). Now and then the newest
 *   segments are merged (`mergeFactor`), so they stay few.
 * - Every document has a **slot**: lower is newer, and ranking ties go to
 *   the lower slot. A fresh build numbers documents 0, 1, 2… newest first
 *   (then by address); a later version numbers its new documents below
 *   every earlier slot; an edited video keeps its slot.
 * - Within a segment, documents are kept in slot order, as the signed Nostr
 *   events themselves, in **doc shards** of `docsPerShard` each.
 * - Every word of a title, tag, creator name or description, and every
 *   prefix of it from `minPrefix` letters, is a **term**. A term's entry in
 *   a segment lists the documents it occurs in (slots, relative to the
 *   segment's lowest), each with 8 bits: in which fields it is the whole
 *   word (bits 0-3: title, tags, creator, description) and in which a word
 *   starts with it (bits 4-7). From these the client ranks exactly as the
 *   on-device index does (src/tube/search-index.ts).
 * - Entries are spread over a segment's **term shards** by a hash of the
 *   term, sorted within each shard. An entry larger than an eighth of the
 *   index's **piece** size is split, in slot order, into pieces of at most
 *   that size: a header record (where each piece starts, how many it holds,
 *   the OR of their bits) and the pieces after it, each a record of its own.
 *   A 'query' answer is made of such records (src/tube/dsearch/answer.ts).
 * - Each shard is a Merkle tree (RFC 6962 hashing: 0x00 leaves, 0x01 nodes,
 *   as src/lib/merkle.ts) over its records. A node proves a term's header
 *   and pieces, or its absence (the two neighbours around where it would
 *   be), and a document, against the shard's root.
 * - A segment's shards are packed into its own **packs**, the pieces storage
 *   hosts are paid to keep (src/tube/storage.ts: a Merkle root over 4 KiB
 *   chunks).
 * - The **manifest** lists every segment (its slots, and every shard's
 *   hash, root, size, place, largest record and largest header), every pack, which copies
 *   are dead (edited or removed since), the piece size and the one size of
 *   every 'query' answer. Its sha256 is what the publisher signs, in a
 *   Nostr event (kind 30069, below). Everything else is checked against it.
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
export const TOKENIZER = 'ppk-tokens-3';
/**
 * The manifest's form: 3 since ShardRef's largest header ([7]) and TOKENIZER ppk-tokens-3, together.
 * A client reads only this form with this tokenizer, and an update starts only from such an index:
 * one built by an earlier build (v2, of either) would be read as the publisher's mistake.
 */
export const MANIFEST_V = 3;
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

/** A node, or the publisher, caught: an answer or an index that does not match what is signed. */
export class IntegrityError extends Error {
  constructor(
    readonly who: 'node' | 'publisher',
    msg: string,
    readonly node?: string,
  ) {
    super(msg);
  }
}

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

// ------------------------------------------------------------------ term entries, split into pieces

/** One term's entry: the documents it occurs in (ascending) and, for each, its field bits. */
export interface Entry {
  term: string;
  docs: number[];
  bits: number[];
}

/**
 * Default largest term record: an entry larger than about this is split into
 * pieces of at most this size, each a record of its own with its own Merkle
 * proof. Fixed-size records are what one fixed-size 'query' answer is made
 * of, and what a PIR database (one value per key, padded to one size) could
 * hold.
 */
export const DEFAULT_PIECE_BYTES = 4096;
/**
 * Default size of every 'query' answer: room for the words' headers, the
 * pieces that decide the top results, and those results' signed events.
 * docs/DISTRIBUTED_SEARCH.md measures what each size proves.
 */
export const DEFAULT_ANSWER_BYTES = 256 * 1024;
/**
 * The longest word (in UTF-16 units) indexed whole, and the longest prefix: a
 * longer word is indexed by its prefixes up to this length only. A 'query'
 * looks up no longer word (src/tube/dsearch/node.ts refuses one). Without
 * it, one creator's very long word would add a key of every length up to
 * its own, and one over a piece long could not be stored at all.
 */
export const MAX_TERM = 100;
/**
 * The most distinct terms one document adds to the index. A video's words and
 * their prefixes come to a few hundred (the synthetic catalogue: at most 465;
 * a description of 5,000 characters, every word different: 3,563); without
 * a cap, one event of 600 distinct 100-letter words added about 59,000, and
 * grew a 400-video index from 476 KB to 4 MB. Above the cap a document
 * keeps, in this order, its whole words, then its prefixes shortest first
 * (docTerms).
 */
export const MAX_DOC_TERMS = 4096;

/**
 * Every record of a term shard has a key, (term, part): part 0 is the term's
 * header, parts 1… its pieces. Records are sorted by key.
 *
 *   header: key, varint count, varint pieces,
 *           then, if pieces = 0, the postings themselves (inline),
 *           else per piece: varint (its first document − the previous piece's), byte OR of its bits, varint count
 *   piece:  key, varint count, postings
 *   postings: (varint gap from the previous document, from 0 for the first; byte bits)*
 */
export interface RecordKey {
  term: string;
  part: number;
}
function putKey(g: Growable, term: string, part: number) {
  const t = enc.encode(term);
  putVarint(g, t.length);
  g.append(t);
  putVarint(g, part);
}
function readKey(b: Uint8Array, at: { i: number }): RecordKey {
  const n = readVarint(b, at);
  if (at.i + n > b.length) throw new Error('truncated key');
  const term = dec.decode(b.subarray(at.i, at.i + n));
  at.i += n;
  return { term, part: readVarint(b, at) };
}
/** A record's key (without decoding the rest). */
export const recordKey = (b: Uint8Array): RecordKey => readKey(b, { i: 0 });
/** The term a record is for. */
export const entryTerm = (b: Uint8Array) => recordKey(b).term;
export const compareKeys = (a: RecordKey, b: RecordKey) => (a.term < b.term ? -1 : a.term > b.term ? 1 : a.part - b.part);

function readPostings(b: Uint8Array, at: { i: number }, count: number): { docs: number[]; bits: number[] } {
  const docs: number[] = [];
  const bits: number[] = [];
  let doc = 0;
  for (let k = 0; k < count; k++) {
    doc += readVarint(b, at);
    if (k > 0 && doc <= docs.at(-1)!) throw new Error('postings out of order');
    if (at.i >= b.length) throw new Error('truncated posting');
    docs.push(doc);
    bits.push(b[at.i++]!);
  }
  return { docs, bits };
}

/** A term's header: its whole entry when small (inline), or where its pieces are. */
export interface Header {
  term: string;
  count: number;
  inline?: { docs: number[]; bits: number[] };
  /** Each piece: its first document, the OR of its documents' bits, how many. */
  pieces?: { first: number; or: number; count: number }[];
}
export function decodeHeader(b: Uint8Array): Header {
  const at = { i: 0 };
  const { term, part } = readKey(b, at);
  if (part !== 0) throw new Error('not a header');
  const count = readVarint(b, at);
  const n = readVarint(b, at);
  let h: Header;
  if (n === 0) h = { term, count, inline: readPostings(b, at, count) };
  else {
    const pieces: { first: number; or: number; count: number }[] = [];
    let first = 0;
    let total = 0;
    for (let j = 0; j < n; j++) {
      const gap = readVarint(b, at);
      if (j > 0 && gap === 0) throw new Error('pieces out of order');
      first += gap;
      if (at.i >= b.length) throw new Error('truncated header');
      const or = b[at.i++]!;
      const c = readVarint(b, at);
      if (c === 0) throw new Error('an empty piece');
      total += c;
      pieces.push({ first, or, count: c });
    }
    if (total !== count) throw new Error('pieces do not add up');
    h = { term, count, pieces };
  }
  if (at.i !== b.length) throw new Error('trailing bytes in header');
  return h;
}

/** A piece of a term's entry. */
export interface Piece {
  term: string;
  part: number;
  docs: number[];
  bits: number[];
}
export function decodePiece(b: Uint8Array): Piece {
  const at = { i: 0 };
  const { term, part } = readKey(b, at);
  if (part < 1) throw new Error('not a piece');
  const p = readPostings(b, at, readVarint(b, at));
  if (at.i !== b.length) throw new Error('trailing bytes in piece');
  return { term, part, ...p };
}

/**
 * Does piece `p` say what the header says of it: its documents in its
 * range, as many, with exactly the OR of bits the header gives?
 */
export function pieceFits(h: Header, p: Piece): boolean {
  const j = p.part - 1;
  const d = h.pieces?.[j];
  if (!d || p.term !== h.term || p.docs.length !== d.count || p.docs[0] !== d.first) return false;
  const next = h.pieces![j + 1]?.first ?? Infinity;
  if (p.docs.at(-1)! >= next) return false;
  return p.bits.reduce((o, x) => o | x, 0) === d.or;
}

/** A whole entry from its header and every piece (in order). */
export function assembleEntry(h: Header, pieces: Piece[]): Entry {
  if (h.inline) return { term: h.term, docs: h.inline.docs, bits: h.inline.bits };
  if (pieces.length !== h.pieces!.length || pieces.some((p, j) => p.part !== j + 1 || !pieceFits(h, p))) throw new Error(`pieces of "${h.term}" do not match its header`);
  return { term: h.term, docs: pieces.flatMap((p) => p.docs), bits: pieces.flatMap((p) => p.bits) };
}

/** A term's entry (posting bytes as IndexBuilder accumulates them) as its records: a header, and pieces when large. */
export function termRecords(term: string, postings: Uint8Array, count: number, pieceBytes: number): Uint8Array[] {
  const inline = new Growable(postings.length + 16);
  putKey(inline, term, 0);
  putVarint(inline, count);
  putVarint(inline, 0);
  inline.append(postings);
  // Small entries stay whole: one record. (An eighth of a piece: larger ones are split, so a
  // 'query' answer can hold a header and leave out the pieces it does not need.)
  if (inline.length <= Math.max(64, pieceBytes >> 3)) return [inline.done()];
  const { docs, bits } = readPostings(postings, { i: 0 }, count);
  const vlen = (n: number) => (n < 0x80 ? 1 : n < 0x4000 ? 2 : n < 0x200000 ? 3 : n < 0x10000000 ? 4 : 5);
  const termLen = enc.encode(term).length;
  const pieces: { docs: number[]; bits: number[]; or: number }[] = [];
  let i = 0;
  while (i < docs.length) {
    // The key, and room for the count's varint (at most 3 bytes: a piece holds fewer than 2^21 postings).
    const fixed = vlen(termLen) + termLen + vlen(pieces.length + 1) + 3;
    const start = i;
    let size = fixed;
    let prev = 0;
    let or = 0;
    while (i < docs.length) {
      const n = vlen(docs[i]! - prev) + 1;
      if (i > start && size + n > pieceBytes) break;
      size += n;
      or |= bits[i]!;
      prev = docs[i]!;
      i++;
    }
    pieces.push({ docs: docs.slice(start, i), bits: bits.slice(start, i), or });
  }
  const out: Uint8Array[] = [];
  const header = new Growable(16 + pieces.length * 6);
  putKey(header, term, 0);
  putVarint(header, count);
  putVarint(header, pieces.length);
  let first = 0;
  for (const p of pieces) {
    putVarint(header, p.docs[0]! - first);
    first = p.docs[0]!;
    header.push(p.or);
    putVarint(header, p.docs.length);
  }
  if (header.length > pieceBytes) throw new Error(`the entry of "${term}" needs a header of ${header.length} bytes, more than a piece (${pieceBytes}): build with larger pieces`);
  out.push(header.done());
  pieces.forEach((p, j) => {
    const g = new Growable(pieceBytes);
    putKey(g, term, j + 1);
    putVarint(g, p.docs.length);
    let prev = 0;
    p.docs.forEach((d, x) => {
      putVarint(g, d - prev);
      g.push(p.bits[x]!);
      prev = d;
    });
    // (Only a term longer than MAX_TERM, or pieces smaller than about 500 bytes, could break this.)
    if (g.length > pieceBytes) throw new Error(`a piece of "${term}" is ${g.length} bytes, more than a piece (${pieceBytes}): build with larger pieces`);
    out.push(g.done());
  });
  return out;
}

/**
 * A term's entry in one shard's records (sorted by key), or null if absent:
 * its header found by binary search, and its pieces right after it.
 */
export function findEntry(recs: Uint8Array[], term: string): Entry | null {
  let lo = 0;
  let hi = recs.length;
  const key = { term, part: 0 };
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareKeys(recordKey(recs[mid]!), key) < 0) lo = mid + 1;
    else hi = mid;
  }
  if (lo >= recs.length || entryTerm(recs[lo]!) !== term) return null;
  const h = decodeHeader(recs[lo]!);
  return assembleEntry(h, (h.pieces ?? []).map((_, j) => decodePiece(recs[lo + 1 + j]!)));
}

/** Every term's entry in one shard's records. */
export function shardEntries(recs: Uint8Array[]): Map<string, Entry> {
  const out = new Map<string, Entry>();
  for (let i = 0; i < recs.length; i++) {
    if (recordKey(recs[i]!).part !== 0) continue;
    const h = decodeHeader(recs[i]!);
    out.set(h.term, assembleEntry(h, (h.pieces ?? []).map((_, j) => decodePiece(recs[i + 1 + j]!))));
  }
  return out;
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

/** The most distinct terms a document's fields could make (below MAX_DOC_TERMS, docTerms keeps every one). */
function termsAtMost(fields: string[][], minPrefix: number): number {
  const min = Math.max(2, minPrefix);
  let n = 0;
  for (const ws of fields) for (const w of ws) n += 1 + Math.max(0, Math.min(w.length, MAX_TERM + 1) - min);
  return n;
}

/**
 * A document's terms and the field bits of each, as its entries say: every
 * word of up to MAX_TERM letters, and every shorter prefix of a word from
 * `minPrefix` letters up to MAX_TERM. More than MAX_DOC_TERMS distinct terms:
 * the first so many in this order: whole words (title, tags, creator name,
 * description, each in order), then prefixes, shortest first. (A term kept
 * still gets every bit the document gives it.)
 */
export function docTerms(fields: string[][], minPrefix = 2): Map<string, number> {
  const mine = new Map<string, number>();
  const capped = termsAtMost(fields, minPrefix) > MAX_DOC_TERMS;
  const or = (s: string, b: number) => {
    const had = mine.get(s);
    if (had === undefined && capped && mine.size >= MAX_DOC_TERMS) return;
    mine.set(s, (had ?? 0) | b);
  };
  const min = Math.max(2, minPrefix);
  const prefix = (f: number, w: string, k: number) => {
    const s = w.slice(0, k);
    if (!/[\ud800-\udbff]$/.test(s)) or(s, 1 << (f + PREFIX)); // never ends inside a character
  };
  for (let f = 0; f < 4; f++) for (const w of fields[f]!) if (w.length <= MAX_TERM) or(w, (1 << f) | (w.length >= 2 ? 1 << (f + PREFIX) : 0));
  if (!capped) {
    // Every term is kept: the order does not matter.
    for (let f = 0; f < 4; f++) for (const w of fields[f]!) for (let k = min; k < Math.min(w.length, MAX_TERM + 1); k++) prefix(f, w, k);
    return mine;
  }
  let longest = 0;
  for (const ws of fields) for (const w of ws) longest = Math.max(longest, Math.min(MAX_TERM, w.length - 1));
  for (let k = min; k <= longest; k++) for (let f = 0; f < 4; f++) for (const w of fields[f]!) if (k < w.length) prefix(f, w, k);
  return mine;
}
const cappedTerms = new WeakMap<string[][], { minPrefix: number; all: Map<string, number> }>();

/**
 * The field bits a document has for term `s` (what its entry must say), or 0
 * if it has no entry for it: as docTerms (IndexBuilder.add) sets them.
 */
export function docBits(fields: string[][], s: string, minPrefix = 2): number {
  if (termsAtMost(fields, minPrefix) > MAX_DOC_TERMS) {
    let c = cappedTerms.get(fields);
    if (c?.minPrefix !== minPrefix) cappedTerms.set(fields, (c = { minPrefix, all: docTerms(fields, minPrefix) }));
    return c.all.get(s) ?? 0;
  }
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

/**
 * A shard: [sha256 of its file, Merkle root of its records, records, bytes,
 * pack, offset in the pack, its largest record, its largest header (a term
 * shard's largest part-0 record; 0 in a document shard)]. From these, a
 * 'query' answer is filled knowing, before fetching a record, whether it
 * fits (src/tube/dsearch/answer.ts), and the client checks the same.
 */
export type ShardRef = [sha: string, root: string, count: number, size: number, pack: number, offset: number, largest: number, largestHeader: number];

/**
 * A segment: the documents one version of the index added (or several
 * versions, merged), with its own term shards, document shards and packs.
 * A new version appends a segment and keeps every earlier one as it is, so
 * a client that holds the earlier packs fetches only the new ones.
 *
 * Every document has a **slot**, a number fixed when it is first indexed:
 * lower is newer, and ties in ranking go to the lower slot. The first build
 * numbers its documents 0, 1, 2… newest first; each later version numbers
 * its new documents below every earlier slot. A new version of a video
 * (an edit) keeps the slot of the one it replaces, so it keeps its place.
 */
export interface Segment {
  /** Its lowest slot: its term entries list slots relative to this. */
  lo: number;
  /** Its slots, as [first, count] runs, ascending; its documents are kept in slot order. */
  runs: [first: number, count: number][];
  docs: number;
  terms: number;
  termShards: ShardRef[];
  docShards: ShardRef[];
  /** sha256 over the sorted ids of its events. */
  sources: string;
}

export interface Manifest {
  v: typeof MANIFEST_V;
  tokenizer: string;
  /** Unix seconds. */
  createdAt: number;
  minPrefix: number;
  docsPerShard: number;
  /** The largest term record: entries larger than about an eighth of this are split into pieces of at most this. */
  piece: number;
  /** Every 'query' answer for this index is exactly this many bytes, whatever was asked. */
  answer: number;
  /** Oldest first. */
  segments: Segment[];
  /** Copies no longer live: [segment, slot], replaced in a newer segment, or removed. */
  dead: [segment: number, slot: number][];
  /** The pieces storage hosts keep, each one segment's: [sha256, bytes, Merkle root over 4 KiB chunks (src/lib/merkle.ts)]. */
  packs: [sha: string, size: number, chunkRoot: string][];
  /** Live documents. */
  docs: number;
  /** Term entries, over every segment. */
  terms: number;
  /** sha256 over the sorted ids of every live event: rebuilding from the same events gives the same digest. */
  sources: string;
}

/**
 * Where documents live in an index: which segment holds the live copy of a
 * slot, and at which position. The client and the node both use it.
 */
export class IndexView {
  private readonly segs: { lo: number; runs: [number, number][]; starts: number[]; dead: Set<number> }[];
  constructor(readonly m: Manifest) {
    this.segs = m.segments.map((g) => {
      const starts: number[] = [];
      let t = 0;
      for (const [, c] of g.runs) starts.push(t), (t += c);
      return { lo: g.lo, runs: g.runs, starts, dead: new Set<number>() };
    });
    for (const [k, slot] of m.dead) this.segs[k]?.dead.add(slot);
  }
  /** The position of `slot` among segment k's documents, or -1. */
  pos(k: number, slot: number): number {
    const g = this.segs[k];
    if (!g) return -1;
    let lo = 0;
    let hi = g.runs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const [first, count] = g.runs[mid]!;
      if (slot < first) hi = mid - 1;
      else if (slot >= first + count) lo = mid + 1;
      else return g.starts[mid]! + slot - first;
    }
    return -1;
  }
  /** The slot at position `pos` of segment k. */
  slotAt(k: number, pos: number): number {
    const g = this.segs[k]!;
    let lo = 0;
    let hi = g.runs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (g.starts[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    return g.runs[lo]![0] + pos - g.starts[lo]!;
  }
  /** Is segment k's copy of `slot` the live one? */
  live(k: number, slot: number): boolean {
    return !this.segs[k]!.dead.has(slot);
  }
  /** The segment holding the live copy of `slot`, and its position there (newest segments first). */
  locate(slot: number): { k: number; pos: number } | undefined {
    for (let k = this.segs.length - 1; k >= 0; k--) {
      const pos = this.pos(k, slot);
      if (pos < 0) continue;
      return this.segs[k]!.dead.has(slot) ? undefined : { k, pos };
    }
    return undefined;
  }
  /** A document's shard and its index there. */
  docRef(k: number, pos: number): { ref: ShardRef; index: number } | undefined {
    const ref = this.m.segments[k]?.docShards[Math.floor(pos / this.m.docsPerShard)];
    return ref ? { ref, index: pos % this.m.docsPerShard } : undefined;
  }
  /** Segment k's lowest slot (its entries are relative to it). */
  lo(k: number): number {
    return this.segs[k]!.lo;
  }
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

/**
 * One term's entries from several segments, as one entry over slots: each
 * segment's (relative to its lowest slot) moved to slots, its dead copies
 * left out, all in slot order.
 */
export function slotEntry(term: string, view: IndexView, parts: { k: number; entry: Entry | null }[]): Entry | null {
  const pairs: [number, number][] = [];
  for (const { k, entry } of parts) {
    if (!entry) continue;
    const lo = view.lo(k);
    entry.docs.forEach((r, i) => {
      const slot = lo + r;
      if (view.live(k, slot)) pairs.push([slot, entry.bits[i]!]);
    });
  }
  if (!pairs.length) return null;
  pairs.sort((a, b) => a[0] - b[0]);
  return { term, docs: pairs.map((p) => p[0]), bits: pairs.map((p) => p[1]) };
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
  /**
   * The version this one updates. Its segments and packs are kept exactly as
   * they are; documents new or changed since go into one new segment, and
   * removed ones are marked dead.
   */
  previous?: BuiltIndex;
  /** Largest term record (default DEFAULT_PIECE_BYTES): larger entries are split into pieces. */
  pieceBytes?: number;
  /** The one size of every 'query' answer (default DEFAULT_ANSWER_BYTES). */
  answerBytes?: number;
  /**
   * Merge the newest segments when this many of them are of one size class
   * (sizes within a power of it), so that segments stay few: about this
   * many per power. 0: never merge. Default 8.
   */
  mergeFactor?: number;
}

/** One segment's shard files. */
export interface BuiltSegment {
  termShards: Uint8Array[];
  docShards: Uint8Array[];
  /** Its events' ids, in slot order (worked out from the documents when missing). */
  ids?: string[];
}

export interface BuiltIndex {
  manifest: Manifest;
  manifestSha: string;
  /** In the manifest's order (oldest first). */
  segments: BuiltSegment[];
  packs: Uint8Array[];
}

/** One segment being built: documents added in slot order, relative to its lowest slot. */
class SegmentBuilder {
  private readonly postings = new Map<string, { g: Growable; last: number; n: number }>();
  private readonly docRecords: Uint8Array[] = [];
  readonly docShardFiles: Uint8Array[] = [];
  readonly ids: string[] = [];
  readonly rels: number[] = [];

  constructor(
    private readonly minPrefix: number,
    private readonly docsPerShard: number,
  ) {}

  get docs() {
    return this.ids.length;
  }

  /** The next document, at slot lo + rel (rel ascending). */
  add(v: Pick<VideoInfo, 'title' | 'hashtags' | 'summary' | 'event'>, name: string, rel: number) {
    if (this.rels.length && rel <= this.rels.at(-1)!) throw new Error('documents must be added in slot order');
    this.rels.push(rel);
    this.ids.push(v.event.id);
    for (const [s, bits] of docTerms(fieldsOf(v, name), this.minPrefix)) {
      let p = this.postings.get(s);
      if (!p) this.postings.set(s, (p = { g: new Growable(8), last: 0, n: 0 }));
      putVarint(p.g, rel - p.last);
      p.g.push(bits);
      p.last = rel;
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

  finish(lo: number, termShardBytes: number, pieceBytes: number): SegmentData {
    this.flushDocs();
    // Term entries, then shards of about termShardBytes.
    let total = 0;
    const entries: { term: string; recs: Uint8Array[] }[] = [];
    for (const [term, p] of this.postings) {
      const recs = termRecords(term, p.g.done(), p.n, pieceBytes);
      for (const r of recs) total += r.length + 3;
      entries.push({ term, recs });
    }
    this.postings.clear();
    const S = Math.max(1, Math.ceil(total / termShardBytes));
    const byShard: { term: string; recs: Uint8Array[] }[][] = Array.from({ length: S }, () => []);
    for (const e of entries) byShard[shardOf(e.term, S)]!.push(e);
    const termShards: Uint8Array[] = [];
    const termMeta: ShardMeta[] = [];
    const largest = (recs: Uint8Array[]) => recs.reduce((x, r) => Math.max(x, r.length), 0);
    for (const list of byShard) {
      // Sorted by key: by term, a term's header then its pieces.
      list.sort((a, b) => (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
      const recs = list.flatMap((e) => e.recs);
      termShards.push(joinRecords(recs));
      termMeta.push([treeRoot(treeLevels(recs)), recs.length, largest(recs), largest(list.map((e) => e.recs[0]!))]);
    }
    const docShards = this.docShardFiles;
    const docMeta: ShardMeta[] = docShards.map((f) => {
      const recs = splitRecords(f);
      return [treeRoot(treeLevels(recs)), recs.length, largest(recs), 0];
    });
    const runs: [number, number][] = [];
    for (const r of this.rels) {
      const last = runs.at(-1);
      if (last && last[0] + last[1] === lo + r) last[1]++;
      else runs.push([lo + r, 1]);
    }
    return { lo, runs, docs: this.ids.length, terms: entries.length, termShards, termMeta, docShards, docMeta, ids: this.ids };
  }
}

/** A segment built in this version, before it is packed. */
interface SegmentData {
  lo: number;
  runs: [number, number][];
  docs: number;
  terms: number;
  termShards: Uint8Array[];
  termMeta: ShardMeta[];
  docShards: Uint8Array[];
  docMeta: ShardMeta[];
  ids: string[];
}
/** A shard's Merkle root, its records, its largest record and its largest header (0: a document shard). */
type ShardMeta = [root: string, count: number, largest: number, largestHeader: number];

/** A segment of the version before, kept as it is: its manifest entry, its shards, its packs. */
interface KeptSegment {
  seg: Segment;
  files: BuiltSegment;
  packs: { bytes: Uint8Array; entry: Manifest['packs'][number]; old: number }[];
}

/** A segment's size class, for merging: its live documents, in powers of the merge factor. */
const sizeClass = (docs: number, f: number) => (docs <= 1 ? 0 : Math.floor(Math.log(docs) / Math.log(f) + 1e-9));

/**
 * Builds a version of the index: a new segment of the documents added
 * (newest first, so the newest gets the lowest slot), and, with `previous`,
 * every segment of the version before kept as it is. `buildIndex` works out
 * what changed and calls this; the measurement script adds synthetic
 * documents directly.
 */
export class IndexBuilder {
  readonly minPrefix: number;
  readonly docsPerShard: number;
  readonly pieceBytes: number;
  private readonly seg: SegmentBuilder;
  private readonly prevView?: IndexView;
  private readonly prevLo: number;
  /** Documents of the new segment: added (fresh slots) then replacing (kept slots). */
  private fresh: { v: Pick<VideoInfo, 'title' | 'hashtags' | 'summary' | 'event'>; name: string }[] = [];
  private replacing: { slot: number; v: Pick<VideoInfo, 'title' | 'hashtags' | 'summary' | 'event'>; name: string }[] = [];
  private readonly removing: number[] = [];
  private streamed = 0;

  constructor(private readonly o: BuildOptions = {}) {
    this.minPrefix = o.minPrefix ?? o.previous?.manifest.minPrefix ?? 2;
    this.docsPerShard = o.docsPerShard ?? o.previous?.manifest.docsPerShard ?? 128;
    this.pieceBytes = o.pieceBytes ?? o.previous?.manifest.piece ?? DEFAULT_PIECE_BYTES;
    if (o.previous && (o.previous.manifest.v !== MANIFEST_V || o.previous.manifest.tokenizer !== TOKENIZER))
      throw new Error(`an update starts from an index this build made (manifest v${MANIFEST_V}, ${TOKENIZER}); this one is v${o.previous.manifest.v as number}, ${o.previous.manifest.tokenizer}: build the index anew`);
    if (o.previous && (this.minPrefix !== o.previous.manifest.minPrefix || this.docsPerShard !== o.previous.manifest.docsPerShard || this.pieceBytes !== o.previous.manifest.piece)) throw new Error('an update must keep the index\'s minPrefix, docsPerShard and piece size');
    this.seg = new SegmentBuilder(this.minPrefix, this.docsPerShard);
    if (o.previous) this.prevView = new IndexView(o.previous.manifest);
    this.prevLo = o.previous ? Math.min(0, ...o.previous.manifest.segments.map((g) => g.lo)) : 0;
  }

  /** Documents in the new segment so far. */
  get docs() {
    return this.streamed + this.fresh.length + this.replacing.length;
  }

  /**
   * Add a new document, in order: newest first. Without `previous`, it goes
   * straight into the segment (so a million need not be held at once).
   */
  add(v: Pick<VideoInfo, 'title' | 'hashtags' | 'summary' | 'event'>, name: string) {
    if (this.replacing.length) throw new Error('add new documents before replacing old ones');
    if (!this.o.previous) this.seg.add(v, name, this.streamed++);
    else this.fresh.push({ v, name });
  }

  /** A new version of the document at `slot` of the version before: it keeps that slot. */
  replace(slot: number, v: Pick<VideoInfo, 'title' | 'hashtags' | 'summary' | 'event'>, name: string) {
    if (!this.prevView?.locate(slot)) throw new Error(`slot ${slot} is not a live document of the version before`);
    this.replacing.push({ slot, v, name });
  }

  /** The document at `slot` of the version before is gone. */
  remove(slot: number) {
    if (!this.prevView?.locate(slot)) throw new Error(`slot ${slot} is not a live document of the version before`);
    this.removing.push(slot);
  }

  finish(): BuiltIndex {
    const o = this.o;
    const F = o.mergeFactor ?? 8;
    const termShardBytes = o.termShardBytes ?? 64 * 1024;
    const segs: (KeptSegment | SegmentData)[] = [];
    let dead: [number, number][] = [];
    if (o.previous) {
      const pm = o.previous.manifest;
      pm.segments.forEach((seg, k) => {
        const own = [...new Set([...seg.termShards, ...seg.docShards].map((r) => r[4]))].sort((a, b) => a - b);
        segs.push({ seg, files: o.previous!.segments[k]!, packs: own.map((i) => ({ bytes: o.previous!.packs[i]!, entry: pm.packs[i]!, old: i })) });
      });
      dead = pm.dead.map(([k, s]) => [k, s]);
      for (const slot of [...this.replacing.map((r) => r.slot), ...this.removing]) dead.push([this.prevView!.locate(slot)!.k, slot]);
      // The new segment: new documents below every slot so far (newest lowest), then the replacements in slot order.
      const lo = this.prevLo - this.fresh.length;
      this.fresh.forEach((d, i) => this.seg.add(d.v, d.name, i));
      for (const r of this.replacing.sort((a, b) => a.slot - b.slot)) this.seg.add(r.v, r.name, r.slot - lo);
      if (this.seg.docs) segs.push(this.seg.finish(lo, termShardBytes, this.pieceBytes));
    } else segs.push(this.seg.finish(0, termShardBytes, this.pieceBytes));

    // Merge the newest segments while F of them are of one size class.
    const liveDocs = (k: number) => {
      const p = segs[k]!;
      return ('seg' in p ? p.seg.docs : p.docs) - dead.filter((d) => d[0] === k).length;
    };
    for (;;) {
      if (F < 2 || segs.length < F) break;
      const last = segs.length - 1;
      const c = sizeClass(liveDocs(last), F);
      let j = last;
      while (j > 0 && sizeClass(liveDocs(j - 1), F) === c) j--;
      if (last - j + 1 < F) break;
      const merged = this.merge(segs.slice(j), j, dead, termShardBytes);
      segs.splice(j, segs.length - j, merged);
      dead = dead.filter((d) => d[0] < j);
    }
    return this.assemble(segs, dead);
  }

  /** Segments j… merged into one: their live documents, in slot order, keeping their slots. */
  private merge(parts: (KeptSegment | SegmentData)[], j: number, dead: [number, number][], termShardBytes: number): SegmentData {
    const docs: { slot: number; d: DocRecord }[] = [];
    parts.forEach((p, i) => {
      const k = j + i;
      const gone = new Set(dead.filter((d) => d[0] === k).map((d) => d[1]));
      const files = 'files' in p ? p.files.docShards : p.docShards;
      const runs = 'seg' in p ? p.seg.runs : p.runs;
      const slots = runs.flatMap(([first, count]) => Array.from({ length: count }, (_, x) => first + x));
      let pos = 0;
      for (const f of files)
        for (const rec of splitRecords(f)) {
          const slot = slots[pos++]!;
          if (!gone.has(slot)) docs.push({ slot, d: decodeDoc(rec) });
        }
    });
    docs.sort((a, b) => a.slot - b.slot);
    const b = new SegmentBuilder(this.minPrefix, this.docsPerShard);
    const lo = docs[0]?.slot ?? 0;
    for (const { slot, d } of docs) {
      const v = parseVideo(d.e);
      if (!v) throw new Error('a document that is not a video');
      b.add(v, d.n, slot - lo);
    }
    return b.finish(lo, termShardBytes, this.pieceBytes);
  }

  private assemble(segs: (KeptSegment | SegmentData)[], dead: [number, number][]): BuiltIndex {
    const packMax = this.o.packBytes ?? DEFAULT_PACK_BYTES;
    const packs: Uint8Array[] = [];
    const packEntries: Manifest['packs'] = [];
    const segments: Segment[] = [];
    const files: BuiltSegment[] = [];
    const ids: string[][] = [];
    for (const p of segs) {
      if ('files' in p) {
        // Kept: the same packs, in the same order; only their numbers in the list change.
        const renum = new Map<number, number>();
        for (const x of p.packs) {
          renum.set(x.old, packs.length);
          packs.push(x.bytes);
          packEntries.push(x.entry);
        }
        const re = (r: ShardRef): ShardRef => [r[0], r[1], r[2], r[3], renum.get(r[4])!, r[5], r[6], r[7]];
        segments.push({ ...p.seg, termShards: p.seg.termShards.map(re), docShards: p.seg.docShards.map(re) });
        files.push(p.files);
        ids.push(p.files.ids ?? p.files.docShards.flatMap((f) => splitRecords(f).map((r) => decodeDoc(r).e.id)));
        continue;
      }
      // Built: its shards (term shards, then document shards), cut into its own packs.
      let cur: Uint8Array[] = [];
      let curSize = 0;
      const flush = () => {
        if (!cur.length) return;
        const b = concat(cur);
        packs.push(b);
        packEntries.push([sha256Hex(b), b.length, merkleRoot(b)]);
        cur = [];
        curSize = 0;
      };
      const place = (f: Uint8Array): [number, number] => {
        if (curSize && curSize + f.length > packMax) flush();
        const at: [number, number] = [packs.length, curSize];
        cur.push(f);
        curSize += f.length;
        return at;
      };
      const ref = (f: Uint8Array, x: ShardMeta): ShardRef => [sha256Hex(f), x[0], x[1], f.length, ...place(f), x[2], x[3]];
      const termShards: ShardRef[] = p.termShards.map((f, i) => ref(f, p.termMeta[i]!));
      const docShards: ShardRef[] = p.docShards.map((f, i) => ref(f, p.docMeta[i]!));
      flush();
      segments.push({ lo: p.lo, runs: p.runs, docs: p.docs, terms: p.terms, termShards, docShards, sources: sha256Hex(enc.encode([...p.ids].sort().join(','))) });
      files.push({ termShards: p.termShards, docShards: p.docShards, ids: p.ids });
      ids.push(p.ids);
    }
    const gone = new Set(dead.map(([k, s]) => `${k} ${s}`));
    const live: string[] = [];
    segments.forEach((g, k) => {
      let pos = 0;
      for (const [first, count] of g.runs) for (let x = 0; x < count; x++, pos++) if (!gone.has(`${k} ${first + x}`)) live.push(ids[k]![pos]!);
    });
    const manifest: Manifest = {
      v: MANIFEST_V,
      tokenizer: TOKENIZER,
      createdAt: this.o.createdAt ?? Math.floor(Date.now() / 1000),
      minPrefix: this.minPrefix,
      docsPerShard: this.docsPerShard,
      piece: this.pieceBytes,
      answer: this.o.answerBytes ?? this.o.previous?.manifest.answer ?? DEFAULT_ANSWER_BYTES,
      segments,
      dead: dead.sort((a, b) => a[0] - b[0] || a[1] - b[1]),
      packs: packEntries,
      docs: live.length,
      terms: segments.reduce((t, g) => t + g.terms, 0),
      sources: sha256Hex(enc.encode(live.sort().join(','))),
    };
    return { manifest, manifestSha: sha256Hex(manifestBytes(manifest)), segments: files, packs };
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

/**
 * Build the index of exactly these video events (with their creators'
 * names): deterministic, so anyone can rebuild it. With `previous`, the
 * version before is kept as it is and only what changed is added: new
 * videos go into a new segment, a video edited since (or whose creator's
 * name changed) goes there too and keeps its slot, and a video no longer
 * among these is marked dead.
 */
export function buildIndex(videos: VideoInfo[], names: Map<string, string> | Record<string, string>, o: BuildOptions = {}): BuiltIndex {
  const name = (pk: string) => (names instanceof Map ? names.get(pk) : names[pk]) ?? '';
  const b = new IndexBuilder(o);
  const want = docOrder(videos);
  if (!o.previous) {
    for (const v of want) b.add(v, name(v.pubkey));
    return b.finish();
  }
  const have = liveDocs(o.previous);
  const replacing: { slot: number; v: VideoInfo }[] = [];
  for (const v of want) {
    const h = have.get(v.address);
    if (!h) {
      b.add(v, name(v.pubkey));
      continue;
    }
    have.delete(v.address);
    if (h.d.e.id !== v.event.id || h.d.n !== name(v.pubkey)) replacing.push({ slot: h.slot, v });
  }
  for (const r of replacing) b.replace(r.slot, r.v, name(r.v.pubkey));
  for (const h of have.values()) b.remove(h.slot);
  return b.finish();
}

/** Every live document of an index, by address: its slot and its record. */
export function liveDocs(index: BuiltIndex): Map<string, { slot: number; d: DocRecord }> {
  const view = new IndexView(index.manifest);
  const out = new Map<string, { slot: number; d: DocRecord }>();
  index.segments.forEach((files, k) => {
    let pos = 0;
    for (const f of files.docShards)
      for (const rec of splitRecords(f)) {
        const slot = view.slotAt(k, pos++);
        if (!view.live(k, slot)) continue;
        const d = decodeDoc(rec);
        const v = parseVideo(d.e);
        if (v) out.set(v.address, { slot, d });
      }
  });
  return out;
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
