/**
 * One fixed-size answer for a 'query' search (docs/DISTRIBUTED_SEARCH.md):
 * what it holds, how a node fills it, and what it proves to the client.
 *
 * Every answer for an index is exactly `manifest.answer` bytes, whatever was
 * asked, so the relay (which knows the searcher's address) cannot tell a
 * rare word from a common one by its size. A common word's entry can be far
 * larger than that, so an answer holds, for every word and segment, the
 * word's header (or the proof that it is absent there), and then only the
 * pieces and documents that decide the top results, chosen by the node
 * (which reads the words anyway) until the answer is full:
 *
 * - A header lists its pieces: each one's first document and the OR of its
 *   documents' field bits, so the best score any document in a piece could
 *   have is known without the piece.
 * - A document's signed event gives its exact score for every word (as the
 *   on-device index scores it), and its field bits must match the entries.
 * - A result is **proven** when nothing the answer leaves out could rank
 *   above it: every piece left out, and every match whose event is left
 *   out, has a best possible score below it (or equal, and an older slot).
 *
 * The client shows the results; `proven` of them are certainly the top
 * ones. For most searches every result shown is proven (`complete`). For
 * searches of several very common words the answer may run out of room
 * first: the results shown are still real matches, ranked among themselves
 * exactly, but better ones may exist, and the client says so.
 *
 * The node and the client run the same evaluation, so the node knows when
 * to stop. The client also runs the node's whole fill again, over what was
 * sent (replayAnswer), and accepts only the answer it gives, byte for byte:
 * a node can refuse, but not choose what to leave out. The node is not told the words' order, so neither counts on it
 * for what is left out: the title-phrase bonus (+2, several words as a
 * phrase in the title) is possible for a document unless two of the words
 * are in no title of it, whole or as a prefix (in a phrase, every word but
 * the first is a whole title word, the last may be a prefix; a word too
 * short to have prefixes recorded may be that last). Results the client
 * scores exactly; the node leaves their bonus out, so it never counts as
 * proven what the client does not.
 */
import {
  F, IntegrityError, MAX_TERM, PHRASE_BONUS, docBits, fieldsOf, shardOf, termScore,
  type DocRecord, type Header, type IndexView, type Manifest, type Piece, type QueryTerm,
} from './index.ts';
import { tokens } from '../search-index.ts';
import { parseVideo, type VideoInfo } from '../nostr.ts';

/** A record and its Merkle proof against its shard's root (base64 record, hex path). */
export interface RecordProof {
  index: number;
  rec: string;
  path: string[];
}
/** A term's header in one segment of the index, or the neighbours that show it has none there. */
export interface TermAnswer {
  term: string;
  /** Which segment (the manifest's order). */
  seg: number;
  shard: number;
  /** Its header record (part 0). */
  found?: RecordProof;
  before?: RecordProof;
  after?: RecordProof;
  /** The node does not hold that shard. */
  missing?: true;
}
/** A piece of a term's entry in one segment: the record right after its header and earlier pieces. */
export interface PieceAnswer {
  term: string;
  seg: number;
  proof: RecordProof;
}
export interface DocAnswer {
  /** The document's slot. */
  no: number;
  proof: RecordProof;
}
/** A 'query' answer, padded to exactly the index's answer size. `over`: the words' headers alone did not fit. */
export interface LookupAnswer {
  terms: TermAnswer[];
  pieces: PieceAnswer[];
  docs: DocAnswer[];
  over?: true;
}

/** What is known of one query word in one segment, from an answer (or a whole copy). */
export interface TermKnowledge {
  /** Postings known: slot → field bits (live copies only). */
  known: Map<number, number>;
  /** The slots of `known`, ascending. */
  order: number[];
  /** Slot ranges [from, to) whose postings are not known, each with the OR of their bits. */
  unknown: [from: number, to: number, or: number][];
}

