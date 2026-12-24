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
import type { TakeBack, TokenState } from '../../lib/viewer-wallet.ts';
import {
  IndexView, IntegrityError, KIND_SEARCH_NODE, MANIFEST_V, MAX_TERM, TOKENIZER, candidates, decodeDoc, decodeHeader, decodePiece, docBits, docsNeeded, entryTerm, fieldsOf, findEntry, manifestBytes, parseQuery, pieceFits, rank, recordKey, sha256Hex, shardOf, slotEntry, splitRecords, verifyRecord,
  type DocRecord, type Entry, type Header, type IndexCommitment, type Manifest, type Piece, type QueryTerm, type RankedHit, type ShardRef,
} from './index.ts';
import { LOOKUP_BYTES, MAX_RESULTS, MAX_WORDS, canonical, evaluate, knowledge, replayAnswer, replayOver, type Received, type TermKnowledge } from './answer.ts';
import type { DocAnswer, LookupAnswer, RecordProof, TermAnswer } from './node.ts';
import type { Router } from './routes.ts';

/** The ways offered. ('bucket' was dropped: see the top of this file.) */
export type Mode = 'full' | 'query';
export const MODES: readonly Mode[] = ['full', 'query'];

/** What each way of searching reveals, and to whom: the label the app shows (and the tests check). */
export const REVEALS: Record<Mode, string> = {
  full: 'Nothing about your searches: every viewer downloads the same whole index, and searches it on this device. The node learns only that this index was downloaded, and when; when you update it, also which earlier version you held (from which packs you fetch).',
  query:
    'Your search words, to the node that answers (and the results it sends), and to a second node if the first fails, is caught lying, or says the words need more than one answer. Not your address (OHTTP), not who paid. The relay, which knows your address, sees requests and answers of one fixed size, one of each per search: that you searched, and when, not how common your words are. A second (rare) shows it that a node failed or lied, or that your words were too common for one answer. A node that also runs a key server, or works with one, can guess from timing which result you then watch.',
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

/**
 * What the client pays with: ViewerWallet, or anything that pays the same way. `takeBack` tells why
 * a token could not be taken back (without it, `refund`'s false is taken as "spent"); `state`, a
 * token's state at the mint (without it, a token that got no answer is taken back at once);
 * `mintUrl` and `unit`, where its tokens can be spent (without them, every node is taken to take them).
 */
export interface SearchWallet {
  pay(amount: number): Promise<{ token: string; cost: number; refund: () => Promise<boolean>; takeBack?: () => Promise<TakeBack>; state?: () => Promise<TokenState | undefined> }>;
  readonly mintUrl?: string;
  readonly unit?: string;
}

/** A node that refused a paid request (inside its encrypted answer) is asked after the others for this long, doubling each time, to at most 64 times as long (32 minutes). */
export const TURNED_AWAY_MS = 30_000;
/** A token whose take-back the mint could not settle, or that is PENDING, is tried again after these delays (then left: with a stored wallet, to "Take it back"). */
export const TAKE_BACK_AGAIN_MS = [2_000, 10_000, 30_000, 60_000, 120_000];
/** A token that got no answer and is still unspent goes with that node's next lookups, up to this many in all; then it is taken back. */
export const KEEP_SENDS = 3;
/** A node that may have kept this many tokens without answering (the mint says it spent them, or they are PENDING) is caught. */
export const KEPT_TOKENS = 2;

/** A token paid with, and how to take it back or read its state. */
type Paid = { token: string; price: number; takeBack: () => Promise<TakeBack>; state?: () => Promise<TokenState | undefined> };

const sameMint = (a: string, b: string) => a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '');

