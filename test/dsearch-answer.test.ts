/**
 * Distributed search (docs/DISTRIBUTED_SEARCH.md): one answer size for
 * 'query', made of fixed-size, proven pieces.
 *
 * - A large term entry is split into pieces of at most the index's piece
 *   size, each a record of its own under the shard's Merkle root; its header
 *   says where each piece starts and the OR of its documents' field bits.
 *   Put together, the pieces are exactly the entry.
 * - Every answer is exactly the index's answer size. When that is too small
 *   to prove every result (several very common words), the client says how
 *   many it proved, and those are exactly the top ones on-device search
 *   finds; the rest are real matches.
 * - A node cannot make a result count as proven that is not: it can only
 *   leave things out, and leaving out what it had room for is caught.
 * - A word longer than MAX_TERM does not stop the index being built.
 * - One event adds at most MAX_DOC_TERMS terms, and the client's checks
 *   know which.
 * - What a node would refuse is not sent; what it refuses is the one size,
 *   and leaves no sooner than an answer would.
 * - 'over' (the words' headers alone do not fit): taken when certain; when
 *   the next header might have fitted, another node is asked.
 *
 * The first part needs nothing; the second the local test mint (npm run mint:start).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { LocalIndex } from '../src/tube/search-index.ts';
import {
  MAX_DOC_TERMS, MAX_TERM, buildIndex, compareKeys, decodeHeader, decodePiece, docBits, docTerms, fieldsOf, indexEvent, parseIndexEvent, pathOf, pieceFits, recordKey, shardEntries,
  shardOf, splitRecords, treeLevels,
  type BuildOptions, type BuiltIndex, type Entry,
} from '../src/tube/dsearch/index.ts';
import { headerLeast, type TermAnswer } from '../src/tube/dsearch/answer.ts';
import { startSearchNode, type Misbehaviour } from '../src/tube/dsearch/node.ts';
import { DSearchClient, parseNodeOffer, type NodeOffer } from '../src/tube/dsearch/client.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import { QUERIES, catalogue } from './lib/dsearch-fixture.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());
const cat = catalogue(400, 5);
const BUILD = { termShardBytes: 4096, docsPerShard: 16, packBytes: 64 * 1024, createdAt: 1_760_300_000 };

/** Every term's whole entry, from every term shard of an index's segments. */
function allEntries(index: BuiltIndex): Map<string, Entry> {
  const out = new Map<string, Entry>();
  for (const g of index.segments) for (const f of g.termShards) for (const [t, e] of shardEntries(splitRecords(f))) out.set(t, e);
  return out;
}

