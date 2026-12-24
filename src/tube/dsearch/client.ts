/**
 * Searching a distributed index (docs/DISTRIBUTED_SEARCH.md), in one of two
 * ways, each saying plainly what it reveals and to whom:
 *
 * - 'full': download every pack of the index (the same requests, in the same
 *   order, for every viewer, whatever they search), then search on the
 *   device. Reveals nothing more than the on-device search of today.
 * - 'query': send the words to a node, in one request; it answers with one
 *   answer of exactly the index's answer size, whatever was asked: the
 *   words' headers, the pieces of their entries and the documents that
 *   prove the top results (src/tube/dsearch/answer.ts). The node reads the
 *   words; the relay learns only that a search was made.
 *
 * A third way, 'bucket' (download only the shards holding the query's words
 * and results), is no longer offered: measured, the node works out the words
 * from which shards were fetched nearly every time, so it reveals about what
 * 'query' reveals at many times the price. src/tube/dsearch/inference.ts
 * keeps the measurement.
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
  IndexView, IntegrityError, KIND_SEARCH_NODE, candidates, decodeDoc, decodeHeader, decodePiece, docBits, docsNeeded, entryTerm, fieldsOf, findEntry, manifestBytes, parseQuery, pieceFits, rank, sha256Hex, shardOf, slotEntry, splitRecords, verifyRecord,
  type DocRecord, type Entry, type Header, type IndexCommitment, type Manifest, type Piece, type RankedHit, type ShardRef,
} from './index.ts';
import { evaluate, knowledge, type TermKnowledge } from './answer.ts';
import type { DocAnswer, LookupAnswer, RecordProof, TermAnswer } from './node.ts';
import type { Router } from './routes.ts';

/** The ways offered. ('bucket' was dropped: see the top of this file.) */
export type Mode = 'full' | 'query';
export const MODES: readonly Mode[] = ['full', 'query'];

/** What each way of searching reveals, and to whom: the label the app shows (and the tests check). */
export const REVEALS: Record<Mode, string> = {
  full: 'Nothing about your searches: every viewer downloads the same whole index, and searches it on this device. The node learns only that this index was downloaded, and when; when you update it, also which earlier version you held (from which packs you fetch).',
  query:
    'Your search words, to the node that answers (and the results it sends). Not your address (OHTTP), not who paid. The relay, which knows your address, sees one request and one answer per search, each of one fixed size: that you searched, and when, not how common your words are. A node that also runs a key server, or works with one, can guess from timing which result you then watch.',
};

export interface NodeOffer {
  url: string;
  pubkey: string;
  name: string;
  mint: string;
  unit: string;
  prices: { lookup: number; pack: number };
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
    url, pubkey: ev.pubkey, name: t('name')?.[1] ?? url, mint, unit: price[3] ?? 'sat',
    prices: { lookup: n(1), pack: n(2) },
    serves: ev.tags.filter((x) => x[0] === 'x').map((x) => x[1]!),
    event: ev,
  };
}

export { IntegrityError };

/**
 * Packs kept between sessions, by sha256 (in the app, IndexedDB): 'full'
 * fetches only the packs of a new version it does not hold, and checks
 * every one it takes from here against the signed manifest.
 */
export type PackStore = Map<string, Uint8Array>;

/** Bytes, as the app shows them. */
export function formatBytes(n: number): string {
  if (n < 1e3) return `${n} B`;
  if (n < 1e6) return `${Math.round(n / 1e3)} KB`;
  if (n < 1e9) return `${n < 1e7 ? (n / 1e6).toFixed(1) : Math.round(n / 1e6)} MB`;
  return `${(n / 1e9).toFixed(2)} GB`;
}

/**
 * How 'full' is offered: opt-in, off by default, because of its size (it
 * reveals nothing about searches). The label says what it costs to fetch:
 * the whole index, or, for a viewer holding an earlier version's packs,
 * only the packs added since.
 */
export function fullOffer(m: Manifest, store?: PackStore): { label: string; bytes: number; packs: number; reveals: string } {
  const missing = m.packs.filter((p) => !store?.has(p[0]));
  const bytes = missing.reduce((t, p) => t + p[1], 0);
  const update = missing.length < m.packs.length;
  return {
    label: update ? `Update the search index (${formatBytes(bytes)})` : `Download the search index (${formatBytes(bytes)})`,
    bytes,
    packs: missing.length,
    reveals: REVEALS.full,
  };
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
  /** 'full': packs kept from earlier versions; the sync fetches only the others, and adds them here. */
  packs?: PackStore;
  log?: (m: string) => void;
}

