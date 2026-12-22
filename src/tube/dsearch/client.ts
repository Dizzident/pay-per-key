/**
 * Searching a distributed index (docs/DISTRIBUTED_SEARCH.md), in one of three
 * ways, each saying plainly what it reveals and to whom:
 *
 * - 'full': download every pack of the index (the same requests, in the same
 *   order, for every viewer, whatever they search), then search on the
 *   device. Reveals nothing more than the on-device search of today.
 * - 'bucket': download only the shards that hold the query's words, and the
 *   document shards that hold its results. The node learns which shards, and
 *   from them can usually work out the words: a term shard mixes many
 *   unrelated words, but the document shards fetched next fit only one of
 *   them (src/tube/dsearch/inference.ts). Each search fetches its shards
 *   afresh and in the order of their numbers, so its requests depend on its
 *   own words only, not on earlier searches or the order typed.
 * - 'query': send the words to a node, which answers with their entries and
 *   the top documents. The node reads the words.
 *
 * Every request is paid with a fresh ecash token (ViewerWallet.pay: no DLEQ
 * proofs, so the node and the mint together cannot tell which earlier swap
 * made it) and, in the app, sent through Oblivious HTTP, so no node sees the
 * viewer's address. Every answer is checked against the publisher's signed
 * manifest: a node can refuse, but not add, drop, alter or reorder results
 * unnoticed. A node caught is flagged and the request goes to another.
 */
import { verifyEvent } from 'nostr-tools/pure';
import { parseVideo, type NostrEvent } from '../nostr.ts';
import type { ViewerWallet } from '../../lib/viewer-wallet.ts';
import {
  KIND_SEARCH_NODE, candidates, decodeDoc, decodeEntry, docBits, docsNeeded, entryTerm, fieldsOf, manifestBytes, parseQuery, rank, sha256Hex, shardOf, splitRecords, verifyRecord,
  type DocRecord, type Entry, type IndexCommitment, type Manifest, type RankedHit, type ShardRef,
} from './index.ts';
import type { DocAnswer, RecordProof, TermAnswer } from './node.ts';
import type { Router } from './routes.ts';

export type Mode = 'full' | 'bucket' | 'query';

/** What each way of searching reveals, and to whom: the label the app shows (and the tests check). */
export const REVEALS: Record<Mode, string> = {
  full: 'Nothing about your searches: every viewer downloads the same whole index; the node learns only that this index was downloaded, and when.',
  bucket:
    'In practice, your search words: from which shards you fetch (the shard of each word, then the shards of its results), the node that serves them can work out your search words (measured on synthetic catalogues: the word exactly in 24 of 26 one-word searches at 10,000 videos, 29 of 31 at 100,000, 32 of 32 at 1,000,000). Not your address (OHTTP), not who paid.',
  query:
    'Your search words, to the node that answers (and the results it sends). Not your address (OHTTP), not who paid. The relay, which knows your address, learns from the size of the answer roughly how common your search words are. A node that also runs a key server, or works with one, can guess from timing which result you then watch.',
};

export interface NodeOffer {
  url: string;
  pubkey: string;
  name: string;
  mint: string;
  unit: string;
  prices: { lookup: number; docs: number; shard: number; pack: number };
  serves: string[];
  event: NostrEvent;
}

export function parseNodeOffer(ev: NostrEvent): NodeOffer | undefined {
  if (ev.kind !== KIND_SEARCH_NODE || !verifyEvent(ev)) return undefined;
  const t = (k: string) => ev.tags.find((x) => x[0] === k);
  const url = t('url')?.[1];
  const price = t('price');
  const mint = t('mint')?.[1];
  if (!url || !price || !mint) return undefined;
  const n = (i: number) => Math.max(0, Number(price[i] ?? 0) || 0);
  return {
    url, pubkey: ev.pubkey, name: t('name')?.[1] ?? url, mint, unit: price[5] ?? 'sat',
    prices: { lookup: n(1), docs: n(2), shard: n(3), pack: n(4) },
    serves: ev.tags.filter((x) => x[0] === 'x').map((x) => x[1]!),
    event: ev,
  };
}

export class IntegrityError extends Error {
  constructor(
    readonly who: 'node' | 'publisher',
    msg: string,
    readonly node?: string,
  ) {
    super(msg);
  }
}