/** A word's knowledge in segment k: from its header (null: proven absent there) and the pieces received. */
export function knowledge(view: IndexView, k: number, h: Header | null, pieces: Map<number, Piece>): TermKnowledge {
  const known = new Map<number, number>();
  const order: number[] = [];
  const unknown: [number, number, number][] = [];
  if (!h) return { known, order, unknown };
  const lo = view.lo(k);
  // Pieces in order, postings ascending: `order` comes out ascending.
  const add = (docs: number[], bits: number[]) =>
    docs.forEach((r, i) => {
      const slot = lo + r;
      if (view.live(k, slot)) {
        known.set(slot, bits[i]!);
        order.push(slot);
      }
    });
  if (h.inline) add(h.inline.docs, h.inline.bits);
  else
    h.pieces!.forEach((d, j) => {
      const p = pieces.get(j + 1);
      if (p) add(p.docs, p.bits);
      else unknown.push([lo + d.first, pieceEnd(h, j, lo), d.or]);
    });
  return { known, order, unknown };
}

/** Where piece j (from 0) of a header's entry ends, as a slot (exclusive): the next one's start, or past every slot. */
const pieceEnd = (h: Header, j: number, lo: number) => (j + 1 < h.pieces!.length ? lo + h.pieces![j + 1]!.first : Number.MAX_SAFE_INTEGER);

/** First index in ascending `xs` whose value is at least x. */
function lowerBound(xs: number[], x: number) {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Piece `part` of a word's entry received: K, as knowledge() would give it, changed in place. */
export function learnPiece(view: IndexView, k: number, K: TermKnowledge, h: Header, piece: Piece) {
  const lo = view.lo(k);
  const from = lo + h.pieces![piece.part - 1]!.first;
  const slots: number[] = [];
  piece.docs.forEach((r, i) => {
    const slot = lo + r;
    if (view.live(k, slot)) {
      K.known.set(slot, piece.bits[i]!);
      slots.push(slot);
    }
  });
  // Pieces cover disjoint ranges: its postings go in one place.
  K.order.splice(lowerBound(K.order, from), 0, ...slots);
  const u = K.unknown.findIndex((r) => r[0] === from);
  if (u >= 0) K.unknown.splice(u, 1);
}

const EPS = 1e-9;

/** A document's event parsed once (a node re-evaluates as it fills an answer): its fields, and its bits per word. */
const parsedDocs = new WeakMap<DocRecord, { v: VideoInfo | undefined; fields?: string[][]; bits: Map<string, number> }>();
function parsed(d: DocRecord) {
  let p = parsedDocs.get(d);
  if (!p) {
    const v = parseVideo(d.e) ?? undefined;
    p = { v, fields: v && fieldsOf(v, d.n), bits: new Map() };
    parsedDocs.set(d, p);
  }
  return p;
}

export interface Result {
  no: number;
  score: number;
  d: DocRecord;
  v: VideoInfo;
}

/** Something the answer leaves out that might rank above a result: its best possible score, and its slot. */
interface Blocker {
  U: number;
  slot: number;
  k: number;
  /** The words whose piece covering `slot` is missing (none: only the document's event is). */
  missing: string[];
  /** Every document in slots [slot, …) none of the words' pieces cover, not one document. */
  range?: true;
}
/**
 * A node's blockers while it fills an answer, strongest first (a heap). They change only when a
 * piece is added, and then only in the slots it covers (`changed`: segment, slots [a, b)): those
 * found before are dropped as they come up, and the new ones pushed. A held document's blocker is
 * dropped too (documents are only ever added).
 */
export interface BlockerCache {
  heap?: Heap;
  /** Pieces added: their slots, and when (`seq`). */
  added?: { k: number; a: number; b: number; seq: number }[];
  seq?: number;
  changed?: { k: number; a: number; b: number }[];
}
/** A binary heap of blockers, strongest on top, each with when it was found. */
class Heap {
  private readonly xs: { b: Blocker; seq: number }[] = [];
  push(x: { b: Blocker; seq: number }) {
    const xs = this.xs;
    xs.push(x);
    for (let i = xs.length - 1; i > 0; ) {
      const up = (i - 1) >> 1;
      if (stronger(xs[i]!.b, xs[up]!.b) >= 0) break;
      [xs[i], xs[up]] = [xs[up]!, xs[i]!];
      i = up;
    }
  }
  peek() {
    return this.xs[0];
  }
  pop() {
    const xs = this.xs;
    const last = xs.pop()!;
    if (!xs.length) return;
    xs[0] = last;
    for (let i = 0; ; ) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < xs.length && stronger(xs[l]!.b, xs[m]!.b) < 0) m = l;
      if (r < xs.length && stronger(xs[r]!.b, xs[m]!.b) < 0) m = r;
      if (m === i) break;
      [xs[i], xs[m]] = [xs[m]!, xs[i]!];
      i = m;
    }
  }
}
/** Strongest first: higher U, then (within EPS) the lower slot; then segment, a document before a range. A total order, the same however the list was built. */
const stronger = (a: Blocker, b: Blocker) =>
  Math.abs(a.U - b.U) <= EPS ? a.slot - b.slot || a.k - b.k || Number(!!a.range) - Number(!!b.range) : b.U - a.U;