describe('distributed search: term entries in fixed-size pieces', () => {
  it('no record is larger than a piece, and the pieces put together are exactly the entry', () => {
    const whole = buildIndex(cat.videos, cat.names, { ...BUILD, pieceBytes: 1 << 20 } as BuildOptions);
    const split = buildIndex(cat.videos, cat.names, { ...BUILD, pieceBytes: 128 } as BuildOptions);
    let pieces = 0;
    for (const g of split.segments)
      for (const f of g.termShards)
        for (const r of splitRecords(f)) {
          assert.ok(r.length <= 128, `a record of ${r.length} bytes`);
          if (recordKey(r).part > 0) pieces++;
        }
    assert.ok(pieces > 100, `common words are split (${pieces} pieces)`);
    assert.deepEqual(allEntries(split), allEntries(whole));
  });

  it("a piece that does not say what its header says of it does not fit", () => {
    const split = buildIndex(cat.videos, cat.names, { ...BUILD, pieceBytes: 128 } as BuildOptions);
    const recs = split.segments.flatMap((g) => g.termShards.flatMap((f) => splitRecords(f)));
    // A word split into pieces whose first piece lacks some field bit.
    const at = recs.findIndex((r) => recordKey(r).part === 0 && (decodeHeader(r).pieces?.length ?? 0) >= 2 && decodeHeader(r).pieces![0]!.or !== 0xff);
    const h = decodeHeader(recs[at]!);
    const p1 = decodePiece(recs[at + 1]!);
    const p2 = decodePiece(recs[at + 2]!);
    assert.ok(pieceFits(h, p1) && pieceFits(h, p2));
    assert.ok(!pieceFits(h, { ...p2, part: 1 }), 'another piece in its place');
    const missing = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => 1 << i).find((b) => !(h.pieces![0]!.or & b))!;
    assert.ok(!pieceFits(h, { ...p1, bits: p1.bits.map((b, i) => (i ? b : b | missing)) }), 'bits its header does not count');
    assert.ok(!pieceFits(h, { ...p1, docs: p1.docs.slice(1), bits: p1.bits.slice(1) }), 'a document left out');
  });

  it(`a creator's very long word does not stop the index being built: it is indexed by its prefixes up to ${MAX_TERM} letters`, () => {
    // One word of 5,000 letters in a title. Before, its own key (and its longest prefixes') was larger
    // than a piece, and the build stopped: one creator could stop every publisher's index.
    const long = 'x'.repeat(5000);
    const videos = cat.videos.map((v, i) => (i === 3 ? { ...v, title: `${v.title} ${long}` } : v));
    let index: BuiltIndex | undefined;
    let threw: string | undefined;
    try {
      index = buildIndex(videos, cat.names, BUILD as BuildOptions);
    } catch (e) {
      threw = (e as Error).message;
    }
    assert.equal(threw, undefined, 'the index builds');
    const terms = new Set(index!.segments.flatMap((g) => g.termShards.flatMap((f) => splitRecords(f).map((r) => recordKey(r).term))));
    assert.ok(terms.has(long.slice(0, MAX_TERM)) && !terms.has(long.slice(0, MAX_TERM + 1)) && !terms.has(long), `prefixes up to ${MAX_TERM} letters, no longer`);
    for (const g of index!.manifest.segments) for (const r of [...g.termShards, ...g.docShards]) assert.ok(r[6] > 0 && (g.termShards.includes(r) ? r[6] <= index!.manifest.piece : true));
  });

  it(`one event adds at most ${MAX_DOC_TERMS} terms (its words, then its shortest prefixes), and what its entries say is what the client checks`, () => {
    // A description of 600 distinct 100-letter words (60.6 KB): before, about 59,000 terms of its
    // own, and the index of 400 videos grew from 476 KB to about 4 MB.
    let x = 7;
    const letter = () => ((x = (x * 1103515245 + 12345) >>> 0), String.fromCharCode(97 + ((x >>> 16) % 26)));
    const spam = Array.from({ length: 600 }, () => Array.from({ length: 100 }, letter).join(''));
    const base = buildIndex(cat.videos, cat.names, BUILD as BuildOptions);
    const videos = cat.videos.map((v, i) => (i === 7 ? { ...v, summary: spam.join(' ') } : v));
    const index = buildIndex(videos, cat.names, BUILD as BuildOptions);
    const size = (b: BuiltIndex) => b.packs.reduce((n, p) => n + p.length, 0);
    const terms = (b: BuiltIndex) => b.manifest.segments.reduce((n, g) => n + g.terms, 0);
    const grew = size(index) - size(base);
    assert.ok(grew < 2 * spam.join(' ').length, `the index grew by ${grew} bytes (${size(base)} to ${size(index)}), for an event of ${spam.join(' ').length}`);
    assert.ok(terms(index) <= terms(base) + MAX_DOC_TERMS, `terms ${terms(base)} to ${terms(index)}`);
    // Its entries say exactly what docBits says (what the client checks a document's event against).
    const v = videos[7]!;
    const fields = fieldsOf(v, cat.names.get(v.event.pubkey) ?? '');
    const kept = docTerms(fields, index.manifest.minPrefix);
    assert.equal(kept.size, MAX_DOC_TERMS);
    for (const w of spam) assert.ok(kept.has(w) && kept.has(w.slice(0, 5)) && !kept.has(w.slice(0, 50)), 'every whole word kept, and short prefixes before long ones');
    const slot = index.segments[0]!.ids!.indexOf(v.event.id);
    const entries = allEntries(index);
    const wrong: string[] = [];
    const every = new Set(fields.flat().flatMap((w) => [w, ...Array.from({ length: Math.min(w.length, MAX_TERM + 1) - 2 }, (_, k) => w.slice(0, k + 2))]));
    for (const t of every) {
      const e = entries.get(t);
      const i = e ? e.docs.indexOf(slot) : -1;
      const said = i < 0 ? 0 : e!.bits[i]!;
      if (said !== docBits(fields, t, index.manifest.minPrefix)) wrong.push(`${t.slice(0, 12)}: entry ${said}, docBits ${docBits(fields, t, index.manifest.minPrefix)}`);
    }
    assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} of ${every.size} terms`);
  });
});

describe("distributed search: one answer size for 'query' (needs a local test mint)", { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  const ANSWER = 48 * 1024;
  let index: BuiltIndex;
  let event: ReturnType<typeof indexEvent>;
  let wallet: ViewerWallet;
  const nodes: Awaited<ReturnType<typeof startSearchNode>>[] = [];
  const local = new LocalIndex(100_000);

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-dsearch-ans-'));
    // Answers far smaller than the default, so common words do not fit, as at scale.
    index = buildIndex(cat.videos, cat.names, { ...BUILD, pieceBytes: 256, answerBytes: ANSWER } as BuildOptions);
    event = indexEvent('videos', index.manifest, newSk());
    wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(300);
    for (const [pk, name] of cat.names) local.setName(pk, name);
    local.add(cat.videos);
  });
  after(async () => {
    for (const n of nodes) await n.close();
    await rm(root, { recursive: true, force: true });
  });

  async function node(name: string, misbehave?: Misbehaviour): Promise<NodeOffer> {
    const n = await startSearchNode({ name, dir: join(root, name), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600 }, ohttp: false, misbehave, answerMs: 0 });
    nodes.push(n);
    await new IndexFunder({ payer: await ChannelPayer.load(wallet), index, event }).place(n.url);
    return parseNodeOffer(await n.offer())!;
  }
  const client = (offers: NodeOffer[]) => new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: offers, wallet, mode: 'query' });
  const key = (h: { v: { address: string }; score: number }) => `${h.v.address} ${h.score.toFixed(6)}`;

  it('every answer is the one size; what is proven is exactly the top of what on-device search finds; the rest are real matches', async () => {
    const c = client([await node('honest')]);
    await c.load();
    let partial = 0;
    let complete = 0;
    for (const q of [...QUERIES, 'art', 'live', 'calm river', 'game art', 'fr f']) {
      const before = c.stats.bytesDown;
      const r = await c.search(q, 20);
      if (process.env.SHOW) console.log(JSON.stringify(q), 'hits', r.hits.length, 'proven', r.proven, 'complete', r.complete, 'matches', local.search(q, 100_000).length);
      assert.equal(c.stats.bytesDown - before, ANSWER, `"${q}": one answer of the index's size`);
      const all = local.search(q, 100_000).map(key);
      const got = r.hits.map(key);
      assert.deepEqual(got.slice(0, r.proven), all.slice(0, r.proven), `"${q}": the ${r.proven} proven are the top ones`);
      for (const h of got) assert.ok(all.includes(h), `"${q}": ${h} is a real match, with its real score`);
      if (r.complete) {
        assert.deepEqual(got, all.slice(0, 20), `"${q}": complete`);
        complete++;
      } else partial++;
    }
    assert.ok(complete >= 10, `most searches are complete (${complete})`);
    assert.ok(partial >= 1, `and very common words do not fit (${partial} partial)`);
  });

  it("a search a node would refuse is not sent; sent anyway (no client does), it is refused at once and small", async () => {
    const offer = await node('refuses');
    const c = client([offer]);
    await c.load();
    const paid = c.stats.paid;
    const many = Array.from({ length: 33 }, (_, i) => `w${i}`).join(' ');
    for (const q of [many, `art ${'y'.repeat(MAX_TERM + 1)}`]) {
      const requests = c.stats.requests;
      await assert.rejects(c.search(q), /is not sent/);
      assert.equal(c.stats.requests, requests, `${q.slice(0, 30)}…: nothing sent`);
    }
    assert.equal(c.stats.paid, paid, 'nothing paid');
    // Sent anyway (by another program): refused at once, small. No client sends it, so its padding
    // would protect no one, and would give 256 KiB for a few bytes (review-dec3 7; before, 8241209
    // padded and held it).
    const slow = await startSearchNode({ name: 'refuses-slowly', dir: join(root, 'refuses-slowly'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600 }, ohttp: false, answerMs: 2000 });
    nodes.push(slow);
    await new IndexFunder({ payer: await ChannelPayer.load(wallet), index, event }).place(slow.url);
    for (const terms of [Array.from({ length: 33 }, (_, i) => `w${i}`), ['y'.repeat(MAX_TERM + 1)]]) {
      const t0 = performance.now();
      const res = await fetch(`${slow.url}/dsearch/${index.manifestSha}/lookup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ terms }) });
      const body = new Uint8Array(await res.arrayBuffer());
      const ms = performance.now() - t0;
      assert.equal(res.status, 400);
      assert.ok(body.length < 1024 && ms < 2000, `a refusal of ${body.length} bytes after ${ms.toFixed(0)} ms (an answer: ${ANSWER} bytes, no sooner than 2000 ms)`);
    }
  });

  for (const lie of [
    { label: "a node that sends another word's record as a piece", m: (): Misbehaviour => ({ kind: 'foreign-piece' }) },
    { label: 'a node that leaves out what it has room for', m: (): Misbehaviour => ({ kind: 'withhold' }) },
  ]) {
    it(`${lie.label} is caught, and the answer comes from an honest node`, async () => {
      const liar = await node(`liar-${lie.m().kind}`, lie.m());
      const honest = await node(`honest-for-${lie.m().kind}`);
      const want = await client([honest]).search('art');
      const c = client([liar, honest]);
      const r = await c.search('art');
      assert.deepEqual(r.hits.map(key), want.hits.map(key));
      assert.equal(r.proven, want.proven);
      assert.equal(r.caught.length, 1, JSON.stringify(r.caught));
      assert.equal(r.caught[0]!.node, liar.url);
    });
  }
});

/** Word t's header in segment k, or its absence, as a node proves it (src/tube/dsearch/node.ts). */
function headerAnswer(index: BuiltIndex, t: string, k: number): TermAnswer {
  const shard = shardOf(t, index.manifest.segments[k]!.termShards.length);
  const recs = splitRecords(index.segments[k]!.termShards[shard]!);
  const levels = treeLevels(recs);
  const proof = (i: number) => ({ index: i, rec: Buffer.from(recs[i]!).toString('base64'), path: pathOf(levels, i) });
  let lo = 0;
  while (lo < recs.length && compareKeys(recordKey(recs[lo]!), { term: t, part: 0 }) < 0) lo++;
  if (lo < recs.length && recordKey(recs[lo]!).term === t) return { term: t, seg: k, shard, found: proof(lo) };
  return { term: t, seg: k, shard, before: lo > 0 ? proof(lo - 1) : undefined, after: lo < recs.length ? proof(lo) : undefined };
}

describe("distributed search: 'over', the words' headers alone do not fit (needs a local test mint)", { skip: !up && `no mint at ${MINT}` }, () => {
  // An answer of the first header and 'over'. The client knows the largest the next header can be
  // (headerBound) and the least (headerLeast), not its size. Below the least, 'over' is certain; above
  // the largest, it is a lie; between, another node is asked, and its answer settles it.
  let root: string;
  let wallet: ViewerWallet;
  const nodes: Awaited<ReturnType<typeof startSearchNode>>[] = [];
  const bytesOf = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
  const q = 'art pixel tutorial';
  const words = ['art', 'pixel', 'tutorial'];
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-dsearch-over-'));
    wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(300);
  });
  after(async () => {
    for (const n of nodes) await n.close();
    await rm(root, { recursive: true, force: true });
  });
  /** The index at answer size `answer`, served by `count` honest nodes. */
  async function served(answer: number, count: number) {
    const index = buildIndex(cat.videos, cat.names, { ...BUILD, answerBytes: answer } as BuildOptions);
    const event = indexEvent('videos', index.manifest, newSk());
    const offers: NodeOffer[] = [];
    for (let i = 0; i < count; i++) {
      const name = `over-${answer}-${i}`;
      const n = await startSearchNode({ name, dir: join(root, name), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600 }, ohttp: false, answerMs: 0 });
      nodes.push(n);
      await new IndexFunder({ payer: await ChannelPayer.load(wallet), index, event }).place(n.url);
      offers.push(parseNodeOffer(await n.offer())!);
    }
    return { index, offers, client: (o = offers) => new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: o, wallet, mode: 'query' }) };
  }
  /** The answer sizes at which an honest answer is the first header and 'over': certain, and not. */
  function sizes() {
    const index = buildIndex(cat.videos, cat.names, BUILD as BuildOptions);
    const [first, next] = [headerAnswer(index, words[0]!, 0), headerAnswer(index, words[1]!, 0)];
    const one = bytesOf({ terms: [first], pieces: [], docs: [], over: true });
    // The next header fits from one + 1 + its size; it cannot from one + 1 + its least.
    return { sure: one + headerLeast(index.manifest, words[1]!, 0), unsure: one + bytesOf(next) };
  }
  const tries = async (c: DSearchClient) => {
    const before = c.stats.requests;
    const r = await c.search(q).then((x) => `${x.hits.length} hits`, (e: Error) => e.message);
    return { r, lookups: c.stats.requests - before, flagged: [...c.flagged.keys()] };
  };

  it('certain: taken from one node, as before', async () => {
    const s = await served(sizes().sure, 2);
    assert.deepEqual(await tries(s.client()), { r: 'a search of 3 words needs more than one answer can hold', lookups: 1, flagged: [] });
  });

  it('not certain: a second node is asked, and says the same (one lookup more, for the relay to see)', async () => {
    const s = await served(sizes().unsure, 2);
    assert.deepEqual(await tries(s.client()), { r: 'a search of 3 words needs more than one answer can hold', lookups: 2, flagged: [] });
    // With no other node to ask, the one node is taken at its word, and the search says so.
    assert.deepEqual(await tries(s.client(s.offers.slice(0, 1))), { r: 'a search of 3 words needs more than one answer can hold (one node said so; no other answered)', lookups: 1, flagged: [] });
  });
});
