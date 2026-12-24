/**
 * Adversarial review of the `search` branch (review-dec): distributed search's
 * one-size 'query' answer and append-only 'full' index.
 *
 * Most tests here need nothing: a node is played in-process by a fetch that
 * answers as src/tube/dsearch/node.ts does (fillAnswer over the index's own
 * records), so a lying node is the honest answer changed in one way. Each test
 * asserts what should hold, so it fails while the finding stands.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import type { NostrEvent } from '../src/tube/nostr.ts';
import {
  IndexView, buildIndex, compareKeys, decodeDoc, decodeHeader, decodePiece, docBits, fieldsOf, indexEvent, manifestBytes, parseIndexEvent, pathOf, recordKey, shardOf, splitRecords, treeLevels,
  type BuildOptions, type BuiltIndex, type QueryTerm,
} from '../src/tube/dsearch/index.ts';
import { fillAnswer, type AnswerSource, type LookupAnswer, type RecordProof, type TermAnswer } from '../src/tube/dsearch/answer.ts';
import { DSearchClient, type NodeOffer } from '../src/tube/dsearch/client.ts';
import { parseVideo } from '../src/tube/nostr.ts';
import { catalogue } from './lib/dsearch-fixture.ts';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import type { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { parseNodeOffer } from '../src/tube/dsearch/client.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import type { VideoInfo } from '../src/tube/nostr.ts';
import { synthCatalogue } from '../scripts/lib/dsearch-synth.ts';

const newSk = () => bytesToHex(generateSecretKey());
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');

/** What a node answers from: the index's own records, proven as node.ts proves them. */
function memorySource(index: BuiltIndex): AnswerSource & { view: IndexView } {
  const m = index.manifest;
  const view = new IndexView(m);
  const shards = new Map<string, { recs: Uint8Array[]; levels: Uint8Array[][] }>();
  const shard = (k: number, kind: 't' | 'd', n: number) => {
    const key = `${k}${kind}${n}`;
    let c = shards.get(key);
    if (!c) {
      const files = kind === 't' ? index.segments[k]!.termShards : index.segments[k]!.docShards;
      const recs = splitRecords(files[n]!);
      shards.set(key, (c = { recs, levels: treeLevels(recs) }));
    }
    return c;
  };
  const proof = (c: { recs: Uint8Array[]; levels: Uint8Array[][] }, i: number): RecordProof => ({ index: i, rec: b64(c.recs[i]!), path: pathOf(c.levels, i) });
  const at = new Map<string, { c: ReturnType<typeof shard>; i: number }>();
  return {
    view,
    header: async (t, k) => {
      const n = shardOf(t, m.segments[k]!.termShards.length);
      const c = shard(k, 't', n);
      const key = { term: t, part: 0 };
      let lo = 0;
      let hi = c.recs.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (compareKeys(recordKey(c.recs[mid]!), key) < 0) lo = mid + 1;
        else hi = mid;
      }
      if (lo < c.recs.length && recordKey(c.recs[lo]!).term === t) {
        at.set(`${k} ${t}`, { c, i: lo });
        return { answer: { term: t, seg: k, shard: n, found: proof(c, lo) } as TermAnswer, header: decodeHeader(c.recs[lo]!) };
      }
      return { answer: { term: t, seg: k, shard: n, before: lo > 0 ? proof(c, lo - 1) : undefined, after: lo < c.recs.length ? proof(c, lo) : undefined } as TermAnswer, header: null };
    },
    piece: async (t, k, part) => {
      const f = at.get(`${k} ${t}`)!;
      return { answer: { term: t, seg: k, proof: proof(f.c, f.i + part) }, piece: decodePiece(f.c.recs[f.i + part]!) };
    },
    doc: async (slot) => {
      const l = view.locate(slot);
      if (!l) return undefined;
      const c = shard(l.k, 'd', Math.floor(l.pos / m.docsPerShard));
      const i = l.pos % m.docsPerShard;
      return { answer: { no: slot, proof: proof(c, i) }, doc: decodeDoc(c.recs[i]!) };
    },
  };
}