export interface Evaluation {
  /** Documents whose events the answer holds and which match every word: best first (score, then slot). */
  results: Result[];
  /** How many of the first results are proven to be the top ones. */
  proven: number;
  /** Proven top `limit` (or every match, if fewer). */
  complete: boolean;
  /** What would prove more: the strongest thing left out (for the node, filling an answer). */
  next?: Blocker;
}

/**
 * What an answer proves. `know` gives, for each lookup word, its knowledge
 * in each segment (the manifest's order); `docs` the events held, by slot.
 * With `phrase` (the client: it knows the words' order), each result's score
 * is exact; without (the node), the phrase bonus is left out of results and
 * counted as possible for everything left out, so what the node counts as
 * proven the client does too. A document whose bits disagree with an entry
 * is the publisher's lie: the client (`check`) refuses the index; the node
 * answers anyway, so the client sees the proof of it.
 */
export function evaluate(
  terms: QueryTerm[], know: Map<string, TermKnowledge[]>, docs: Map<number, DocRecord>, view: IndexView, minPrefix: number, limit: number,
  o: { phrase?: string; check?: boolean; loose?: boolean; cache?: BlockerCache } = {},
): Evaluation {
  const phrase = o.phrase;
  const multi = terms.length > 1;
  const TITLE = (1 << F.title) | (1 << (F.title + 4));
  const short = terms.map((q) => q.t.length < Math.max(2, minPrefix));
  /**
   * Could a document with (at most) these bits per word get the phrase bonus? (`loose`: a query
   * whose phrase is not its words in order, as with "foo#bar": the bonus is always possible.)
   */
  const bonus = (bits: number[]) => {
    if (!multi) return 0;
    if (o.loose) return PHRASE_BONUS;
    let lacking = 0;
    let lackingShort = 0;
    bits.forEach((b, i) => {
      if (!(b & TITLE)) {
        lacking++;
        if (short[i]) lackingShort++;
      }
    });
    return lacking <= 1 || (lacking === 2 && lackingShort >= 1) ? PHRASE_BONUS : 0;
  };
  const words = [...new Set(terms.map((q) => q.t))];
  const segments = view.m.segments.length;
  const covering = (K: TermKnowledge, slot: number) => {
    // Ranges are ascending and disjoint: binary search.
    let lo = 0;
    let hi = K.unknown.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = K.unknown[mid]!;
      if (slot < r[0]) hi = mid - 1;
      else if (slot >= r[1]) lo = mid + 1;
      else return r;
    }
    return undefined;
  };

  // Results: documents held. Their events give their exact bits for every word.
  const results: Result[] = [];
  for (const [no, d] of docs) {
    const at = view.locate(no);
    if (!at) continue;
    const p = parsed(d);
    const v = p.v;
    if (!v) {
      if (o.check) throw new IntegrityError('publisher', `document ${no} is not a pay-per-key video`);
      continue;
    }
    const bitsOf = (t: string) => {
      let b = p.bits.get(t);
      if (b === undefined) p.bits.set(t, (b = docBits(p.fields!, t, minPrefix)));
      return b;
    };
    for (const t of o.check ? words : []) {
      const K = know.get(t)![at.k]!;
      const is = bitsOf(t);
      const said = K.known.get(no);
      if (said !== undefined ? said !== is : !covering(K, no) && is !== 0)
        throw new IntegrityError('publisher', `the index says "${t}" is ${said ? '' : 'not '}in document ${no} (bits ${said ?? 0}), the event says ${is}`);
    }
    let score = 0;
    let all = true;
    for (const q of terms) {
      const s = termScore(bitsOf(q.t), q);
      if (!s) {
        all = false;
        break;
      }
      score += s;
    }
    if (!all) continue;
    if (multi && phrase && tokens(v.title).join(' ').includes(phrase)) score += PHRASE_BONUS;
    results.push({ no, score, d, v });
  }
  results.sort((a, b) => b.score - a.score || a.no - b.no);

  // Blockers: matches, possible or certain (a held document's event settles it); and ranges no word's pieces cover.
  // The strongest blocker whose document is not held (the same, found either way).
  let strongest: Blocker | undefined;
  const c = o.cache;
  if (!c) {
    for (const b of blockersOf()) if ((b.range || !docs.has(b.slot)) && (!strongest || stronger(b, strongest) < 0)) strongest = b;
  } else {
    if (!c.heap) {
      c.heap = new Heap();
      c.added = [];
      c.seq = 0;
      for (const b of blockersOf()) c.heap.push({ b, seq: 0 });
    }
    for (const ch of c.changed ?? []) {
      c.added!.push({ ...ch, seq: ++c.seq! });
      for (const b of blockersOf(ch)) c.heap.push({ b, seq: c.seq! });
    }
    c.changed = [];
    for (let top = c.heap.peek(); top; top = c.heap.peek()) {
      const stale = c.added!.some((r) => r.seq > top!.seq && r.k === top!.b.k && top!.b.slot >= r.a && top!.b.slot < r.b);
      if (!stale && (top.b.range || !docs.has(top.b.slot))) {
        strongest = top.b;
        break;
      }
      c.heap.pop();
    }
  }
  // A result beats a blocker if it scores more, or as much with a lower (newer) slot.
  const beats = (r: Result, b: Blocker) => r.score > b.U + EPS || (Math.abs(r.score - b.U) <= EPS && r.no < b.slot);
  let proven = 0;
  while (proven < Math.min(limit, results.length) && (!strongest || beats(results[proven]!, strongest))) proven++;
  const complete = proven === Math.min(limit, results.length) && (proven >= limit || !strongest);
  return { results, proven, complete, next: complete ? undefined : strongest };

  /** The blockers (in no order), in every segment, or only in segment `only.k`'s slots [a, b). */
  function blockersOf(only?: { k: number; a: number; b: number }): Blocker[] {
    const blockers: Blocker[] = [];
    const from = only?.a ?? Number.MIN_SAFE_INTEGER;
    const to = only?.b ?? Number.MAX_SAFE_INTEGER;
    for (let k = only?.k ?? 0; k < (only ? only.k + 1 : segments); k++) {
      const Ks = words.map((t) => know.get(t)![k]!);
      if (Ks.some((K) => !K.known.size && !K.unknown.length)) continue; // a word absent from this segment
      const byWord = new Map(words.map((t, i) => [t, Ks[i]!]));
      // Documents some word's known postings name.
      const seen = new Set<number>();
      for (const K of Ks) for (let i = lowerBound(K.order, from); i < K.order.length && K.order[i]! < to; i++) seen.add(K.order[i]!);
      for (const slot of seen) {
        let U = 0;
        const missing: string[] = [];
        const most: number[] = [];
        let ok = true;
        for (const q of terms) {
          const K = byWord.get(q.t)!;
          let bits = K.known.get(slot);
          if (bits === undefined) {
            const r = covering(K, slot);
            if (!r) {
              ok = false;
              break;
            }
            bits = r[2];
            if (!missing.includes(q.t)) missing.push(q.t);
          }
          const s = termScore(bits, q);
          if (!s) {
            ok = false;
            break;
          }
          most.push(bits);
          U += s;
        }
        if (ok) blockers.push({ U: U + bonus(most), slot, k, missing });
      }
      // Ranges where every word's postings are unknown: any document there might match.
      let cur: [number, number][] = [[from, to]];
      for (const K of Ks) {
        // Both lists ascending and disjoint: their intersection.
        const next: [number, number][] = [];
        let i = 0;
        let j = 0;
        while (i < cur.length && j < K.unknown.length) {
          const a = Math.max(cur[i]![0], K.unknown[j]![0]);
          const b = Math.min(cur[i]![1], K.unknown[j]![1]);
          if (a < b) next.push([a, b]);
          if (cur[i]![1] < K.unknown[j]![1]) i++;
          else j++;
        }
        cur = next;
        if (!cur.length) break;
      }
      for (const [a] of cur) {
        let U = 0;
        const most: number[] = [];
        let ok = true;
        for (const q of terms) {
          const bits = covering(byWord.get(q.t)!, a)![2];
          const s = termScore(bits, q);
          if (!s) {
            ok = false;
            break;
          }
          most.push(bits);
          U += s;
        }
        if (ok) blockers.push({ U: U + bonus(most), slot: a, k, missing: words, range: true });
      }
    }
    return blockers;
  }
}