export interface ClientOptions {
  /** The index to search: the newest commitment from a publisher the viewer (or site) trusts. */
  commitment: IndexCommitment;
  nodes: NodeOffer[];
  /** Pays each request with a fresh token (a ViewerWallet). */
  wallet: SearchWallet;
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
/** Shard and pack numbers are written with a fixed width, for the same reason. */
const num = (n: number) => String(n).padStart(7, '0');

const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64 = (b: Uint8Array) => {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
const utf8 = new TextEncoder();
export { LOOKUP_BYTES };

/** A node's answer checked: a record of a shard, proven against the shard's root in the signed manifest. */
function provenRecord(ref: ShardRef, p: RecordProof | undefined): Uint8Array | undefined {
  if (!p || typeof p !== 'object' || typeof p.rec !== 'string' || !Array.isArray(p.path) || !Number.isSafeInteger(p.index)) return undefined;
  let rec: Uint8Array;
  try {
    rec = unb64(p.rec);
  } catch {
    return undefined;
  }
  if (!verifyRecord(ref[1], ref[2], p.index, rec, p.path)) return undefined;
  // Proven, so the publisher's: what answers are sized by must hold.
  if (rec.length > ref[6]) throw new IntegrityError('publisher', `a record of ${rec.length} bytes is in a shard whose largest, the manifest says, is ${ref[6]}`);
  return rec;
}
/** A proven record's proof as a node writes it (only what was checked: the record re-encoded, the path as verified). */
const proofOf = (p: RecordProof, rec: Uint8Array) => canonical.proof(p.index, b64(rec), [...p.path]);

export class DSearchClient {
  manifest?: Manifest;
  private view?: IndexView;
  readonly flagged = new Map<string, string>();
  /**
   * `aside`: tokens whose take-back the mint could not settle yet, or that are PENDING, being tried
   * again; `kept`: tokens that got no answer, still unspent, kept for their node's next lookup.
   */
  readonly stats = { requests: 0, paid: 0, bytesUp: 0, bytesDown: 0, takenBack: 0, aside: 0, kept: 0 };
  /** Nodes that refused a paid request: asked after the others until `until` (per session, doubling). */
  private readonly turnedAway = new Map<string, { until: number; times: number }>();
  /** Per node and price: a token that got no answer and is still unspent, and how many lookups it has gone with. */
  private readonly keptFor = new Map<string, { paid: Paid; sends: number }>();
  /** Per node: tokens it may have kept without answering (KEPT_TOKENS). */
  private readonly keptBy = new Map<string, number>();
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
  /**
   * The nodes to ask, in order: those serving the index, not caught, and taking tokens of the
   * wallet's mint and unit (another's would be refused, after the node had read the words); a node
   * that refused a paid request recently, after the others. Never changed by a request that got no
   * answer: the relay can cause that for any one node, and would then see this session ask in an
   * order no other does (a mark it could read again from another address).
   */
  private nodes() {
    const w = this.o.wallet;
    const ns = this.o.nodes.filter((n) => n.serves.includes(this.x) && !this.flagged.has(n.url) && (w.mintUrl === undefined || sameMint(n.mint, w.mintUrl)) && (w.unit === undefined || n.unit === w.unit));
    const ordered = this.o.router ? this.o.router.order(ns) : ns;
    const now = Date.now();
    const away = (n: NodeOffer) => (this.turnedAway.get(n.url)?.until ?? 0) > now;
    return [...ordered.filter((n) => !away(n)), ...ordered.filter(away)];
  }
  private turnAway(node: string) {
    const t = this.turnedAway.get(node) ?? { until: 0, times: 0 };
    t.until = Date.now() + TURNED_AWAY_MS * 2 ** Math.min(t.times++, 6);
    this.turnedAway.set(node, t);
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
    // A token kept for its next lookup will not go: taken back.
    for (const [key, k] of [...this.keptFor]) {
      if (!key.startsWith(`${node} `)) continue;
      this.keptFor.delete(key);
      this.stats.kept--;
      void this.settle(k.paid.takeBack, undefined);
    }
  }

  /**
   * A paid request, and what its answer, or its lack of one, does to later ones. Only what the relay
   * cannot bring about alone changes them:
   * - a refusal inside the node's (encrypted) answer: the node is asked after the others for a while
   *   (turnAway), and the token taken back. If the mint says another spent it (the node redeemed
   *   it), the node is caught, or every search would pay it again; PENDING (in a payment the node
   *   started), it counts as kept (keptOne), and is checked again until it is spent (the node is
   *   caught) or comes back (watch). If the mint cannot settle the take-back now, the token is set
   *   aside and tried again: not the node's doing.
   * - no answer: nothing changes in which nodes later searches ask, or in what order. The token's
   *   state is read at the mint (nothing swapped). Unspent, it is kept and goes with that node's
   *   next lookup (KEEP_SENDS in all), so a node that never answers costs no fee per search and the
   *   relay sees the same requests either way. Spent or PENDING, the node may have kept it: at the
   *   second (KEPT_TOKENS) it is caught. PENDING, it is checked again as above.
   */
  private async request(node: NodeOffer, path: string, price: number, caught: { node: string; why: string }[], init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    let paid: Paid | undefined;
    let sends = 0;
    let tokenLength = 0;
    const key = `${node.url} ${price}`;
    if (price > 0) {
      const kept = this.keptFor.get(key);
      if (kept) {
        this.keptFor.delete(key);
        this.stats.kept--;
        paid = kept.paid;
        sends = kept.sends + 1;
      } else {
        const p = await this.o.wallet.pay(price);
        const takeBack = p.takeBack ?? (() => p.refund().then((ok): TakeBack => (ok ? { back: p.cost } : { spent: true }), (e: Error): TakeBack => ({ unsure: e.message })));
        paid = { token: p.token, price, takeBack, state: p.state };
        sends = 1;
        this.stats.paid += price;
      }
      headers.set('X-Cashu', paid.token);
      tokenLength = paid.token.length;
    }
    // Every request of a kind the same size (the relay sees sizes, and the viewer's address):
    // the token padded to TOKEN_PAD, a body (a lookup's) to LOOKUP_BYTES (in UTF-8, as sent).
    headers.set('X-PPK-Pad', 'x'.repeat(Math.max(1, TOKEN_PAD - tokenLength)));
    let body = init.body;
    let up = 0;
    if (typeof body === 'string') {
      const n = utf8.encode(body).length;
      if (n > LOOKUP_BYTES) throw new Error(`a request of ${n} bytes is not sent: every one is ${LOOKUP_BYTES}`);
      up = LOOKUP_BYTES;
      body = body + ' '.repeat(up - n);
    }
    this.stats.requests++;
    this.stats.bytesUp += up;
    let res: Response;
    try {
      res = await this.via(node)(`${node.url}${path}`, { ...init, body, headers });
    } catch (e) {
      if (paid) await this.unanswered(node.url, key, paid, sends, caught);
      throw e;
    }
    if (!res.ok) {
      this.turnAway(node.url);
      if (paid) {
        const r = await this.settle(paid.takeBack, res.status);
        const why = `took the payment and refused the request (HTTP ${res.status}): the mint says the token is spent`;
        // A token that went before with no answer may have been redeemed then, late: one more kept, not caught at once.
        if (r === 'spent' && sends > 1) this.keptOne(node.url, caught);
        else if (r === 'spent') this.flag(node.url, why, caught);
        else if (r === 'pending') this.pending(node.url, paid.takeBack, caught, sends === 1 ? why : undefined);
      }
    }
    return res;
  }

  /** A paid request that got no answer (the relay, the network or the node lost it): see `request`. */
  private async unanswered(node: string, key: string, paid: Paid, sends: number, caught: { node: string; why: string }[]) {
    const st = paid.state ? await paid.state().catch(() => undefined) : undefined;
    if (st === 'UNSPENT' && sends < KEEP_SENDS && !this.keptFor.has(key)) {
      this.keptFor.set(key, { paid, sends });
      this.stats.kept++;
      return;
    }
    if (st === 'SPENT') return this.keptOne(node, caught);
    if (st === 'PENDING') return this.pending(node, paid.takeBack, caught);
    // Unspent after KEEP_SENDS lookups, its state unknown, or a wallet that cannot read it: taken back.
    const r = await this.settle(paid.takeBack, undefined);
    if (r === 'spent') this.keptOne(node, caught);
    else if (r === 'pending') this.pending(node, paid.takeBack, caught);
  }

  /** One more token `node` may have kept without answering; at KEPT_TOKENS, it is caught. */
  private keptOne(node: string, caught: { node: string; why: string }[]) {
    const n = (this.keptBy.get(node) ?? 0) + 1;
    this.keptBy.set(node, n);
    if (n >= KEPT_TOKENS && !this.flagged.has(node)) this.flag(node, `took the payment ${n} times without an answer (the mint says it spent the tokens, or is spending them)`, caught);
  }

  /**
   * A token PENDING at the mint after `node` had it (in a payment it started): counted as kept now,
   * and checked again. Spent in the end, it stays counted (and, refused, `refused` catches the node);
   * back, it is not counted.
   */
  private pending(node: string, takeBack: () => Promise<TakeBack>, caught: { node: string; why: string }[], refused?: string) {
    this.keptOne(node, caught);
    this.watch(takeBack, (spent) => {
      if (spent && refused && !this.flagged.has(node)) this.flag(node, refused, this.loadCaught);
      if (!spent) this.keptBy.set(node, Math.max(0, (this.keptBy.get(node) ?? 1) - 1));
    });
  }

  /** A token turned away, taken back: 'spent' if the mint says another spent it, 'pending' if it is in a payment (TakeBack's `unsure` with `pending`); set aside and tried again if the mint could not settle it. */
  private async settle(takeBack: () => Promise<TakeBack>, status: number | undefined): Promise<'back' | 'spent' | 'pending' | 'aside'> {
    const r = await takeBack().catch((e: Error): TakeBack => ({ unsure: e.message }));
    if ('back' in r) {
      this.stats.takenBack++;
      return 'back';
    }
    if ('spent' in r) return 'spent';
    if (r.pending) return 'pending';
    this.o.log?.(`a token${status ? ` refused (HTTP ${status})` : ''} could not be taken back now (${r.unsure}${r.noRoom ? ', no room to write it down' : ''}): set aside, tried again`);
    this.watch(takeBack);
    return 'aside';
  }

  /**
   * A token whose take-back the mint could not settle, or that is PENDING: tried again a few times,
   * apart from any search, until it comes back or is spent; `done(spent)` then says which (spent: by
   * another, as far as can be told). A "spent" after a take-back the mint could not settle is never
   * taken as another's: it may be that take-back's own, carried out with its answer lost (a stored
   * wallet then has it under "Take it back"); one known to have done nothing (`idle`: refused with
   * nothing signed, PENDING, or stopped before the mint) cannot have spent it, and leaves the
   * blame where it was. Tokens kept or set aside live in this client only: a page closed first loses
   * them (as a key token's take-back does).
   */
  private watch(takeBack: () => Promise<TakeBack>, done?: (spent: boolean) => void) {
    this.stats.aside++;
    let ours = false;
    const attempt = (k: number) => {
      const timer = setTimeout(() => {
        void takeBack()
          .catch((e: Error): TakeBack => ({ unsure: e.message }))
          .then((r) => {
            if ('unsure' in r && !r.idle) ours = true;
            if ('unsure' in r && k + 1 < TAKE_BACK_AGAIN_MS.length) return attempt(k + 1);
            this.stats.aside--;
            if ('back' in r) this.stats.takenBack++;
            if ('back' in r || 'spent' in r) done?.('spent' in r && !ours);
          });
      }, TAKE_BACK_AGAIN_MS[k]);
      (timer as { unref?: () => void }).unref?.();
    };
    attempt(0);
  }

  /**
   * The manifest, from any node (free, the same for everyone), checked against the signed hash. Of
   * another form or tokenizer (built by another version of this code), it is not read: its words
   * would not be found, and the publisher blamed for it.
   */
  async load(): Promise<Manifest> {
    if (this.manifest) return this.manifest;
    let other: string | undefined;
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
        if (m.v !== MANIFEST_V || m.tokenizer !== TOKENIZER) {
          other = `the index was built by another version (manifest v${String(m.v)}, tokenizer ${String(m.tokenizer)}; this one reads v${MANIFEST_V}, ${TOKENIZER})`;
          break;
        }
        if (sha256Hex(manifestBytes(m)) !== this.x) throw new Error('manifest does not round-trip');
        this.view = new IndexView(m);
        this.manifest = m;
        return m;
      } catch {
        /* next node */
      }
    }
    throw new Error(other ?? 'no node served the index manifest');
  }