export interface ClientOptions {
  /** The index to search: the newest commitment from a publisher the viewer (or site) trusts. */
  commitment: IndexCommitment;
  nodes: NodeOffer[];
  /** Pays each request with a fresh token. */
  wallet: Pick<ViewerWallet, 'pay'>;
  mode: Mode;
  /** The fetch to reach nodes with: in the app, OHTTP through a relay. */
  fetch?: typeof fetch;
  /** Or relays to choose from, per search (src/tube/dsearch/routes.ts): never a relay of the node's own operator. */
  router?: Router;
  /** Ask this many nodes the same lookup and compare ('query' mode; each one reads the words). Default 1. */
  crossCheck?: number;
  log?: (m: string) => void;
}

export interface SearchResult {
  hits: RankedHit[];
  /** What this search revealed, and to whom. */
  reveals: string;
  /** Nodes caught lying during this search, and how. */
  caught: { node: string; why: string }[];
}

/** Requests are padded so that the relay sees one size per kind of request (see `request`). */
const TOKEN_PAD = 1536;
const BODY_PAD = 2048;
/** Shard and pack numbers are written with a fixed width, for the same reason. */
const num = (n: number) => String(n).padStart(7, '0');

const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** A node's answer checked: a record of a shard, proven against the shard's root in the signed manifest. */
function provenRecord(ref: ShardRef, p: RecordProof | undefined): Uint8Array | undefined {
  if (!p || typeof p.rec !== 'string' || !Array.isArray(p.path)) return undefined;
  const rec = unb64(p.rec);
  return verifyRecord(ref[1], ref[2], p.index, rec, p.path) ? rec : undefined;
}

export class DSearchClient {
  manifest?: Manifest;
  readonly flagged = new Map<string, string>();
  readonly stats = { requests: 0, paid: 0, bytesUp: 0, bytesDown: 0 };
  private readonly f: typeof fetch;
  private holdings = new Map<string, Set<string>>();
  /**
   * Shards held: the whole index after a sync ('full'), or those fetched for
   * the current search ('bucket', forgotten after it: a later search fetches
   * what it needs again, so what it asks for shows nothing of earlier ones).
   */
  private shards = new Map<string, Uint8Array[]>();
  private synced = false;
  /** Nodes caught while loading the manifest: reported with the next search. */
  private loadCaught: { node: string; why: string }[] = [];

  constructor(private readonly o: ClientOptions) {
    this.f = o.fetch ?? fetch;
  }

  private get x() {
    return this.o.commitment.manifestSha;
  }
  private nodes() {
    const ns = this.o.nodes.filter((n) => n.serves.includes(this.x) && !this.flagged.has(n.url));
    return this.o.router ? this.o.router.order(ns) : ns;
  }
  /** How this search reaches node `n`: through the relay the router chose for it, or the one fetch given. */
  private via(n: NodeOffer): typeof fetch {
    if (!this.o.router) return this.f;
    return this.o.router.fetchTo(n) ?? (() => Promise.reject(new Error(`no route to ${n.url}`)));
  }
  private flag(node: string, why: string, caught: { node: string; why: string }[]) {
    this.flagged.set(node, why);
    caught.push({ node, why });
    this.o.log?.(`node ${node} caught: ${why}`);
  }

  private async request(node: NodeOffer, path: string, price: number, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    let refund: (() => Promise<boolean>) | undefined;
    let tokenLength = 0;
    if (price > 0) {
      const p = await this.o.wallet.pay(price);
      headers.set('X-Cashu', p.token);
      refund = p.refund;
      tokenLength = p.token.length;
      this.stats.paid += price;
    }
    // Every request of a kind the same size (the relay sees sizes, and the viewer's address):
    // the token padded to TOKEN_PAD, a body to a multiple of BODY_PAD.
    headers.set('X-PPK-Pad', 'x'.repeat(Math.max(1, TOKEN_PAD - tokenLength)));
    let body = init.body;
    if (typeof body === 'string') body = body + ' '.repeat(Math.ceil(Math.max(1, body.length) / BODY_PAD) * BODY_PAD - body.length);
    this.stats.requests++;
    this.stats.bytesUp += typeof body === 'string' ? body.length : 0;
    const res = await this.via(node)(`${node.url}${path}`, { ...init, body, headers });
    if (!res.ok && refund) await refund().catch(() => false);
    return res;
  }

  /** The manifest, from any node (free, the same for everyone), checked against the signed hash. */
  async load(): Promise<Manifest> {
    if (this.manifest) return this.manifest;
    for (const n of this.nodes()) {
      try {
        const res = await this.via(n)(`${n.url}/dsearch/${this.x}/manifest`);
        if (!res.ok) continue;
        const bytes = new Uint8Array(await res.arrayBuffer());
        this.stats.bytesDown += bytes.length;
        if (sha256Hex(bytes) !== this.x) {
          this.flag(n.url, 'served a manifest that is not the signed one (another index, or an older one)', this.loadCaught);
          continue;
        }
        this.manifest = JSON.parse(new TextDecoder().decode(bytes)) as Manifest;
        if (sha256Hex(manifestBytes(this.manifest)) !== this.x) throw new Error('manifest does not round-trip');
        return this.manifest;
      } catch {
        /* next node */
      }
    }
    throw new Error('no node served the index manifest');
  }