/** Where a node's answer comes from: a word's header in a segment, its pieces, documents. */
export interface AnswerSource {
  /** Word t's header in segment k with its proof (null: proven absent there), and where it is in its shard. */
  header(t: string, k: number): Promise<{ answer: TermAnswer; header: Header | null }>;
  /** Piece `part` of word t in segment k (its header found). */
  piece(t: string, k: number, part: number): Promise<{ answer: PieceAnswer; piece: Piece }>;
  /** The document at a slot, with its proof. */
  doc(slot: number): Promise<{ answer: DocAnswer; doc: DocRecord } | undefined>;
}

const utf8 = new TextEncoder();
const bytesOf = (x: unknown) => utf8.encode(JSON.stringify(x)).length;

/** The most results one 'query' answer is filled for (a node fills for no more, so a client asks for no more). */
export const MAX_RESULTS = 100;
/** The most words one 'query' looks up (a node refuses more; a client sends no more). */
export const MAX_WORDS = 32;

/**
 * Every lookup's body, in bytes: room for the longest the client sends (MAX_WORDS words of MAX_TERM
 * letters, as terms and again as words, each letter at most 3 bytes in UTF-8: a pair of UTF-16 units
 * is 4), rounded up to a KiB. 20 KiB, against 256 KiB for the answer. The client sends every lookup
 * at this size; a node pads and holds its refusals only of requests of this size (node.ts).
 */