/** A valid proof of document `slot`, whatever was asked (for a node padding its answer with real records). */
function docProof(index: BuiltIndex, slot: number) {
  const view = new IndexView(index.manifest);
  const l = view.locate(slot)!;
  const recs = splitRecords(index.segments[l.k]!.docShards[Math.floor(l.pos / index.manifest.docsPerShard)]!);
  const i = l.pos % index.manifest.docsPerShard;
  return { no: slot, proof: { index: i, rec: b64(recs[i]!), path: pathOf(treeLevels(recs), i) } };
}

type Lie = (honest: LookupAnswer, words: QueryTerm[]) => string;
const padEnd = (text: string, to: number) => text + ' '.repeat(to - Buffer.byteLength(text));

/**
 * A node played in-process, at `url`: the manifest, its info page (holding every pack), and 'query'
 * answers filled as node.ts fills them; `lie` turns the honest answer into what it sends.
 */
function fakeNode(index: BuiltIndex, url: string, o: { lie?: Lie; seen?: { url: string; bytes: number }[] } = {}) {
  const x = index.manifestSha;
  const src = memorySource(index);
  const offer: NodeOffer = { url, pubkey: newSk(), name: url, mint: 'http://mint.invalid', unit: 'sat', prices: { lookup: 1, pack: 1 }, serves: [x], event: {} as NostrEvent };
  const handle = async (path: string, body: string | undefined): Promise<Response> => {
    if (path === '/dsearch/info') return Response.json({ indexes: [{ x, packs: index.manifest.packs.map((p) => p[0]) }] });
    if (path === `/dsearch/${x}/manifest`) return new Response(manifestBytes(index.manifest));
    if (path === `/dsearch/${x}/lookup`) {
      const req = JSON.parse(body!.trim()) as { terms: string[]; words?: [string, boolean][]; limit?: number; loose?: boolean };
      const words = req.words?.length ? req.words.map(([t, tagOnly]) => ({ t, tagOnly })) : req.terms.map((t) => ({ t, tagOnly: false }));
      const { out } = await fillAnswer(src.view, words, Math.min(100, Math.max(1, req.limit ?? 20)), src, { loose: req.loose === true });
      const text = o.lie ? o.lie(out, words) : padEnd(JSON.stringify(out), index.manifest.answer);
      return new Response(text);
    }
    return new Response('not found', { status: 404 });
  };
  return { offer, handle };
}

/** One fetch for several fake nodes, recording every request's URL and body size in bytes (what the relay would carry). */
function fetchFor(nodes: ReturnType<typeof fakeNode>[], seen: { url: string; bytes: number }[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const n = nodes.find((x) => x.offer.url === u.origin)!;
    const body = typeof init?.body === 'string' ? init.body : undefined;
    seen.push({ url: u.pathname, bytes: body === undefined ? 0 : Buffer.byteLength(body) });
    return n.handle(u.pathname, body);
  }) as typeof fetch;
}

/** A wallet that pays with a made-up token and counts what it paid. */
function fakeWallet() {
  const w = { paid: 0, pay: async (n: number) => ((w.paid += n), { token: `cashuBfake${'A'.repeat(300)}`, cost: n, refund: async () => true }) };
  return w;
}

const cat = catalogue(400, 5);
// As test/dsearch-answer.test.ts: small pieces, an answer far smaller than the default, so common words are split.
const BUILD = { termShardBytes: 4096, docsPerShard: 16, packBytes: 64 * 1024, createdAt: 1_760_300_000, pieceBytes: 256, answerBytes: 48 * 1024 } as BuildOptions;
const index = buildIndex(cat.videos, cat.names, BUILD);
const event = indexEvent('videos', index.manifest, newSk());
const key = (h: { v: { address: string }; score: number }) => `${h.v.address} ${h.score.toFixed(6)}`;
const client = (nodes: ReturnType<typeof fakeNode>[], wallet = fakeWallet(), seen?: { url: string; bytes: number }[]) =>
  new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: nodes.map((n) => n.offer), wallet, mode: 'query', fetch: fetchFor(nodes, seen) });