export interface SearchResult {
  hits: RankedHit[];
  /**
   * How many of the first hits are proven to be the top ones. 'full': all.
   * 'query': all, unless the one fixed-size answer ran out of room first
   * (several very common words): the rest are real matches, ranked among
   * themselves exactly, but better ones may exist.
   */
  proven: number;
  /** Every hit proven, and as many as asked for (or every match there is). */
  complete: boolean;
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
  private view?: IndexView;
  readonly flagged = new Map<string, string>();
  readonly stats = { requests: 0, paid: 0, bytesUp: 0, bytesDown: 0 };
  private readonly f: typeof fetch;
  private holdings = new Map<string, Set<string>>();
  /** Shards held: the whole index, after a sync ('full'). */
  private shards = new Map<string, Uint8Array[]>();
  private synced = false;
  /** Nodes caught while loading the manifest: reported with the next search. */
  private loadCaught: { node: string; why: string }[] = [];

  constructor(private readonly o: ClientOptions) {
    if (!MODES.includes(o.mode)) throw new Error(`search mode '${String(o.mode)}' is not offered (only ${MODES.join(', ')})`);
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
        const m = JSON.parse(new TextDecoder().decode(bytes)) as Manifest;
        if (m.v !== 2 || sha256Hex(manifestBytes(m)) !== this.x) throw new Error('manifest does not round-trip');
        this.view = new IndexView(m);
        this.manifest = m;
        return m;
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

  /** A term's answer for segment k, checked: its header there, or null if it is proven absent; undefined if the proof fails. */
  private checkTerm(term: string, k: number, a: TermAnswer | undefined): Header | null | undefined {
    const seg = this.manifest!.segments[k]!;
    const S = seg.termShards.length;
    if (!a || a.term !== term || a.seg !== k || a.shard !== shardOf(term, S)) return undefined;
    const ref = seg.termShards[a.shard]!;
    if (a.found) {
      const rec = provenRecord(ref, a.found);
      if (!rec) return undefined;
      try {
        const h = decodeHeader(rec);
        if (h.term !== term) return undefined;
        // Its pieces must be the records right after it, inside the shard.
        if (h.pieces && a.found.index + h.pieces.length >= ref[2]) return undefined;
        return h;
      } catch {
        return undefined;
      }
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

  /** A document's answer, checked against the root of the shard holding its live copy. */
  private checkDoc(no: number, a: DocAnswer | undefined): DocRecord | undefined {
    const at = this.view!.locate(no);
    const dr = at && this.view!.docRef(at.k, at.pos);
    if (!dr || !a || a.no !== no || a.proof?.index !== dr.index) return undefined;
    const rec = provenRecord(dr.ref, a.proof);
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

  // ---------------------------------------------------------------- the two ways

  async search(query: string, limit = 20): Promise<SearchResult> {
    this.o.router?.begin();
    await this.load();
    // A full copy first: never a shard fetched because of what was searched.
    if (this.o.mode === 'full' && !this.synced) await this.sync();
    const q = parseQuery(query);
    const caught = this.loadCaught.splice(0);
    const reveals = REVEALS[this.o.mode];
    if (!q.terms.length) return { hits: [], proven: 0, complete: true, reveals, caught };
    if (this.o.mode === 'query') return { ...(await this.lookup(q, limit, caught)), reveals, caught };
    const entries = this.entriesByShard(q.lookups);
    const cs = candidates(q.terms, entries);
    const docs = this.docsByShard(docsNeeded(cs, limit, q.terms.length > 1));
    this.checkPublisher(docs, entries);
    const hits = rank(cs, docs, q.phrase, q.terms.length > 1, limit);
    return { hits, proven: hits.length, complete: true, reveals, caught };
  }

  /**
   * 'query': the words to a node, in one request; one answer of exactly the
   * index's answer size (src/tube/dsearch/answer.ts), every part of it
   * proven against the signed manifest. Only the normalised words go,
   * sorted, with which are tags only (what the node needs to choose what to
   * send): not the text as typed, nor the words' order.
   */
  private async lookup(q: ReturnType<typeof parseQuery>, limit: number, caught: { node: string; why: string }[]): Promise<{ hits: RankedHit[]; proven: number; complete: boolean }> {
    const m = this.manifest!;
    const terms = [...q.lookups].sort();
    const words = q.terms.map((x) => [x.t, x.tagOnly] as [string, boolean]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : Number(a[1]) - Number(b[1])));
    // A phrase that is not the words in order ("foo#bar"): the node cannot rule the phrase bonus out.
    const loose = q.phrase !== q.terms.map((x) => x.t).join(' ');
    // A node holding every pack: an answer may need any piece or document.
    const tries = await this.nodesFor(m.packs.map((_, i) => i));
    const wanted = Math.max(1, this.o.crossCheck ?? 1);
    let result: { hits: RankedHit[]; proven: number; complete: boolean } | undefined;
    let agreed = 0;
    let over = 0;
    for (const n of tries) {
      if (this.flagged.has(n.url)) continue;
      let body: LookupAnswer;
      let used: number;
      try {
        const res = await this.request(n, `/dsearch/${this.x}/lookup`, n.prices.lookup, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ terms, words, limit, ...(loose ? { loose } : {}) }) });
        if (!res.ok) continue;
        const bytes = new Uint8Array(await res.arrayBuffer());
        this.stats.bytesDown += bytes.length;
        if (bytes.length !== m.answer) {
          this.flag(n.url, `its answer is ${bytes.length} bytes, not the index's one size (${m.answer}): the relay could learn from it`, caught);
          continue;
        }
        used = bytes.length;
        while (used > 0 && bytes[used - 1] === 0x20) used--;
        body = JSON.parse(new TextDecoder().decode(bytes)) as LookupAnswer;
      } catch {
        continue;
      }
      if (body.over) {
        // The words' headers alone do not fit (many very common words); another node would say the same, unless this one lies.
        over++;
        continue;
      }
      const r = this.checkAnswer(q, terms, body, limit, loose);
      if (typeof r === 'string') {
        this.flag(n.url, r, caught);
        continue;
      }
      // Short of proving every result, the node must have run out of room: what would prove the next
      // one (a piece, at most the index's piece size, or a document, at most its largest) did not fit.
      if (!r.complete && r.next) {
        const item = (rec: number) => Math.ceil(rec / 3) * 4 + 32 * 67 + 200 + terms.join('').length * 6;
        const need = item(r.next.missing.length ? m.piece : m.maxDoc);
        if (m.answer - used >= need) {
          this.flag(n.url, `it left out what would prove more results, with ${m.answer - used} bytes of its answer to spare`, caught);
          continue;
        }
      }
      if (result) {
        // A second node for comparison: proofs make disagreeing on what is proven impossible, so any is a lie.
        const p = Math.min(result.proven, r.proven);
        const key = (x: { hits: RankedHit[] }) => x.hits.slice(0, p).map((h) => `${h.no} ${h.score}`).join(',');
        if (key(result) !== key(r)) this.flag(n.url, 'disagrees with another node (with valid proofs: impossible)', caught);
      } else result = { hits: r.hits, proven: r.proven, complete: r.complete };
      if (++agreed >= wanted) break;
    }
    if (!result && over) throw new Error(`a search of ${terms.length} words needs more than one answer can hold`);
    if (!result) throw new Error(`no node answered for ${terms.length} word(s) with a valid proof`);
    return result;
  }