  /** Which packs a node holds (its info page: free, the same for everyone). */
  private async holds(n: NodeOffer): Promise<Set<string>> {
    let h = this.holdings.get(n.url);
    if (!h) {
      try {
        const info = (await (await this.via(n)(`${n.url}/dsearch/info`)).json()) as { indexes: { x: string; packs: string[] }[] };
        h = new Set(info.indexes.find((i) => i.x === this.x)?.packs ?? []);
      } catch {
        h = new Set();
      }
      this.holdings.set(n.url, h);
    }
    return h;
  }
  private async nodesFor(packs: number[]): Promise<NodeOffer[]> {
    const m = this.manifest!;
    const out: NodeOffer[] = [];
    for (const n of this.nodes()) {
      const h = await this.holds(n);
      if (packs.every((p) => h.has(m.packs[p]![0]))) out.push(n);
    }
    return out;
  }

  // ---------------------------------------------------------------- checks

  /** A term's answer, checked: its entry, or null if it is proven absent; undefined if the proof fails. */
  private checkTerm(term: string, a: TermAnswer | undefined): Entry | null | undefined {
    const m = this.manifest!;
    const S = m.termShards.length;
    if (!a || a.term !== term || a.shard !== shardOf(term, S)) return undefined;
    const ref = m.termShards[a.shard]!;
    if (a.found) {
      const rec = provenRecord(ref, a.found);
      if (!rec) return undefined;
      const e = decodeEntry(rec);
      return e.term === term ? e : undefined;
    }
    if (ref[2] === 0) return null; // an empty shard
    const before = a.before && provenRecord(ref, a.before);
    const after = a.after && provenRecord(ref, a.after);
    if (a.before && !before) return undefined;
    if (a.after && !after) return undefined;
    const bt = before && entryTerm(before);
    const at = after && entryTerm(after);
    // Adjacent neighbours with the term strictly between them, or the ends of the shard.
    if (before && after) return a.before!.index + 1 === a.after!.index && bt! < term && term < at! ? null : undefined;
    if (after) return a.after!.index === 0 && term < at! ? null : undefined;
    if (before) return a.before!.index === ref[2] - 1 && bt! < term ? null : undefined;
    return undefined;
  }

  /** A document's answer, checked against its doc shard's root. */
  private checkDoc(no: number, a: DocAnswer | undefined): DocRecord | undefined {
    const m = this.manifest!;
    const ref = m.docShards[Math.floor(no / m.docsPerShard)];
    if (!ref || !a || a.no !== no || a.proof?.index !== no % m.docsPerShard) return undefined;
    const rec = provenRecord(ref, a.proof);
    return rec ? decodeDoc(rec) : undefined;
  }

  /**
   * The publisher's own honesty, for every document about to be shown: its
   * event is signed by its creator and is a video, and every looked-up word's
   * entry says exactly what the event (and the name it was indexed under)
   * says. A wrong entry here is the publisher's doing (nodes cannot change
   * entries), so the index is refused.
   */
  private checkPublisher(docs: Map<number, DocRecord>, entries: Map<string, Entry | null>) {
    const m = this.manifest!;
    for (const [no, d] of docs) {
      if (!verifyEvent(d.e)) throw new IntegrityError('publisher', `document ${no} is not a validly signed event`);
      const v = parseVideo(d.e);
      if (!v) throw new IntegrityError('publisher', `document ${no} is not a pay-per-key video`);
      const fields = fieldsOf(v, d.n);
      for (const [t, e] of entries) {
        const i = e ? e.docs.indexOf(no) : -1;
        const said = i >= 0 ? e!.bits[i]! : 0;
        const is = docBits(fields, t, m.minPrefix);
        if (said !== is) throw new IntegrityError('publisher', `the index says "${t}" is ${said ? '' : 'not '}in document ${no} (bits ${said}), the event says ${is}`);
      }
    }
  }

  // ---------------------------------------------------------------- the three ways

