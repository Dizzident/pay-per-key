/**
 * Distributed search (docs/DISTRIBUTED_SEARCH.md): the `full` mode's index
 * grows by appending, and a client updates by fetching only what was added.
 *
 * - A new version of the index keeps every pack of the version before and
 *   adds packs; it does not rewrite them (the old layout numbered documents
 *   newest first, so one new video shifted every shard and every pack).
 * - A client that holds version N's packs fetches, for version N+1, only
 *   the packs added since, each checked against the signed manifest.
 * - After an update, searching gives exactly what the on-device index gives
 *   over the same events, including videos edited or removed since.
 * - Segments are merged now and then, and merging gives exactly the index a
 *   fresh build gives.
 *
 * Needs the local test mint (npm run mint:start).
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
import { parseVideo, sign, videoEvent, type VideoInfo } from '../src/tube/nostr.ts';
import { buildIndex, indexEvent, parseIndexEvent, type BuiltIndex, type BuildOptions } from '../src/tube/dsearch/index.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { DSearchClient, fullOffer, parseNodeOffer, REVEALS, type NodeOffer } from '../src/tube/dsearch/client.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import { QUERIES, catalogue } from './lib/dsearch-fixture.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());
const BUILD = { termShardBytes: 1024, docsPerShard: 8, packBytes: 24 * 1024, createdAt: 1_760_100_000 };
/** Options the old index did not know (ignored there): the version an update starts from. */
const withPrevious = (o: BuildOptions, previous: BuiltIndex, createdAt: number) => ({ ...o, previous, createdAt }) as BuildOptions;

/** What on-device search finds over these videos: the reference every mode must match. */
function onDevice(videos: VideoInfo[], names: Map<string, string>) {
  const local = new LocalIndex(100_000);
  for (const [pk, name] of names) local.setName(pk, name);
  local.add(videos);
  return (q: string) => local.search(q, 20).map((h) => `${h.v.address} ${h.score.toFixed(6)}`);
}