export const LOOKUP_BYTES = (() => {
  const w = '\uffff'.repeat(MAX_TERM);
  const most = utf8.encode(JSON.stringify({ terms: Array<string>(MAX_WORDS).fill(w), words: Array<[string, boolean]>(MAX_WORDS).fill([w, false]), limit: MAX_RESULTS, loose: true })).length;
  return Math.ceil(most / 1024) * 1024;
})();

/** How many hashes record `index` of `count` has in its Merkle path (as pathOf gives it). */
export function pathLength(index: number, count: number): number {
  let n = 0;
  for (let i = index, w = count; w > 1; i >>= 1, w = Math.ceil(w / 2)) if ((i ^ 1) < w) n++;
  return n;
}
const HEX0 = '0'.repeat(64);
/** A proof as large as one of record `index` of `count` can be, its record `largest` bytes. */
const proofAtMost = (index: number, count: number, largest: number, path = pathLength(index, count)): RecordProof => ({
  index, rec: 'A'.repeat(4 * Math.ceil(largest / 3)), path: Array<string>(path).fill(HEX0),
});

/*
 * What an item can take in an answer, at most (its JSON and a comma), known before it is fetched:
 * its place in its shard is known, so its proof's length is, and its record is at most its shard's
 * largest (the manifest says which). The node adds an item only while this fits; the client checks
 * the node stopped exactly there.
 */
