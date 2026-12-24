/**
 * Linkability (test/linkability-model.ts) with search nodes as observers
 * (docs/DISTRIBUTED_SEARCH.md). A device tops up, searches by asking a node
 * ('query' mode, S1), watches a video buying keys with tokens (A), searches
 * by downloading shards ('bucket' mode, S2) and by a full copy (S3), and
 * spends what is left. A crowd of ordinary devices does the same. Can the
 * search node, the mint, the key server, or any of them together, link two
 * of these activities of one device by what they receive?
 *
 * What the node reads in each request (the words in 'query' mode, the shard
 * numbers in 'bucket' mode) is content, the same for everyone who searches
 * the same thing; the crowd searches the same, so content alone links
 * nothing here. That the node reads the words is the subject of
 * test/dsearch-privacy.test.ts. Timing (a search, then a viewing of one of
 * its results, seconds later) is not identifiers and not modelled: it is in
 * the docs.
 *
 * Requests go direct here (not through OHTTP): addresses are out of scope
 * in this model, as in test/linkability.test.ts.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder as startFiles } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession } from '../src/web/session.ts';
import { buildIndex, indexEvent, parseIndexEvent, type BuiltIndex } from '../src/tube/dsearch/index.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { DSearchClient, parseNodeOffer, type Mode, type NodeOffer } from '../src/tube/dsearch/client.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import { analyse, device, learnKeysets, observe, quietly, state, type Device, type View } from './linkability-model.ts';
import { catalogue } from './lib/dsearch-fixture.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = (await learnKeysets(MINT)).length > 0;
const newSk = () => bytesToHex(generateSecretKey());
const VIEWS: View[] = ['search', 'mint', 'search+mint', 'ks+search', 'ks+search+mint'];

describe('linkability with search nodes (needs a local test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let video: PackageResult;
  let node: Awaited<ReturnType<typeof startSearchNode>>;
  let index: BuiltIndex;
  let event: ReturnType<typeof indexEvent>;
  let offer: NodeOffer;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-dsearch-link-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:' });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, generateSeconds: 12, title: 'A' });
    const cat = catalogue(60, 5);
    index = buildIndex(cat.videos, cat.names, { termShardBytes: 1024, docsPerShard: 8, packBytes: 24 * 1024 });
    event = indexEvent('videos', index.manifest, newSk());
    node = await startSearchNode({ name: 'node', dir: join(root, 'node'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, docs: 1, shard: 1, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600 }, ohttp: false });
    await quietly(async () => {
      const w = await ViewerWallet.open(MINT);
      await w.topUp(50);
      await new IndexFunder({ payer: await ChannelPayer.load(w), index, event }).place(node.url);
    });
    offer = parseNodeOffer(await node.offer())!;
    observe(MINT, 'mint');
    observe(ks.url, 'ks');
    observe(node.url, 'search');
  });
  after(async () => {
    await node.close();
    await ks.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
  });

  /** A careless payer, for contrast: plain cashu-ts tokens, which keep the mint's DLEQ proofs (NUT-12). */
  const careless = (w: ViewerWallet) => ({ pay: async (n: number) => ({ token: await w.withdraw(n + 1 /* the mint's input fee, as ViewerWallet.pay includes it */), cost: n + 1, refund: async () => false }) });
  let payWith: (d: Device) => Pick<ViewerWallet, 'pay'> = (d) => d.wallet;
  const search = (d: Device, tag: string, mode: Mode, q: string) =>
    d.run(tag, async () => {
      const c = new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: [offer], wallet: payWith(d), mode });
      assert.ok((await c.search(q)).hits.length > 0);
      assert.ok(c.stats.paid > 0, 'paid the node');
    });
  const watch = (d: Device, tag: string) =>
    d.run(tag, async () => {
      const s = new KeySession(video.signed.manifest, `${files.url}/content/${video.contentId}/manifest.json`, d.wallet, { budget: 100, mode: 'online', onEvent: () => undefined });
      for (let i = 0; i < video.signed.manifest.segments.length; i++) await s.buyKey(i);
    });
  async function day(d: Device) {
    await search(d, 'S1', 'query', 'fractal');
    await watch(d, 'A');
    await search(d, 'S2', 'bucket', 'drifting across');
    await search(d, 'S3', 'full', 'piano');
  }

  async function scenario() {
    state.events = [];
    const devices: Device[] = [];
    for (const name of ['c1', 'c2']) {
      const c = await device(name, MINT, { topUp: 120 });
      devices.push(c);
      await day(c);
    }
    const me = await device('me', MINT, { topUp: 120 });
    devices.push(me);
    await day(me);
    await me.run('spend', async () => {
      const payee = await ViewerWallet.open(MINT);
      await payee.receive(await me.wallet.withdraw());
    });
    return analyse('search', devices, VIEWS);
  }

  it('no observer, nor the node with the mint and the key server, links searches to each other, to a viewing, or to the top-up', async () => {
    payWith = (d) => d.wallet;
    const { r, events } = await scenario();
    assert.ok(events.some((e) => e.to === 'search' && e.tag === 'S1'), 'the node was recorded (so the test is real)');
    assert.ok(events.some((e) => e.to === 'mint' && e.by === 'service'), "the node's redemptions at the mint were recorded");
    assert.deepEqual(r, Object.fromEntries(VIEWS.map((v) => [v, []])));
  });

  it('(the model sees such links: tokens that keep their DLEQ proofs let the node and the mint link one device\'s searches)', async () => {
    payWith = (d) => careless(d.wallet);
    const { r } = await scenario();
    assert.deepEqual(r.search, [], 'the node alone: still nothing');
    assert.ok(r['search+mint']!.length > 0, `the node and the mint together link: ${JSON.stringify(r)}`);
  });
});