/** Documents matching none of these words (for a node filling its answer with real, proven, useless records). */
function unrelatedSlots(words: string[]): number[] {
  const view = new IndexView(index.manifest);
  const out: number[] = [];
  for (let slot = 0; slot < index.manifest.docs; slot++) {
    const d = memorySourceDoc(view, slot);
    const v = parseVideo(d.e)!;
    if (words.every((t) => docBits(fieldsOf(v, d.n), t, index.manifest.minPrefix) === 0)) out.push(slot);
  }
  return out;
}
function memorySourceDoc(view: IndexView, slot: number) {
  const l = view.locate(slot)!;
  const recs = splitRecords(index.segments[l.k]!.docShards[Math.floor(l.pos / index.manifest.docsPerShard)]!);
  return decodeDoc(recs[l.pos % index.manifest.docsPerShard]!);
}

describe('review-dec search: a node leaving out what decides the results', () => {
  const Q = 'art'; // common in this catalogue: its honest answer proves the top results with pieces and events

  it('control: the in-process honest node gives complete, proven results', async () => {
    const r = await client([fakeNode(index, 'http://honest.invalid')]).search(Q);
    assert.ok(r.hits.length >= 10 && r.proven >= 10, `hits ${r.hits.length}, proven ${r.proven}`);
    assert.equal(r.caught.length, 0);
  });

  it("a node that sends only the headers is caught even when it pads with spaces inside its JSON, not after it", async () => {
    // node.ts pads with trailing spaces, and the client measures the room left by stripping trailing
    // spaces. The same padding put before the closing brace parses the same, and leaves no room.
    const lie: Lie = (honest) => {
      const text = JSON.stringify({ terms: honest.terms, pieces: [], docs: [] });
      return text.slice(0, -1) + ' '.repeat(index.manifest.answer - Buffer.byteLength(text)) + '}';
    };
    const honest = fakeNode(index, 'http://honest.invalid');
    const liar = fakeNode(index, 'http://liar.invalid', { lie });
    const want = await client([honest]).search(Q);
    const r = await client([liar, honest]).search(Q);
    assert.ok(
      r.caught.length === 1 && r.caught[0]!.node === 'http://liar.invalid' && r.hits.map(key).join() === want.hits.map(key).join(),
      `the withholding node was accepted (caught ${r.caught.length}): ${r.hits.length} hits, ${r.proven} proven, complete ${r.complete} (honest: ${want.hits.length} hits, ${want.proven} proven)`,
    );
  });

  it('a node that fills its answer with real but useless records (events matching no word) is caught', async () => {
    // Every record is proven, so each passes; the answer is full, so "it had no room" holds. But the
    // events that prove the top results were left out for events that match nothing.
    const useless = unrelatedSlots([Q]).map((s) => docProof(index, s));
    const lie: Lie = (honest) => {
      const out = { terms: honest.terms, pieces: [] as unknown[], docs: [] as unknown[] };
      for (const d of useless) {
        out.docs.push(d);
        if (Buffer.byteLength(JSON.stringify(out)) > index.manifest.answer - 64) {
          out.docs.pop();
          break;
        }
      }
      return padEnd(JSON.stringify(out), index.manifest.answer);
    };
    const honest = fakeNode(index, 'http://honest.invalid');
    const liar = fakeNode(index, 'http://liar.invalid', { lie });
    const want = await client([honest]).search(Q);
    const r = await client([liar, honest]).search(Q);
    assert.ok(
      r.caught.length === 1 && r.caught[0]!.node === 'http://liar.invalid' && r.hits.map(key).join() === want.hits.map(key).join(),
      `the padding node was accepted (caught ${r.caught.length}): ${r.hits.length} hits, ${r.proven} proven, complete ${r.complete} (honest: ${want.hits.length} hits, ${want.proven} proven)`,
    );
  });

  it('a node that hides one chosen video (the top result) is caught', async () => {
    // Targeted: drop only the top result's event, and fill the room it took with a useless event.
    const honest = fakeNode(index, 'http://honest.invalid');
    const want = await client([honest]).search(Q);
    const target = want.hits[0]!.no;
    const useless = unrelatedSlots([Q]).map((s) => docProof(index, s));
    const lie: Lie = (h) => {
      const out = { terms: h.terms, pieces: h.pieces, docs: h.docs.filter((d) => d.no !== target) as unknown[] };
      for (const d of useless) {
        out.docs.push(d);
        if (Buffer.byteLength(JSON.stringify(out)) > index.manifest.answer - 64) {
          out.docs.pop();
          break;
        }
      }
      return padEnd(JSON.stringify(out), index.manifest.answer);
    };
    const r = await client([fakeNode(index, 'http://liar.invalid', { lie }), honest]).search(Q);
    assert.ok(
      r.caught.length === 1 || r.hits.some((h) => h.no === target),
      `video ${target} (honest rank 1) is gone and nobody was caught: ${r.hits.length} hits, ${r.proven} proven, complete ${r.complete}`,
    );
  });
});