  /** A node's answer checked, part by part, and what it proves; or why it is refused. */
  private checkAnswer(q: ReturnType<typeof parseQuery>, terms: string[], body: LookupAnswer, limit: number, loose: boolean): { hits: RankedHit[]; proven: number; complete: boolean; next?: { missing: string[] } } | string {
    const m = this.manifest!;
    const view = this.view!;
    const headers = new Map<string, (Header | null)[]>();
    const at = new Map<string, number[]>();
    for (const t of terms) {
      const hs: (Header | null)[] = [];
      const idx: number[] = [];
      for (let k = 0; k < m.segments.length; k++) {
        const a = body.terms?.find((x) => x?.term === t && x.seg === k);
        const h = this.checkTerm(t, k, a);
        if (h === undefined) return `its answer for "${t}" does not match the signed index`;
        hs.push(h);
        idx.push(a?.found?.index ?? -1);
      }
      headers.set(t, hs);
      at.set(t, idx);
    }
    const got = new Map<string, Map<number, Piece>[]>(terms.map((t) => [t, m.segments.map(() => new Map<number, Piece>())]));
    for (const p of body.pieces ?? []) {
      const h = headers.get(p?.term)?.[p?.seg];
      const seg = m.segments[p?.seg];
      if (!h?.pieces || !seg) return `it sent a piece of "${p?.term}" that the signed index does not have`;
      const rec = provenRecord(seg.termShards[shardOf(p.term, seg.termShards.length)]!, p.proof);
      let piece: Piece | undefined;
      try {
        piece = rec && decodePiece(rec);
      } catch {
        piece = undefined;
      }
      // Proven, right after its header, and saying what the header says of it.
      if (!piece || piece.term !== p.term || p.proof.index !== at.get(p.term)![p.seg]! + piece.part) return `a piece of "${p.term}" it sent is not in the signed index`;
      if (!pieceFits(h, piece)) throw new IntegrityError('publisher', `a piece of "${p.term}" does not match its header`);
      got.get(p.term)![p.seg]!.set(piece.part, piece);
    }
    const docs = new Map<number, DocRecord>();
    for (const a of body.docs ?? []) {
      const d = this.checkDoc(a?.no, a);
      if (!d) return `document ${a?.no} it sent is not in the signed index`;
      docs.set(a.no, d);
    }
    const know = new Map<string, TermKnowledge[]>(terms.map((t) => [t, m.segments.map((_, k) => knowledge(view, k, headers.get(t)![k]!, got.get(t)![k]!))]));
    const ev = evaluate(q.terms, know, docs, view, m.minPrefix, limit, { phrase: q.phrase, check: true, loose });
    const shown = ev.results.slice(0, limit);
    // Every result shown is its creator's signed event (the others only bound what is proven, and their words were checked against the index).
    for (const r of shown) if (!verifyEvent(r.d.e)) throw new IntegrityError('publisher', `document ${r.no} is not a validly signed event`);
    const hits = shown.map((r) => ({ no: r.no, v: r.v, name: r.d.n, score: r.score }));
    return { hits, proven: ev.proven, complete: ev.complete, next: ev.next };
  }