describe('distributed search: an index that grows by appending (needs a local test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  // 80 videos: the oldest 72 are version 1, the newest 8 (10%) arrive for version 2.
  const cat = catalogue(80, 21);
  const v1Videos = cat.videos.slice(0, 72);
  let v1: BuiltIndex;
  let v2: BuiltIndex;
  let node: Awaited<ReturnType<typeof startSearchNode>>;
  let wallet: ViewerWallet;
  const publisherSk = newSk();

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-dsearch-upd-'));
    v1 = buildIndex(v1Videos, cat.names, BUILD);
    v2 = buildIndex(cat.videos, cat.names, withPrevious(BUILD, v1, 1_760_200_000));
    assert.ok(v1.manifest.packs.length >= 3, 'several packs (so a rewrite would show)');
    wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(200);
    node = await startSearchNode({ name: 'node', dir: join(root, 'node'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600 }, ohttp: false, answerMs: 0 });
  });
  after(async () => {
    await node?.close();
    await rm(root, { recursive: true, force: true });
  });

  async function serve(index: BuiltIndex, createdAt: number): Promise<{ event: ReturnType<typeof indexEvent>; offer: NodeOffer }> {
    const event = indexEvent('videos', index.manifest, publisherSk, createdAt);
    await new IndexFunder({ payer: await ChannelPayer.load(wallet), index, event }).place(node.url);
    return { event, offer: parseNodeOffer(await node.offer())! };
  }

  it('a new version keeps every pack of the version before, and adds packs', () => {
    const before = v1.manifest.packs.map((p) => p[0]);
    const after = new Set(v2.manifest.packs.map((p) => p[0]));
    const kept = before.filter((sha) => after.has(sha)).length;
    assert.equal(kept, before.length, `version 2 kept ${kept} of version 1's ${before.length} packs`);
    assert.ok(after.size > before.length, 'and added packs for the new videos');
    const added = v2.manifest.packs.filter((p) => !before.includes(p[0])).reduce((t, p) => t + p[1], 0);
    const all = v2.manifest.packs.reduce((t, p) => t + p[1], 0);
    assert.ok(added * 4 < all, `the update is a fraction of the index (${added} of ${all} bytes)`);
  });

  it('a client holding version 1 fetches only the packs version 2 added, and finds what on-device search finds', async () => {
    const store = new Map<string, Uint8Array>();
    const s1 = await serve(v1, 1_760_100_000);
    const c1 = new DSearchClient({ commitment: parseIndexEvent(s1.event)!, nodes: [s1.offer], wallet, mode: 'full', packs: store } as ConstructorParameters<typeof DSearchClient>[0]);
    await c1.sync();
    assert.equal(c1.stats.requests, v1.manifest.packs.length, 'version 1: every pack');
    const s2 = await serve(v2, 1_760_200_000);
    const c2 = new DSearchClient({ commitment: parseIndexEvent(s2.event)!, nodes: [s2.offer], wallet, mode: 'full', packs: store } as ConstructorParameters<typeof DSearchClient>[0]);
    const { bytes } = await c2.sync();
    const had = new Set(v1.manifest.packs.map((p) => p[0]));
    const added = v2.manifest.packs.filter((p) => !had.has(p[0]));
    const total = v2.manifest.packs.reduce((t, p) => t + p[1], 0);
    assert.ok(c2.stats.requests < v2.manifest.packs.length && bytes * 4 < total, `version 2: fetched ${c2.stats.requests} of ${v2.manifest.packs.length} packs, ${bytes} of ${total} bytes (not the whole index again)`);
    assert.equal(c2.stats.requests, added.length, `only the ${added.length} new pack(s)`);
    assert.equal(bytes, added.reduce((t, p) => t + p[1], 0), 'and only their bytes');
    const want = onDevice(cat.videos, cat.names);
    for (const q of QUERIES) assert.deepEqual((await c2.search(q)).hits.map((h) => `${h.v.address} ${h.score.toFixed(6)}`), want(q), `"${q}"`);
  });

  it('after an update, an edited video is found by its new words only, and a removed one not at all', async () => {
    // Video 3 is edited (a newer event for the same address), video 4 is removed, two new videos arrive.
    const owner = cat.creators[3 % cat.creators.length]!;
    const v = cat.videos[3]!;
    const edited = parseVideo(sign({ ...videoEvent({ ...v, contentId: v.d, title: 'Edited: a zeppelin over the river', manifestUrls: v.manifestUrls, thumbnailUrls: [], dim: '640x360', keyServer: v.keyServer, mint: v.mint }), created_at: v.event.created_at + 5000 }, owner.sk))!;
    assert.equal(edited.address, v.address);
    const videos = [...cat.videos.slice(0, 72).filter((x) => x !== cat.videos[3] && x !== cat.videos[4]), edited, ...cat.videos.slice(72, 74)];
    const v3 = buildIndex(videos, cat.names, withPrevious(BUILD, v1, 1_760_300_000));
    const kept = v1.manifest.packs.filter((p) => v3.manifest.packs.some((q) => q[0] === p[0])).length;
    assert.equal(kept, v1.manifest.packs.length, 'still only adds packs');
    const s3 = await serve(v3, 1_760_300_000);
    const c = new DSearchClient({ commitment: parseIndexEvent(s3.event)!, nodes: [s3.offer], wallet, mode: 'full' });
    const want = onDevice(videos, cat.names);
    for (const q of [...QUERIES, 'zeppelin', 'edited river', cat.videos[4]!.title, v.title]) {
      assert.deepEqual((await c.search(q)).hits.map((h) => `${h.v.address} ${h.score.toFixed(6)}`), want(q), `"${q}"`);
    }
    assert.equal((await c.search('zeppelin')).hits[0]?.v.event.id, edited.event.id, 'the edit is found');
    // And through a node answering queries.
    const q = new DSearchClient({ commitment: parseIndexEvent(s3.event)!, nodes: [s3.offer], wallet, mode: 'query' });
    for (const s of ['zeppelin', 'fractal', cat.videos[4]!.title]) assert.deepEqual((await q.search(s)).hits.map((h) => `${h.v.address} ${h.score.toFixed(6)}`), want(s), `query: "${s}"`);
  });

  it('segments are merged now and then: the old ones stay as they are, and search still matches on-device', async () => {
    // Version 1, then nine versions of one new video each, merging three segments of a size class.
    let v = buildIndex(v1Videos, cat.names, { ...BUILD, mergeFactor: 3 });
    const base = v.manifest.packs.map((p) => p[0]);
    const counts: number[] = [];
    for (let i = 1; i <= 8; i++) {
      v = buildIndex(cat.videos.slice(0, 72 + i), cat.names, { ...withPrevious(BUILD, v, 1_760_100_000 + i), mergeFactor: 3 });
      counts.push(v.manifest.segments.length);
      assert.ok(base.every((sha) => v.manifest.packs.some((p) => p[0] === sha)), `version ${i + 1} still holds version 1's packs`);
    }
    // 1 doc, 2, then 3 merge into one; and so on: never more than two small ones beside each size class.
    assert.deepEqual(counts, [2, 3, 2, 3, 4, 3, 4, 5], `segments after each update: ${counts}`);
    assert.deepEqual(v.manifest.segments.map((g) => g.docs), [72, 3, 3, 1, 1]);
    const s = await serve(v, 1_760_200_100);
    const c = new DSearchClient({ commitment: parseIndexEvent(s.event)!, nodes: [s.offer], wallet, mode: 'full' });
    const q = new DSearchClient({ commitment: parseIndexEvent(s.event)!, nodes: [s.offer], wallet, mode: 'query' });
    const want = onDevice(cat.videos.slice(0, 80), cat.names);
    for (const x of QUERIES) {
      assert.deepEqual((await c.search(x)).hits.map((h) => `${h.v.address} ${h.score.toFixed(6)}`), want(x), `full: "${x}"`);
      assert.deepEqual((await q.search(x)).hits.map((h) => `${h.v.address} ${h.score.toFixed(6)}`), want(x), `query: "${x}"`);
    }
  });

  it('merging every segment gives exactly the shards a fresh build of the same videos gives', () => {
    // One video, then one more per version, merging two of a size class: after four, one segment.
    const vs = cat.videos.slice(0, 4);
    let v = buildIndex(vs.slice(0, 1), cat.names, { ...BUILD, mergeFactor: 2 });
    for (let i = 2; i <= 4; i++) v = buildIndex(vs.slice(0, i), cat.names, { ...withPrevious(BUILD, v, 1_760_100_000), mergeFactor: 2 });
    assert.equal(v.manifest.segments.length, 1);
    const fresh = buildIndex(vs, cat.names, BUILD);
    const shas = (x: BuiltIndex) => [...x.manifest.segments[0]!.termShards, ...x.manifest.segments[0]!.docShards].map((r) => r[0]);
    assert.deepEqual(shas(v), shas(fresh));
    assert.deepEqual(v.manifest.packs.map((p) => p[0]), fresh.manifest.packs.map((p) => p[0]));
    assert.equal(v.manifest.sources, fresh.manifest.sources);
  });

  it("'full' is offered by its size: the whole index, or only what an update adds", () => {
    const store = new Map(v1.manifest.packs.map((p, i) => [p[0], v1.packs[i]!]));
    const all = v2.manifest.packs.reduce((t, p) => t + p[1], 0);
    const added = v2.manifest.packs.filter((p) => !store.has(p[0])).reduce((t, p) => t + p[1], 0);
    const first = fullOffer(v2.manifest);
    assert.equal(first.bytes, all);
    assert.match(first.label, /^Download the search index \(\d+ KB\)$/);
    const update = fullOffer(v2.manifest, store);
    assert.equal(update.bytes, added);
    assert.match(update.label, /^Update the search index \(\d+ KB\)$/);
    assert.equal(update.reveals, REVEALS.full);
    assert.match(REVEALS.full, /Nothing about your searches/);
    assert.match(REVEALS.full, /which earlier version you held/);
  });

  it('a damaged pack in the store is fetched again', async () => {
    const s2 = await serve(v2, 1_760_200_000);
    const store = new Map(v2.manifest.packs.map((p, i) => [p[0], v2.packs[i]!.slice()]));
    store.get(v2.manifest.packs[1]![0])![10]! ^= 1;
    const c = new DSearchClient({ commitment: parseIndexEvent(s2.event)!, nodes: [s2.offer], wallet, mode: 'full', packs: store });
    const r = await c.sync();
    assert.equal(r.packs, 1, 'only the damaged one');
    assert.equal(c.stats.requests, 1);
    assert.ok((await c.search('fractal')).hits.length > 0);
  });
});