  /**
   * Which packs a node holds (its info page: free, the same for everyone, once per session). If it
   * gets no answer (which the relay can cause for any one node), the node is taken at its offer's
   * word, as holding every pack: left out, it would not be asked for the rest of the session, an
   * order no other session has (review-dec4 7). A lookup it cannot answer is refused, or gets no
   * answer, as any other (request).
   */
  private async holds(n: NodeOffer): Promise<Set<string>> {
    let h = this.holdings.get(n.url);
    if (!h) {
      try {
        const info = (await (await this.via(n)(`${n.url}/dsearch/info`)).json()) as { indexes: { x: string; packs: string[] }[] };
        h = new Set(info.indexes.find((i) => i.x === this.x)?.packs ?? []);
      } catch {
        h = new Set(this.manifest?.packs.map((p) => p[0]) ?? []);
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

  /**
   * A term's answer for segment k, checked: its header there (null: proven absent), and the answer
   * as a node writes it; undefined if the proof fails.
   */
  private checkTerm(term: string, k: number, a: TermAnswer | undefined): { answer: TermAnswer; header: Header | null } | undefined {
    const seg = this.manifest!.segments[k]!;
    const S = seg.termShards.length;
    if (!a || typeof a !== 'object' || a.term !== term || a.seg !== k || a.shard !== shardOf(term, S)) return undefined;
    const ref = seg.termShards[a.shard]!;
    if (a.found) {
      const rec = provenRecord(ref, a.found);
      if (!rec) return undefined;
      let h: Header;
      try {
        h = decodeHeader(rec);
      } catch {
        return undefined;
      }
      if (h.term !== term) return undefined;
      // Its pieces must be the records right after it, inside the shard.
      if (h.pieces && a.found.index + h.pieces.length >= ref[2]) return undefined;
      // Proven, so the publisher's: what 'over' is checked by must hold.
      if (rec.length > ref[7]) throw new IntegrityError('publisher', `a header of ${rec.length} bytes is in a shard whose largest header, the manifest says, is ${ref[7]}`);
      return { answer: canonical.term(a, { found: proofOf(a.found, rec) }), header: h };
    }
    if (ref[2] === 0) return { answer: canonical.term(a, {}), header: null }; // an empty shard
    const before = a.before && provenRecord(ref, a.before);
    const after = a.after && provenRecord(ref, a.after);
    if (a.before && !before) return undefined;
    if (a.after && !after) return undefined;
    const bt = before && entryTerm(before);
    const at = after && entryTerm(after);
    // Adjacent neighbours with the term strictly between them, or the ends of the shard.
    let ok = false;
    if (before && after) ok = a.before!.index + 1 === a.after!.index && bt! < term && term < at!;
    else if (after) ok = a.after!.index === 0 && term < at!;
    else if (before) ok = a.before!.index === ref[2] - 1 && bt! < term;
    if (!ok) return undefined;
    // The record after where it would be starts the next word: its header (as headerBound counts on).
    if (after && (recordKey(after).part !== 0 || after.length > ref[7]))
      throw new IntegrityError('publisher', `the record after where "${term}" would be is not a header of at most ${ref[7]} bytes (the shard's largest header, the manifest says)`);
    return { answer: canonical.term(a, { before: before ? proofOf(a.before!, before) : undefined, after: after ? proofOf(a.after!, after) : undefined }), header: null };
  }

  /** A document's answer, checked against the root of the shard holding its live copy; and as a node writes it. */
  private checkDoc(a: DocAnswer | undefined): { answer: DocAnswer; doc: DocRecord } | undefined {
    if (!a || typeof a !== 'object' || !Number.isSafeInteger(a.no)) return undefined;
    const at = this.view!.locate(a.no);
    const dr = at && this.view!.docRef(at.k, at.pos);
    if (!dr || a.proof?.index !== dr.index) return undefined;
    const rec = provenRecord(dr.ref, a.proof);
    if (!rec) return undefined;
    let doc: DocRecord;
    try {
      doc = decodeDoc(rec);
    } catch {
      throw new IntegrityError('publisher', `document ${a.no} is not a readable record`);
    }
    return { answer: canonical.doc(a.no, proofOf(a.proof, rec)), doc };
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
   * proven against the signed manifest, and the whole of it the one answer
   * the fill gives. Only the normalised words go, sorted, with which are
   * tags only (what the node needs to choose what to send): not the text as
   * typed, nor the words' order.
   */
  private async lookup(q: ReturnType<typeof parseQuery>, asked: number, caught: { node: string; why: string }[]): Promise<{ hits: RankedHit[]; proven: number; complete: boolean }> {
    const m = this.manifest!;
    const terms = [...q.lookups].sort();
    const words = q.terms.map((x) => [x.t, x.tagOnly] as [string, boolean]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : Number(a[1]) - Number(b[1])));
    // What a node refuses is not sent (its refusal, quick and of another size, would show).
    if (words.length > MAX_WORDS || terms.some((t) => t.length > MAX_TERM)) throw new Error(`a search of more than ${MAX_WORDS} words, or with a word longer than ${MAX_TERM} letters, is not sent`);
    // As many results as a node fills for, no more (it would rightly fill for fewer than asked).
    const limit = Math.min(MAX_RESULTS, Math.max(1, Math.floor(asked) || 1));
    const qt: QueryTerm[] = words.map(([t, tagOnly]) => ({ t, tagOnly }));
    // A phrase that is not the words in order ("foo#bar"): the node cannot rule the phrase bonus out.
    const loose = q.phrase !== q.terms.map((x) => x.t).join(' ');
    // A node holding every pack: an answer may need any piece or document.
    const tries = await this.nodesFor(m.packs.map((_, i) => i));
    const wanted = Math.max(1, this.o.crossCheck ?? 1);
    let result: { hits: RankedHit[]; proven: number; complete: boolean } | undefined;
    let agreed = 0;
    /** An 'over' checked: the node, how many headers it sent, whether that is certain, and whether another node said the same. */
    let over: { node: string; sent: number; sure: boolean; confirmed?: boolean } | undefined;
    const holdsAll = "said the words' headers do not fit ('over'), but another node's answer, every part proven, holds";
    for (const n of tries) {
      if (this.flagged.has(n.url)) continue;
      let bytes: Uint8Array;
      try {
        const res = await this.request(n, `/dsearch/${this.x}/lookup`, n.prices.lookup, caught, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ terms, words, limit, ...(loose ? { loose } : {}) }) });
        if (!res.ok) continue;
        bytes = new Uint8Array(await res.arrayBuffer());
      } catch {
        continue;
      }
      this.stats.bytesDown += bytes.length;
      if (bytes.length !== m.answer) {
        this.flag(n.url, `its answer is ${bytes.length} bytes, not the index's one size (${m.answer}): the relay could learn from it`, caught);
        continue;
      }
      const r = await this.checkAnswer(q, qt, terms, bytes, limit, loose);
      if (typeof r === 'string') {
        this.flag(n.url, r, caught);
        continue;
      }
      if ('over' in r) {
        // Checked: the first headers, in order, and the next might not have fitted. Every node holds
        // the same records, so every honest node sends the same. Certain, it is the answer; else
        // (the next header's size is not known) another node is asked: an answer holding more
        // headers, proven, shows this one stopped early.
        if (result) {
          this.flag(n.url, `${holdsAll} them all`, caught);
          continue;
        }
        const said = { node: n.url, sent: r.over, sure: r.sure };
        if (over && said.sent !== over.sent) {
          const [early, more] = said.sent < over.sent ? [said, over] : [over, said];
          this.flag(early.node, `${holdsAll} ${more.sent} of them, not ${early.sent}`, caught);
          over = more;
        } else if (over) over.confirmed = true;
        else over = said;
        if (over.sure || over.confirmed) break;
        continue;
      }
      if (over) {
        // Every header, every part proven: the 'over' was not so.
        this.flag(over.node, `${holdsAll} them all`, caught);
        over = undefined;
      }
      if (result) {
        // A second node for comparison: there is one right answer, so any disagreement is a lie.
        const p = Math.min(result.proven, r.proven);
        const key = (x: { hits: RankedHit[] }) => x.hits.slice(0, p).map((h) => `${h.no} ${h.score}`).join(',');
        if (key(result) !== key(r)) this.flag(n.url, 'disagrees with another node (with valid proofs: impossible)', caught);
      } else result = r;
      if (++agreed >= wanted) break;
    }
    if (!result && over) throw new Error(`a search of ${terms.length} words needs more than one answer can hold${over.sure || over.confirmed ? '' : ' (one node said so; no other answered)'}`);
    if (!result) throw new Error(`no node answered for ${terms.length} word(s) with a valid proof`);
    return result;
  }