  async search(query: string, limit = 20): Promise<SearchResult> {
    this.o.router?.begin();
    await this.load();
    // A full copy first: never a shard fetched because of what was searched.
    if (this.o.mode === 'full' && !this.synced) await this.sync();
    if (!this.synced) this.shards.clear();
    const q = parseQuery(query);
    const caught = this.loadCaught.splice(0);
    if (!q.terms.length) return { hits: [], reveals: REVEALS[this.o.mode], caught };
    let entries: Map<string, Entry | null>;
    let docs: Map<number, DocRecord>;
    const getDocs = async (cs: ReturnType<typeof candidates>, given = new Map<number, DocRecord>()) => {
      const need = docsNeeded(cs, limit, q.terms.length > 1).filter((no) => !given.has(no));
      if (!need.length) return given;
      const more = this.o.mode === 'query' ? await this.docsByQuery(need, caught) : await this.docsByShard(need, caught);
      return new Map([...given, ...more]);
    };
    if (this.o.mode === 'query') {
      const r = await this.lookup(q, limit, caught);
      entries = r.entries;
      docs = await getDocs(candidates(q.terms, entries), r.docs);
    } else {
      entries = await this.entriesByShard(q.lookups, caught);
      docs = await getDocs(candidates(q.terms, entries));
    }
    this.checkPublisher(docs, entries);
    return { hits: rank(candidates(q.terms, entries), docs, q.phrase, q.terms.length > 1, limit), reveals: REVEALS[this.o.mode], caught };
  }

