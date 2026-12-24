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
  const w = { paid: 0, pay: async (n: number) => ((w.paid += n), { token: `cashuBfake${'A'.repeat(300)}`, refund: async () => true }) };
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

/** A mint reached through a proxy that adds `delay.ms` to every swap (as a remote mint's round trip would). */
async function slowMint(delay: { ms: number }) {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.method === 'POST' && req.url === '/v1/swap' && delay.ms) await new Promise((r) => setTimeout(r, delay.ms));
    const up = await fetch(`${MINT}${req.url}`, { method: req.method, headers: { 'Content-Type': req.headers['content-type'] ?? 'application/json' }, body: req.method === 'GET' ? undefined : Buffer.concat(chunks) });
    res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') ?? 'application/json' });
    res.end(Buffer.from(await up.arrayBuffer()));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("review-dec search: the 'query' hold (needs a local test mint)", { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('an answer leaves at one time whatever the words, also when the mint takes longer than the hold', async () => {
    // node.ts starts the 250 ms from the request's arrival, before it redeems the token at the mint.
    // A mint 300 ms away uses the whole hold up, and the fill time (rare word: a few ms; three very
    // common words at 10,000 videos: tens of ms) shows to the relay again.
    const root = await mkdtemp(join(tmpdir(), 'ppk-revdec-hold-'));
    const delay = { ms: 0 };
    const mint = await slowMint(delay);
    const N = 10_000;
    const s = synthCatalogue(N);
    const videos: VideoInfo[] = [];
    for (let i = 0; i < N; i++) videos.push(s.video(i));
    const big = buildIndex(videos, s.names, { createdAt: 1_790_000_000 });
    const ev = indexEvent('videos', big.manifest, newSk());
    const node = await startSearchNode({
      name: 'hold', dir: join(root, 'node'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: mint.url, prices: { lookup: 1, pack: 1 },
      storage: { pricePerGBMonth: 10, periodSec: 3600, maxBytes: 1 << 30, capacityBytes: 1 << 30 }, ohttp: false,
    });
    try {
      await new IndexFunder({ payer: {} as ChannelPayer, index: big, event: ev }).place(node.url);
      const offer = parseNodeOffer(await node.offer())!;
      const wallet = await ViewerWallet.open(mint.url);
      await wallet.topUp(200);
      const took: number[] = [];
      const timed: typeof fetch = async (input, init) => {
        const t0 = performance.now();
        const res = await fetch(input, init);
        const body = await res.arrayBuffer();
        if (String(input).endsWith('/lookup')) took.push(performance.now() - t0);
        return new Response(body, { status: res.status, headers: res.headers });
      };
      const c = new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: [offer], wallet, mode: 'query', fetch: timed });
      const w = s.words;
      const rare = w[5000]!;
      const common = `${w[0]} ${w[1]} ${w[2]} ${w[3]} ${w[4]}`; // the slowest warm fill measured at 10k (about 17 ms; a rare word: 0.1 ms)
      const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;
      const time = async (q: string) => {
        const ts: number[] = [];
        for (let i = 0; i < 5; i++) {
          took.length = 0;
          await c.search(q);
          ts.push(took[0]!);
        }
        return median(ts);
      };
      await time(rare);
      await time(common); // warm the node's shard cache
      const near = { rare: await time(rare), common: await time(common) };
      delay.ms = 300;
      const far = { rare: await time(rare), common: await time(common) };
      const f = (x: { rare: number; common: number }) => `rare ${x.rare.toFixed(0)} ms, common ${x.common.toFixed(0)} ms`;
      assert.ok(Math.abs(near.common - near.rare) < 8, `control, mint nearby: ${f(near)}`);
      assert.ok(Math.abs(far.common - far.rare) < 8, `mint 300 ms away: ${f(far)} (nearby: ${f(near)})`);
    } finally {
      await node.close();
      await mint.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