  /**
   * A node's answer checked: every part against the signed manifest, then
   * the whole against the one answer the fill gives over those parts
   * (replayAnswer); and what it proves. `over`: the headers do not fit,
   * checked (how many it sent, and whether that is certain: replayOver). A
   * string: why it is refused.
   */
  private async checkAnswer(
    q: ReturnType<typeof parseQuery>, qt: QueryTerm[], terms: string[], bytes: Uint8Array, limit: number, loose: boolean,
  ): Promise<{ hits: RankedHit[]; proven: number; complete: boolean } | { over: number; sure: boolean } | string> {
    const m = this.manifest!;
    const view = this.view!;
    let body: LookupAnswer;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes)) as LookupAnswer;
    } catch {
      return 'its answer is not JSON';
    }
    if (!body || typeof body !== 'object' || !Array.isArray(body.terms)) return 'its answer is not in the form every node sends';
    /** The answer is exactly this JSON, then spaces. */
    const exactly = (json: string) => {
      const e = utf8.encode(json);
      if (e.length > bytes.length) return false;
      for (let i = 0; i < e.length; i++) if (e[i] !== bytes[i]) return false;
      for (let i = e.length; i < bytes.length; i++) if (bytes[i] !== 0x20) return false;
      return true;
    };
    const notTheAnswer = 'its answer is not the one the fill gives (other records, another order, or padding inside it)';
    // The headers, in the fill's order: each word, in each segment.
    const order = terms.flatMap((t) => m.segments.map((_, k) => ({ t, k })));
    const headers = new Map<string, { answer: TermAnswer; header: Header | null }[]>(terms.map((t) => [t, []]));
    const sent: TermAnswer[] = [];
    for (const [i, a] of body.terms.entries()) {
      const o = order[i];
      if (!o) return notTheAnswer;
      const c = this.checkTerm(o.t, o.k, a);
      if (!c) return `its answer for "${o.t}" does not match the signed index`;
      headers.get(o.t)!.push(c);
      sent.push(c.answer);
    }
    if (body.over !== undefined) {
      const r = replayOver(m, qt, sent);
      if ('wrong' in r) return r.wrong;
      return exactly(r.json) ? { over: sent.length, sure: r.sure } : notTheAnswer;
    }
    if (sent.length < order.length) return `its answer has no header for "${order[sent.length]!.t}"`;
    if (!Array.isArray(body.pieces) || !Array.isArray(body.docs)) return 'its answer is not in the form every node sends';
    const pieces: Received['pieces'] = new Map();
    for (const p of body.pieces) {
      if (!p || typeof p !== 'object' || typeof p.term !== 'string' || !Number.isSafeInteger(p.seg)) return 'it sent a piece not in the form every node sends';
      const f = headers.get(p.term)?.[p.seg];
      const h = f?.header;
      const seg = m.segments[p.seg];
      if (!h?.pieces || !seg) return `it sent a piece of "${p.term}" that the signed index does not have`;
      const rec = provenRecord(seg.termShards[shardOf(p.term, seg.termShards.length)]!, p.proof);
      let piece: Piece | undefined;
      try {
        piece = rec && decodePiece(rec);
      } catch {
        piece = undefined;
      }
      // Proven, right after its header, and saying what the header says of it.
      if (!rec || !piece || piece.term !== p.term || p.proof.index !== f!.answer.found!.index + piece.part) return `a piece of "${p.term}" it sent is not in the signed index`;
      if (!pieceFits(h, piece)) throw new IntegrityError('publisher', `a piece of "${p.term}" does not match its header`);
      pieces.set(`${p.seg} ${p.term} ${piece.part}`, { answer: canonical.piece(p.term, p.seg, proofOf(p.proof, rec)), piece });
    }
    const docs: Received['docs'] = new Map();
    for (const a of body.docs) {
      const d = this.checkDoc(a);
      if (!d) return `document ${typeof a?.no === 'number' ? a.no : JSON.stringify(a?.no)} it sent is not in the signed index`;
      docs.set(a.no, d);
    }
    // The whole: the fill again, over what was sent. It must ask for nothing that was not sent, and give these bytes.
    const replay = await replayAnswer(view, qt, limit, { headers, pieces, docs }, { loose });
    if ('left' in replay) return `it left out ${replay.left}, with room for it`;
    if (!exactly(replay.json)) return notTheAnswer;
    const byPart = new Map<string, Map<number, Piece>>();
    for (const [key, p] of pieces) {
      const tk = key.slice(0, key.lastIndexOf(' '));
      if (!byPart.has(tk)) byPart.set(tk, new Map());
      byPart.get(tk)!.set(p.piece.part, p.piece);
    }
    const know = new Map<string, TermKnowledge[]>(terms.map((t) => [t, m.segments.map((_, k) => knowledge(view, k, headers.get(t)![k]!.header, byPart.get(`${k} ${t}`) ?? new Map()))]));
    const held = new Map<number, DocRecord>([...docs].map(([no, d]) => [no, d.doc]));
    const ev = evaluate(q.terms, know, held, view, m.minPrefix, limit, { phrase: q.phrase, check: true, loose });
    const shown = ev.results.slice(0, limit);
    // Every result shown is its creator's signed event (the others only bound what is proven, and their words were checked against the index).
    for (const r of shown) if (!verifyEvent(r.d.e)) throw new IntegrityError('publisher', `document ${r.no} is not a validly signed event`);
    const hits = shown.map((r) => ({ no: r.no, v: r.v, name: r.d.n, score: r.score }));
    return { hits, proven: ev.proven, complete: ev.complete };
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
    // Nodes caught here are reported with the next search, as those caught loading the manifest.
    const caught = this.loadCaught;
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
            const res = await this.request(n, `/dsearch/${this.x}/pack/${num(i)}`, n.prices.pack, caught);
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