describe("review-dec search: a search whose headers do not fit ('over')", () => {
  it('is paid for, and sent through the relay, once per search, not once per node', async () => {
    // Many words, each with a header in the one segment: their headers alone overflow 8 KiB answers.
    const small = buildIndex(cat.videos, cat.names, { ...BUILD, answerBytes: 8 * 1024 } as BuildOptions);
    const ev = indexEvent('videos', small.manifest, newSk());
    const nodes = ['http://a.invalid', 'http://b.invalid', 'http://c.invalid'].map((u) => fakeNode(small, u));
    const wallet = fakeWallet();
    const seen: { url: string; bytes: number }[] = [];
    const c = new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: nodes.map((n) => n.offer), wallet, mode: 'query', fetch: fetchFor(nodes, seen) });
    await c.load();
    const q = 'fractal sierpinski triangle drifting across retro palettes colour speedrun dungeon procedural game characters vote calm river forest night city lights';
    const err = await c.search(q).then(() => undefined, (e: Error) => e.message);
    const lookups = seen.filter((s) => s.url.endsWith('/lookup')).length;
    assert.match(String(err), /more than one answer can hold/);
    assert.deepEqual({ lookups, paid: wallet.paid }, { lookups: 1, paid: 1 }, `one search of very common/many words: ${lookups} lookups through the relay, ${wallet.paid} sat paid`);
  });
});

describe('review-dec search: an honest node asked for more than 100 results', () => {
  it('is not flagged as a liar (node.ts caps the limit at 100; the client checks against the limit it asked)', async () => {
    const big = buildIndex(cat.videos, cat.names, { ...BUILD, answerBytes: 256 * 1024 } as BuildOptions);
    const ev = indexEvent('videos', big.manifest, newSk());
    const n = fakeNode(big, 'http://honest.invalid');
    const c = new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: [n.offer], wallet: fakeWallet(), mode: 'query', fetch: fetchFor([n]) });
    const r = await c.search('art', 150).catch((e: Error) => e.message);
    assert.deepEqual([...c.flagged], [], `search('art', 150): ${typeof r === 'string' ? r : `${r.hits.length} hits`}`);
  });
});

describe('review-dec search: what the relay sees of a request', () => {
  it("every 'query' request is one size, whatever the script of the words", async () => {
    // client.ts pads the body to a multiple of 2048 UTF-16 units (body.length), not bytes.
    const sizes: Record<string, number> = {};
    for (const q of ['privet mir', 'привет мир', '日本語の動画']) {
      const seen: { url: string; bytes: number }[] = [];
      const c = client([fakeNode(index, 'http://honest.invalid')], fakeWallet(), seen);
      await c.search(q).catch(() => undefined);
      sizes[q] = seen.find((s) => s.url.endsWith('/lookup'))!.bytes;
    }
    assert.equal(new Set(Object.values(sizes)).size, 1, `request bodies in bytes: ${JSON.stringify(sizes)}`);
  });
});