/** Piece `part` of word t in segment k, its header record `at` in its shard. */
export function pieceBound(m: Manifest, t: string, k: number, at: number, part: number): number {
  const ref = m.segments[k]!.termShards[shardOf(t, m.segments[k]!.termShards.length)]!;
  return bytesOf({ term: t, seg: k, proof: proofAtMost(at + part, ref[2], ref[6]) }) + 1;
}
/** The document at a slot (undefined: no live document there). */
export function docBound(view: IndexView, slot: number): number | undefined {
  const l = view.locate(slot);
  const d = l && view.docRef(l.k, l.pos);
  return d && bytesOf({ no: slot, proof: proofAtMost(d.index, d.ref[2], d.ref[6]) }) + 1;
}
/**
 * Word t's header in segment k, or the two neighbours that show it absent. Its place is not known
 * (so the longest path), but what it can be is: a header, at most the shard's largest header; or,
 * absent, the record before where it would be (the last of the word before: a header or a piece,
 * at most the shard's largest record) and the record after (the next word's header).
 */
export function headerBound(m: Manifest, t: string, k: number): number {
  const S = m.segments[k]!.termShards.length;
  const shard = shardOf(t, S);
  const ref = m.segments[k]!.termShards[shard]!;
  if (!ref[2]) return bytesOf({ term: t, seg: k, shard }) + 1;
  const path = pathLength(0, ref[2]);
  const header = proofAtMost(ref[2] - 1, ref[2], ref[7], path);
  const any = proofAtMost(ref[2] - 1, ref[2], ref[6], path);
  return Math.max(bytesOf({ term: t, seg: k, shard, found: header }), bytesOf({ term: t, seg: k, shard, before: any, after: header })) + 1;
}
/**
 * The least word t's header in segment k can take (its JSON, no comma): one proof (found, or one
 * neighbour at an end of the shard), of a one-byte record at index 0, with the shortest path any
 * record of the shard has (the last record's: it alone can lack a sibling, at every level).
 */
export function headerLeast(m: Manifest, t: string, k: number): number {
  const S = m.segments[k]!.termShards.length;
  const shard = shardOf(t, S);
  const n = m.segments[k]!.termShards[shard]![2];
  if (!n) return bytesOf({ term: t, seg: k, shard });
  return bytesOf({ term: t, seg: k, shard, found: { index: 0, rec: 'AA==', path: Array<string>(pathLength(n - 1, n)).fill(HEX0) } });
}

/**
 * Fill one answer, as a node does: every word's header (or absence) in
 * every segment, then, while there is room, whatever proves the next
 * result (the piece that could hold a better match, or a match's event), as
 * the client will evaluate it. The answer unpadded, and its size; the node
 * pads it to `view.m.answer`.
 *
 * Only one answer is right for a query: the client runs this same fill over
 * what the node sent (replayAnswer, below) and accepts nothing else. So the
 * fill is deterministic, and it stops at the first item whose largest
 * possible size (above) does not fit, not at its actual size, which the
 * client cannot know without the item.
 *
 * If the headers alone do not fit (`over`), the answer holds as many as
 * fit, in order, so the client can check the next one might not have.
 */