  /** Shard n of segment k, of the copy held ('full': every shard is held after the sync). */
  private shard(k: number, kind: 't' | 'd', n: number): Uint8Array[] {
    const have = this.shards.get(`${k}${kind}${n}`);
    if (!have) throw new Error(`shard ${k}${kind}${n} is not held: sync first`);
    return have;
  }

  private entriesByShard(terms: string[]) {
    const m = this.manifest!;
    const out = new Map<string, Entry | null>();
    for (const t of terms) {
      const parts = m.segments.map((g, k) => ({ k, entry: findEntry(this.shard(k, 't', shardOf(t, g.termShards.length)), t) }));
      out.set(t, slotEntry(t, this.view!, parts));
    }
    return out;
  }

  private docsByShard(nos: number[]) {
    const out = new Map<number, DocRecord>();
    for (const no of nos) {
      const at = this.view!.locate(no);
      if (!at) continue;
      const rec = this.shard(at.k, 'd', Math.floor(at.pos / this.manifest!.docsPerShard))[at.pos % this.manifest!.docsPerShard];
      if (rec) out.set(no, decodeDoc(rec));
    }
    return out;
  }

  /**
   * 'full': every pack, in order, the same requests for every viewer, before
   * any search. With a pack store, only the packs it does not hold are
   * fetched (after an update: those the new version added), each checked
   * against the signed manifest. After this, searches make no requests.
   */
  async sync(): Promise<{ bytes: number; packs: number }> {
    this.o.router?.begin();
    const m = await this.load();
    const caught: { node: string; why: string }[] = [];
    const store = this.o.packs;
    let bytes = 0;
    let fetched = 0;
    const packs: Uint8Array[] = [];
    for (let i = 0; i < m.packs.length; i++) {
      const sha = m.packs[i]![0];
      let got = store?.get(sha);
      if (got && sha256Hex(got) !== sha) got = undefined; // a damaged copy: fetch it again
      if (!got) {
        for (const n of await this.nodesFor([i])) {
          try {
            const res = await this.request(n, `/dsearch/${this.x}/pack/${num(i)}`, n.prices.pack);
            if (!res.ok) continue;
            const b = new Uint8Array(await res.arrayBuffer());
            this.stats.bytesDown += b.length;
            if (sha256Hex(b) !== sha) {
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
        fetched++;
        store?.set(sha, got);
      }
      packs.push(got);
    }
    const cut = (ref: ShardRef) => {
      const b = packs[ref[4]]!.subarray(ref[5], ref[5] + ref[3]);
      if (sha256Hex(b) !== ref[0]) throw new IntegrityError('publisher', 'a shard is not where the manifest says');
      return splitRecords(b);
    };
    this.shards.clear();
    m.segments.forEach((g, k) => {
      g.termShards.forEach((r, i) => this.shards.set(`${k}t${i}`, cut(r)));
      g.docShards.forEach((r, i) => this.shards.set(`${k}d${i}`, cut(r)));
    });
    this.synced = true;
    return { bytes, packs: fetched };
  }
}