describe('review-dec search: a node blaming the publisher', () => {
  it("a document sent under its slot as a string (\"5\" for 5) gets the node caught, not the publisher's index refused", async () => {
    const honest = fakeNode(index, 'http://honest.invalid');
    const want = await client([honest]).search('fractal');
    const lie: Lie = (h) => padEnd(JSON.stringify({ ...h, docs: [...h.docs, { ...h.docs[0]!, no: String(h.docs[0]!.no) }] }), index.manifest.answer);
    let r: Awaited<ReturnType<DSearchClient['search']>> | undefined;
    let threw: string | undefined;
    try {
      r = await client([fakeNode(index, 'http://liar.invalid', { lie }), honest]).search('fractal');
    } catch (e) {
      threw = `${(e as Error).constructor.name} (${(e as { who?: string }).who}): ${(e as Error).message}`;
    }
    assert.equal(threw, undefined, 'the search failed, blaming the publisher');
    assert.deepEqual(r!.hits.map(key), want.hits.map(key));
    assert.equal(r!.caught.length, 1);
  });
});

// ------------------------------------------------------------------ the 250 ms hold, with a mint farther away than the test's

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

/**
 * A mint reached through a proxy that adds `delay.ms` to every swap (as a remote mint's round trip
 * would), and records each swap: when it started and when its answer went back (on this process's
 * clock, which the node and the client, run in this process too, share), and what was asked.
 */