  /**
   * 'query': the words to a node, which answers with proven entries and the
   * top documents. Only the normalised words go, sorted, with which are tags
   * only (what the node needs to choose the documents): not the text as
   * typed, nor the words' order.
   */
  private async lookup(q: ReturnType<typeof parseQuery>, limit: number, caught: { node: string; why: string }[]) {
    const m = this.manifest!;
    const terms = [...q.lookups].sort();
    const words = q.terms.map((x) => [x.t, x.tagOnly] as [string, boolean]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : Number(a[1]) - Number(b[1])));
    const packs = [...new Set(terms.map((t) => m.termShards[shardOf(t, m.termShards.length)]![4]))];
    const tries = await this.nodesFor(packs);
    const wanted = Math.max(1, this.o.crossCheck ?? 1);
    let result: { entries: Map<string, Entry | null>; docs: Map<number, DocRecord> } | undefined;
    let agreed = 0;
    for (const n of tries) {
      if (this.flagged.has(n.url)) continue;
      let body: { terms: TermAnswer[]; docs: DocAnswer[] };
      try {
        const res = await this.request(n, `/dsearch/${this.x}/lookup`, n.prices.lookup, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ terms, words, limit }) });
        if (!res.ok) continue;
        const text = await res.text();
        this.stats.bytesDown += text.length;
        body = JSON.parse(text) as typeof body;
      } catch {
        continue;
      }
      const entries = new Map<string, Entry | null>();
      let bad: string | undefined;
      for (const t of terms) {
        const e = this.checkTerm(t, body.terms?.find((a) => a.term === t));
        if (e === undefined) {
          bad = `its answer for "${t}" does not match the signed index`;
          break;
        }
        entries.set(t, e);
      }
      const docs = new Map<number, DocRecord>();
      for (const a of bad ? [] : (body.docs ?? [])) {
        const d = this.checkDoc(a?.no, a);
        if (!d) {
          bad = `document ${a?.no} it sent is not in the signed index`;
          break;
        }
        docs.set(a.no, d);
      }
      if (bad) {
        this.flag(n.url, bad, caught);
        continue;
      }
      if (result) {
        // A second node for comparison: proofs make disagreement impossible, so any is a lie.
        const same = [...entries].every(([t, e]) => JSON.stringify(e) === JSON.stringify(result!.entries.get(t)));
        if (!same) this.flag(n.url, 'disagrees with another node (with valid proofs: impossible)', caught);
      } else result = { entries, docs };
      if (++agreed >= wanted) break;
    }
    if (!result) throw new Error(`no node answered for ${terms.length} word(s) with a valid proof`);
    return result;
  }

  private async docsByQuery(nos: number[], caught: { node: string; why: string }[]): Promise<Map<number, DocRecord>> {
    const m = this.manifest!;
    const packs = [...new Set(nos.map((no) => m.docShards[Math.floor(no / m.docsPerShard)]![4]))];
    for (const n of await this.nodesFor(packs)) {
      if (this.flagged.has(n.url)) continue;
      try {
        const res = await this.request(n, `/dsearch/${this.x}/docs`, n.prices.docs, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nos }) });
        if (!res.ok) continue;
        const text = await res.text();
        this.stats.bytesDown += text.length;
        const body = JSON.parse(text) as { docs: DocAnswer[] };
        const out = new Map<number, DocRecord>();
        for (const no of nos) {
          const d = this.checkDoc(no, body.docs.find((a) => a.no === no));
          if (!d) throw new IntegrityError('node', `document ${no} missing or not in the signed index`, n.url);
          out.set(no, d);
        }
        return out;
      } catch (e) {
        if (e instanceof IntegrityError) this.flag(n.url, e.message, caught);
      }
    }
    throw new Error('no node served the documents with valid proofs');
  }

  /** A whole shard, from any node holding it, checked against its hash in the manifest (the node strips nothing: the padding is cut here). */
  private async shard(kind: 't' | 'd', n: number, caught: { node: string; why: string }[]): Promise<Uint8Array[]> {
    const m = this.manifest!;
    const key = `${kind}${n}`;
    const have = this.shards.get(key);
    if (have) return have;
    const ref = (kind === 't' ? m.termShards : m.docShards)[n]!;
    for (const node of await this.nodesFor([ref[4]])) {
      try {
        const res = await this.request(node, `/dsearch/${this.x}/shard/${kind}/${num(n)}`, node.prices.shard);
        if (!res.ok) continue;
        const bytes = new Uint8Array(await res.arrayBuffer());
        this.stats.bytesDown += bytes.length;
        const real = bytes.subarray(0, ref[3]);
        if (sha256Hex(real) !== ref[0]) {
          this.flag(node.url, `shard ${kind}${n} is not the signed one`, caught);
          continue;
        }
        const recs = splitRecords(real);
        this.shards.set(key, recs);
        return recs;
      } catch {
        /* next */
      }
    }
    throw new Error(`no node served shard ${kind}${n}`);
  }

  private async entriesByShard(terms: string[], caught: { node: string; why: string }[]) {
    const m = this.manifest!;
    const S = m.termShards.length;
    // In the order of the shards' numbers, not of the words.
    for (const n of [...new Set(terms.map((t) => shardOf(t, S)))].sort((a, b) => a - b)) await this.shard('t', n, caught);
    const out = new Map<string, Entry | null>();
    for (const t of terms) {
      const recs = await this.shard('t', shardOf(t, S), caught);
      const rec = recs.find((r) => entryTerm(r) === t);
      out.set(t, rec ? decodeEntry(rec) : null);
    }
    return out;
  }

  private async docsByShard(nos: number[], caught: { node: string; why: string }[]) {
    const m = this.manifest!;
    // In the order of the shards' numbers, not of the ranking.
    for (const n of [...new Set(nos.map((no) => Math.floor(no / m.docsPerShard)))].sort((a, b) => a - b)) await this.shard('d', n, caught);
    const out = new Map<number, DocRecord>();
    for (const no of nos) {
      const recs = await this.shard('d', Math.floor(no / m.docsPerShard), caught);
      const rec = recs[no % m.docsPerShard];
      if (rec) out.set(no, decodeDoc(rec));
    }
    return out;
  }

  /**
   * 'full': every pack, in order, the same requests for every viewer, before
   * any search (and again when a new index is published). After this,
   * searches make no requests at all.
   */
  async sync(): Promise<{ bytes: number }> {
    this.o.router?.begin();
    const m = await this.load();
    const caught: { node: string; why: string }[] = [];
    let bytes = 0;
    const packs: Uint8Array[] = [];
    for (let i = 0; i < m.packs.length; i++) {
      let got: Uint8Array | undefined;
      for (const n of await this.nodesFor([i])) {
        try {
          const res = await this.request(n, `/dsearch/${this.x}/pack/${num(i)}`, n.prices.pack);
          if (!res.ok) continue;
          const b = new Uint8Array(await res.arrayBuffer());
          this.stats.bytesDown += b.length;
          if (sha256Hex(b) !== m.packs[i]![0]) {
            this.flag(n.url, `pack ${i} is not the signed one`, caught);
            continue;
          }
          got = b;
          break;
        } catch {
          /* next */
        }
      }
      if (!got) throw new Error(`no node served pack ${i}`);
      bytes += got.length;
      packs.push(got);
    }
    const cut = (ref: ShardRef) => {
      const b = packs[ref[4]]!.subarray(ref[5], ref[5] + ref[3]);
      if (sha256Hex(b) !== ref[0]) throw new IntegrityError('publisher', 'a shard is not where the manifest says');
      return splitRecords(b);
    };
    m.termShards.forEach((r, i) => this.shards.set(`t${i}`, cut(r)));
    m.docShards.forEach((r, i) => this.shards.set(`d${i}`, cut(r)));
    this.synced = true;
    return { bytes };
  }
}