export async function fillAnswer(
  view: IndexView, words: QueryTerm[], limit: number, src: AnswerSource, o: { loose?: boolean; withhold?: boolean } = {},
): Promise<{ out: LookupAnswer; size: number; ev?: Evaluation }> {
  const m = view.m;
  const room = m.answer;
  const terms = [...new Set(words.map((w) => w.t))];
  const out: LookupAnswer = { terms: [], pieces: [], docs: [] };
  const headers = new Map<string, (Header | null)[]>();
  /** Where each word's header is in its shard, by segment (its pieces follow it). */
  const at = new Map<string, number[]>();
  for (const t of terms) {
    const parts = await Promise.all(m.segments.map((_, k) => src.header(t, k)));
    headers.set(t, parts.map((p) => p.header));
    at.set(t, parts.map((p) => p.answer.found?.index ?? -1));
    for (const p of parts) out.terms.push(p.answer);
  }
  let size = bytesOf(out);
  if (size > room) {
    const over: LookupAnswer = { terms: [], pieces: [], docs: [], over: true };
    let s = bytesOf(over);
    for (const [i, a] of out.terms.entries()) {
      const n = bytesOf(a) + (i ? 1 : 0);
      if (s + n > room) break;
      over.terms.push(a);
      s += n;
    }
    return { out: over, size: s };
  }
  const got = new Map<string, Map<number, Piece>[]>(terms.map((t) => [t, m.segments.map(() => new Map<number, Piece>())]));
  const know = new Map<string, TermKnowledge[]>(terms.map((t) => [t, m.segments.map((_, k) => knowledge(view, k, headers.get(t)![k]!, got.get(t)![k]!))]));
  const docs = new Map<number, DocRecord>();
  /** Add an item if it fits (its JSON, and a comma). Always, unless the manifest understates a shard's largest record. */
  const fits = (item: unknown) => {
    const n = bytesOf(item) + 1;
    if (size + n > room) return false;
    size += n;
    return true;
  };
  const cache: BlockerCache = {};
  /**
   * Add what blocker b lacks: its document; or, of the pieces covering its slot, the one with the
   * fewest documents (the rarest word's: it alone may rule the slot, or most of a range, out).
   */
  const add = async (b: Blocker): Promise<'added' | 'full' | 'none'> => {
    if (!b.missing.length) {
      if (docs.has(b.slot)) return 'none';
      const bound = docBound(view, b.slot);
      if (bound === undefined) return 'none';
      if (size + bound > room) return 'full';
      const d = await src.doc(b.slot);
      if (!d) return 'none';
      if (!fits(d.answer)) return 'full';
      out.docs.push(d.answer);
      docs.set(b.slot, d.doc);
      return 'added';
    }
    let best: { t: string; h: Header; part: number; count: number } | undefined;
    for (const t of b.missing) {
      const h = headers.get(t)![b.k]!;
      const rel = b.slot - view.lo(b.k);
      // The piece covering that slot: the last one starting at or before it.
      let lo = 0;
      let hi = h.pieces!.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (h.pieces![mid]!.first <= rel) lo = mid;
        else hi = mid - 1;
      }
      if (got.get(t)![b.k]!.has(lo + 1)) continue;
      const count = h.pieces![lo]!.count;
      if (!best || count < best.count) best = { t, h, part: lo + 1, count };
    }
    if (!best) return 'none';
    if (size + pieceBound(m, best.t, b.k, at.get(best.t)![b.k]!, best.part) > room) return 'full';
    const p = await src.piece(best.t, b.k, best.part);
    if (!fits(p.answer)) return 'full';
    out.pieces.push(p.answer);
    got.get(best.t)![b.k]!.set(best.part, p.piece);
    learnPiece(view, b.k, know.get(best.t)![b.k]!, best.h, p.piece);
    // The slots that piece covers: only the blockers there change.
    const lo = view.lo(b.k);
    (cache.changed ??= []).push({ k: b.k, a: lo + best.h.pieces![best.part - 1]!.first, b: pieceEnd(best.h, best.part - 1, lo) });
    return 'added';
  };
  // What the strongest blocker lacks, until it might not fit: which is what the client checks. The
  // blockers change only where a piece was added (a document only takes one away).
  let ev: Evaluation | undefined;
  while (!o.withhold) {
    ev = evaluate(words, know, docs, view, m.minPrefix, limit, { loose: o.loose, cache });
    if (!ev.next) break;
    if ((await add(ev.next)) !== 'added') break;
  }
  return { out, size, ev };
}