async function slowMint(delay: { ms: number }) {
  const swaps: { start: number; end: number; body: string }[] = [];
  const server = createServer(async (req, res) => {
    const start = performance.now();
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const swap = req.method === 'POST' && req.url === '/v1/swap';
    if (swap && delay.ms) await new Promise((r) => setTimeout(r, delay.ms));
    const up = await fetch(`${MINT}${req.url}`, { method: req.method, headers: { 'Content-Type': req.headers['content-type'] ?? 'application/json' }, body: req.method === 'GET' ? undefined : Buffer.concat(chunks) });
    res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') ?? 'application/json' });
    res.end(Buffer.from(await up.arrayBuffer()));
    if (swap) swaps.push({ start, end: performance.now(), body: Buffer.concat(chunks).toString() });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, swaps, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const median = (xs: number[]) => {
  const a = [...xs].sort((x, y) => x - y);
  return a.length % 2 ? a[a.length >> 1]! : (a[a.length / 2 - 1]! + a[a.length / 2]!) / 2;
};

/**
 * The shift shown by paired differences `d`: the Hodges-Lehmann estimate (the median of the
 * averages of every two of them, each with itself too) and its confidence interval at 1 - alpha
 * from the Wilcoxon signed-rank test, exact for this many pairs. It assumes only that, with no
 * shift, each difference is as likely negative as positive: a few slow searches on a loaded
 * machine widen the interval, rather than move the estimate by themselves.
 */
function shiftOf(d: number[], alpha: number): { estimate: number; lo: number; hi: number } {
  const n = d.length;
  const walsh: number[] = [];
  for (let i = 0; i < n; i++) for (let j = i; j < n; j++) walsh.push((d[i]! + d[j]!) / 2);
  walsh.sort((x, y) => x - y);
  // With no shift, the sum of the ranks of the positive differences: how many of the 2^n sign patterns give each sum.
  const most = (n * (n + 1)) / 2;
  const ways = Array<number>(most + 1).fill(0);
  ways[0] = 1;
  for (let r = 1; r <= n; r++) for (let x = most; x >= r; x--) ways[x]! += ways[x - r]!;
  // The largest t with P(sum <= t) <= alpha / 2; the interval is from the (t+1)th smallest average to the (t+1)th largest.
  let t = -1;
  for (let x = 0, below = 0; x <= most; x++) {
    below += ways[x]!;
    if (below / 2 ** n > alpha / 2) break;
    t = x;
  }
  return { estimate: median(walsh), lo: t < 0 ? -Infinity : walsh[t]!, hi: t < 0 ? Infinity : walsh[walsh.length - 1 - t]! };
}

/**
 * How far apart the least of two paired series are (b - a), and the share of the 2^n ways of
 * swapping the two within pairs that puts them at least as far apart. With no word effect a swap
 * is as likely as not (which went first alternates), so that share is the chance of a gap so large.
 */
function leastApart(a: number[], b: number[]): { gap: number; p: number } {
  const n = a.length;
  const gap = Math.min(...b) - Math.min(...a);
  let as = 0;
  for (let mask = 0; mask < 2 ** n; mask++) {
    let ma = Infinity;
    let mb = Infinity;
    for (let i = 0; i < n; i++) {
      const swap = (mask >> i) & 1;
      ma = Math.min(ma, swap ? b[i]! : a[i]!);
      mb = Math.min(mb, swap ? a[i]! : b[i]!);
    }
    if (Math.abs(mb - ma) >= Math.abs(gap) - 1e-9) as++;
  }
  return { gap, p: as / 2 ** n };
}

describe("review-dec search: the 'query' hold (needs a local test mint)", { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('an answer leaves at one time whatever the words, also when the mint takes longer than the hold', async () => {
    // node.ts started the 250 ms from the request's arrival, before it redeemed the token at the
    // mint. A mint 300 ms away used the whole hold up, and the fill time (rare word: a few ms; five
    // very common words at 10,000 videos: tens of ms) showed to the relay again.
    //
    // What the relay sees of a search is when the answer leaves: the time before payment (reading
    // the request: the same whatever the words), the mint's swap, and the node's time after it.
    // So, for rare and common searches interleaved in pairs (which goes first alternating), with the
    // mint near and 300 ms away:
    // 1. the node's time from taking the payment to the answer's end (the shared clock) does not
    //    depend on the words: no gap of 5 ms or more is shown between the least of each kind's
    //    (what the node takes when nothing else delays it; leastApart above, at p < 0.005), and no
    //    shift of more than 5 ms (the 99% confidence interval of the paired differences' shift,
    //    shiftOf above, reaches within 5 ms of none);
    // 2. the mint cannot tell the searches apart: each search's one swap by the node asks the same
    //    of it (the same fields, numbers of inputs and outputs, and amount);
    // 3. as a whole, as the relay times it: no shift is shown of more than 5 ms plus twice the
    //    typical paired difference of the mint's own swap times, in this run (the mint is shared
    //    and loaded: its swaps vary by tens of ms, whatever was searched).
    // On a loaded machine the node's own work after the swap (taking the payment in: about 10 ms
    // of CPU, the same whatever the words) waits for the CPU and varies by tens of ms. Timed from
    // the swap's end, it hid the fill (common words: 20 ms or more) at load 23 on 16 cores; so (1)
    // is timed from when the node has taken the payment (its `paid` hook), where the hold starts.
    // And a median of 15 differences moved with a few slow searches. Load only adds time: the least is where a word-dependent cost shows,
    // and what the differences show, not their median, is what is asked of the rest. Both are
    // weighed against this run's own noise: what swapping rare and common within pairs gives.
    const root = await mkdtemp(join(tmpdir(), 'ppk-revdec-hold-'));
    const delay = { ms: 0 };
    const mint = await slowMint(delay);
    const N = 10_000;
    const s = synthCatalogue(N);
    const videos: VideoInfo[] = [];
    for (let i = 0; i < N; i++) videos.push(s.video(i));
    const big = buildIndex(videos, s.names, { createdAt: 1_790_000_000 });
    const ev = indexEvent('videos', big.manifest, newSk());
    let paidAt: number | undefined;
    const node = await startSearchNode({
      paid: () => (paidAt = performance.now()),
      name: 'hold', dir: join(root, 'node'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: mint.url, prices: { lookup: 1, pack: 1 },
      storage: { pricePerGBMonth: 10, periodSec: 3600, maxBytes: 1 << 30, capacityBytes: 1 << 30 }, ohttp: false,
    });
    try {
      await new IndexFunder({ payer: {} as ChannelPayer, index: big, event: ev }).place(node.url);
      const offer = parseNodeOffer(await node.offer())!;
      const wallet = await ViewerWallet.open(mint.url);
      await wallet.topUp(200);
      let last: { t0: number; t1: number } | undefined;
      const timed: typeof fetch = async (input, init) => {
        const t0 = performance.now();
        const res = await fetch(input, init);
        const body = await res.arrayBuffer();
        if (String(input).endsWith('/lookup')) last = { t0, t1: performance.now() };
        return new Response(body, { status: res.status, headers: res.headers });
      };
      const c = new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: [offer], wallet, mode: 'query', fetch: timed });
      const w = s.words;
      const rare = w[5000]!;
      const common = `${w[0]} ${w[1]} ${w[2]} ${w[3]} ${w[4]}`; // the slowest warm fill measured at 10k (about 17 ms; a rare word: 0.1 ms)
      /** One search: its answer's time as the relay sees it, the node's swap (the one within the lookup), and the node's time after it took the payment. */
      const one = async (q: string) => {
        last = undefined;
        paidAt = undefined;
        await c.search(q);
        const { t0, t1 } = last!;
        assert.ok(paidAt !== undefined && paidAt > t0 && paidAt < t1, `"${q}": the node took the payment while answering`);
        const mine = mint.swaps.filter((x) => x.start >= t0 && x.end <= t1);
        assert.equal(mine.length, 1, `"${q}": the node redeems once, at the mint, while answering`);
        const sw = mine[0]!;
        return { total: t1 - t0, swap: sw.end - sw.start, after: t1 - paidAt, asked: sw.body };
      };
      const PAIRS = 15;
      const phase = async () => {
        const pairs: { rare: Awaited<ReturnType<typeof one>>; common: Awaited<ReturnType<typeof one>> }[] = [];
        for (let i = 0; i < PAIRS; i++) {
          if (i % 2) {
            const cm = await one(common);
            pairs.push({ common: cm, rare: await one(rare) });
          } else {
            const r = await one(rare);
            pairs.push({ rare: r, common: await one(common) });
          }
        }
        const d = (f: (x: Awaited<ReturnType<typeof one>>) => number) => pairs.map((p) => f(p.common) - f(p.rare));
        const after = shiftOf(d((x) => x.after), 0.01);
        const least = leastApart(pairs.map((p) => p.rare.after), pairs.map((p) => p.common.after));
        const total = shiftOf(d((x) => x.total), 0.01);
        const jitter = median(d((x) => x.swap).map(Math.abs));
        // What the node asks the mint: its fields, how many inputs and outputs, and their amount.
        const shape = (x: Awaited<ReturnType<typeof one>>) => {
          const b = JSON.parse(x.asked) as { inputs: { amount: number }[]; outputs: unknown[] };
          return JSON.stringify([Object.keys(b).sort(), b.inputs.length, b.outputs.length, b.inputs.reduce((t, p) => t + p.amount, 0)]);
        };
        const shapes = new Set(pairs.flatMap((p) => [shape(p.rare), shape(p.common)]));
        const ms = (xs: number[]) => xs.map((x) => x.toFixed(0)).join(' ');
        const ci = (x: ReturnType<typeof shiftOf>) => `${x.estimate.toFixed(1)} ms (99%: ${x.lo.toFixed(1)} to ${x.hi.toFixed(1)})`;
        const show = `node after it took the payment, rare: ${ms(pairs.map((p) => p.rare.after))}; common: ${ms(pairs.map((p) => p.common.after))}; least ${least.gap.toFixed(1)} ms apart (p ${least.p.toFixed(4)}), shift ${ci(after)}. Answers as the relay times them: shift ${ci(total)}, the mint's swaps differing by ${jitter.toFixed(1)} ms (median, paired)`;
        return { after, least, total, jitter, shapes, show };
      };
      // Warm the node's shard cache.
      for (let i = 0; i < 2; i++) await one(rare), await one(common);
      const near = await phase();
      delay.ms = 300;
      const far = await phase();
      if (process.env.SHOW) console.log(`mint nearby: ${near.show}\nmint 300 ms away: ${far.show}\nswap shapes: ${[...near.shapes, ...far.shapes].join(', ')}`);
      for (const [label, x] of [['mint nearby', near], ['mint 300 ms away', far]] as const) {
        const shown = (c: ReturnType<typeof shiftOf>, by: number) => c.lo > by || c.hi < -by;
        assert.ok(!(Math.abs(x.least.gap) >= 5 && x.least.p < 0.005) && !shown(x.after, 5), `${label}: the node's time after it is paid is not the same for rare and common words: ${x.show}`);
        assert.equal(x.shapes.size, 1, `${label}: the node asks the mint the same for every search (${[...x.shapes].join(', ')})`);
        assert.ok(!shown(x.total, 5 + 2 * x.jitter), `${label}: ${x.show}`);
      }
    } finally {
      await node.close();
      await mint.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