/** What a node sent, each part already checked against the signed manifest (the client's side). */
export interface Received {
  /** By word, by segment: its answer and header (null: proven absent). */
  headers: Map<string, { answer: TermAnswer; header: Header | null }[]>;
  /** By `${seg} ${term} ${part}`. */
  pieces: Map<string, { answer: PieceAnswer; piece: Piece }>;
  docs: Map<number, { answer: DocAnswer; doc: DocRecord }>;
}

/**
 * The client's check of a whole answer: the fill run again over what the
 * node sent. It must ask only for what was sent, and its answer, as JSON,
 * must be exactly the bytes sent before the padding. So a node can neither
 * leave out what the fill would have added (it had room), nor send other
 * records in its place, nor reorder them, nor pad inside its JSON. The
 * parts are rebuilt from what was checked (`canonical`), so nothing else in
 * them counts. Returns the JSON, or what the node left out.
 */
export async function replayAnswer(view: IndexView, words: QueryTerm[], limit: number, got: Received, o: { loose?: boolean } = {}): Promise<{ json: string } | { left: string }> {
  const src: AnswerSource = {
    header: async (t, k) => got.headers.get(t)![k]!,
    piece: async (t, k, part) => {
      const p = got.pieces.get(`${k} ${t} ${part}`);
      if (!p) throw new LeftOut(`piece ${part} of "${t}"`);
      return p;
    },
    doc: async (slot) => {
      const d = got.docs.get(slot);
      if (!d) throw new LeftOut(`document ${slot}`);
      return d;
    },
  };
  try {
    return { json: JSON.stringify((await fillAnswer(view, words, limit, src, o)).out) };
  } catch (e) {
    if (e instanceof LeftOut) return { left: e.message };
    throw e;
  }
}
class LeftOut extends Error {}

/**
 * Over: the headers alone do not fit. What the node sent (the first headers, in order, as checked)
 * is right if, with them, the next header did not fit. The client cannot know the next header's
 * size without it: if even its largest (headerBound) would have fitted, the node is wrong; if even
 * its least (headerLeast) would not have, the node is right (`sure`); between the two, it may be
 * either, and only an answer holding more headers shows it wrong (the client asks another node).
 * Returns the JSON, or why it is wrong.
 */
export function replayOver(m: Manifest, words: QueryTerm[], sent: TermAnswer[]): { json: string; sure: boolean } | { wrong: string } {
  const order = [...new Set(words.map((w) => w.t))].flatMap((t) => m.segments.map((_, k) => ({ t, k })));
  if (sent.length >= order.length) return { wrong: 'it said the headers do not fit, and sent them all' };
  const over: LookupAnswer = { terms: sent, pieces: [], docs: [], over: true };
  const next = order[sent.length]!;
  const size = bytesOf(over) + (sent.length ? 1 : 0);
  if (size + headerBound(m, next.t, next.k) - 1 <= m.answer) return { wrong: `it said the headers do not fit, with room for the next one ("${next.t}")` };
  return { json: JSON.stringify(over), sure: size + headerLeast(m, next.t, next.k) > m.answer };
}

/** The parts of an answer as a node writes them (the client rebuilds what it checked the same way). */
export const canonical = {
  proof: (index: number, rec: string, path: string[]): RecordProof => ({ index, rec, path }),
  term: (a: TermAnswer, p: { found?: RecordProof; before?: RecordProof; after?: RecordProof }): TermAnswer =>
    p.found ? { term: a.term, seg: a.seg, shard: a.shard, found: p.found } : { term: a.term, seg: a.seg, shard: a.shard, before: p.before, after: p.after },
  piece: (term: string, seg: number, proof: RecordProof): PieceAnswer => ({ term, seg, proof }),
  doc: (no: number, proof: RecordProof): DocAnswer => ({ no, proof }),
};
