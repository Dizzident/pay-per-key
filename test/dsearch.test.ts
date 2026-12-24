/**
 * Distributed search (docs/DISTRIBUTED_SEARCH.md): integrity and payment.
 *
 * - The index is rebuilt identically by anyone from the same public events.
 * - Searching it through nodes, in every mode, gives exactly what the
 *   on-device index gives (src/tube/search-index.ts) on the same events.
 * - Each way a node can lie (drop a creator, deny a word, invent a result,
 *   reorder, answer from an older index) is caught, the node flagged, and
 *   the honest answer obtained from another node.
 * - A publisher whose entries disagree with the signed events is caught.
 * - Nodes are paid per request; a token already spent is refused; a node's
 *   storage is paid for a period only if it proves it still holds its packs.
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
import { sign, videoEvent } from '../src/tube/nostr.ts';
import { IndexBuilder, buildIndex, docOrder, indexEvent, latestCommitment, parseIndexEvent, type BuiltIndex } from '../src/tube/dsearch/index.ts';
import { startSearchNode, type Misbehaviour } from '../src/tube/dsearch/node.ts';
import { DSearchClient, IntegrityError, parseNodeOffer, type Mode, type NodeOffer } from '../src/tube/dsearch/client.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import { QUERIES, catalogue } from './lib/dsearch-fixture.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());
const FREE = { lookup: 0, pack: 0 };
const BUILD = { termShardBytes: 1024, docsPerShard: 8, packBytes: 24 * 1024, createdAt: 1_760_100_000 };
type Node = Awaited<ReturnType<typeof startSearchNode>>;

describe('distributed search: integrity (needs a local test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  const cat = catalogue(60);
  const publisherSk = newSk();
  let index: BuiltIndex;
  let older: BuiltIndex;
  let event: ReturnType<typeof indexEvent>;
  const nodes: Node[] = [];
  let funderWallet: ViewerWallet;
  const offers = new Map<Node, NodeOffer>();

  async function node(name: string, misbehave?: Misbehaviour, prices = FREE) {
    const n = await startSearchNode({ name, dir: join(root, name), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices, storage: { pricePerGBMonth: 10, periodSec: 3600 }, misbehave, ohttp: false, answerMs: 0 });
    nodes.push(n);
    const funder = new IndexFunder({ payer: await ChannelPayer.load(funderWallet), index, event });
    if (misbehave?.kind === 'stale') {
      const old = new IndexFunder({ payer: await ChannelPayer.load(funderWallet), index: older, event: indexEvent('videos', older.manifest, publisherSk, 1_760_000_000) });
      await old.place(n.url);
    }
    await funder.place(n.url);
    offers.set(n, parseNodeOffer(await n.offer())!);
    return n;
  }
  const client = (mode: Mode, ns: Node[]) =>
    new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: ns.map((n) => offers.get(n)!), wallet: funderWallet, mode });

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-dsearch-'));
    funderWallet = await ViewerWallet.open(MINT);
    await funderWallet.topUp(500);
    index = buildIndex(cat.videos, cat.names, BUILD);
    older = buildIndex(cat.videos.slice(5), cat.names, { ...BUILD, createdAt: 1_760_000_000 });
    event = indexEvent('videos', index.manifest, publisherSk, 1_760_100_000);
    assert.ok(index.manifest.segments[0]!.termShards.length >= 8 && index.manifest.segments[0]!.docShards.length >= 4 && index.manifest.packs.length >= 2, 'several shards and packs (so proofs and placement are exercised)');
  });
  after(async () => {
    for (const n of nodes) await n.close();
    await rm(root, { recursive: true, force: true });
  });

  it('anyone rebuilds the same index from the same public events, in any order', () => {
    const shuffled = [...cat.videos].reverse();
    assert.equal(buildIndex(shuffled, cat.names, BUILD).manifestSha, index.manifestSha);
    // A publisher that leaves a creator out is visible: its sources digest differs from a rebuild.
    const censored = buildIndex(cat.videos.filter((v) => v.pubkey !== cat.creators[2]!.pubkey), cat.names, BUILD);
    assert.notEqual(censored.manifest.sources, index.manifest.sources);
    // The newest commitment from a trusted publisher is the one searched; others are ignored.
    const stranger = indexEvent('videos', censored.manifest, newSk(), 1_760_200_000);
    const old = indexEvent('videos', older.manifest, publisherSk, 1_760_000_000);
    assert.equal(latestCommitment([old, stranger, event], [event.pubkey], 'videos')?.manifestSha, index.manifestSha);
  });

  it('every mode finds exactly what the on-device index finds', async () => {
    const honest = [await node('honest-1'), await node('honest-2')];
    const local = new LocalIndex(10_000);
    for (const [pk, name] of cat.names) local.setName(pk, name);
    local.add(cat.videos);
    for (const mode of ['query', 'full'] as Mode[]) {
      const c = client(mode, honest);
      for (const q of QUERIES) {
        const want = local.search(q, 20).map((h) => `${h.v.address} ${h.score.toFixed(6)}`);
        const r = await c.search(q, 20);
        assert.deepEqual(r.hits.map((h) => `${h.v.address} ${h.score.toFixed(6)}`), want, `${mode}: "${q}"`);
        assert.ok(r.complete && r.proven === r.hits.length, `${mode}: "${q}": every result proven`);
        assert.deepEqual(r.caught, []);
      }
    }
  });

  for (const lie of [
    { label: 'a node that drops a creator from its answers', m: (): Misbehaviour => ({ kind: 'drop-creator', pubkey: cat.creators[0]!.pubkey }), q: 'drifting across' },
    { label: 'a node that says a word is in no video', m: (): Misbehaviour => ({ kind: 'deny-term', term: 'fractal' }), q: 'fractal' },
    { label: 'a node that adds a video of its own', m: (): Misbehaviour => ({ kind: 'invent-doc', event: sign(videoEvent({ ...cat.videos[0]!, contentId: 'spam', title: 'Buy my fractal course', hashtags: ['math'], manifestUrls: [], thumbnailUrls: [], dim: '1x1', keyServer: '', mint: '' }), newSk()) }), q: 'fractal' },
    { label: 'a node that answers from an older index', m: (): Misbehaviour => ({ kind: 'stale', manifestSha: older.manifestSha }), q: 'fractal' },
    { label: 'a node that leaves out what proves the results, though it has room', m: (): Misbehaviour => ({ kind: 'withhold' }), q: 'fractal' },
  ]) {
    it(`${lie.label} is caught, and the answer comes from an honest node`, async () => {
      const liar = await node(`liar-${lie.m().kind}`, lie.m());
      const honest = await node(`honest-for-${lie.m().kind}`);
      const want = (await client('query', [honest]).search(lie.q)).hits.map((h) => h.v.address);
      assert.ok(want.length > 0);
      const c = client('query', [liar, honest]);
      const r = await c.search(lie.q);
      assert.deepEqual(r.hits.map((h) => h.v.address), want, 'the honest results');
      assert.equal(r.caught.length, 1, `the liar was caught (${JSON.stringify(r.caught)})`);
      assert.equal(r.caught[0]!.node, liar.url);
      assert.ok(c.flagged.has(liar.url), 'and is not asked again');
    });
  }

  it('a node that reorders its answer is caught: there is one right answer, in one order (the client ranks anyway)', async () => {
    const shuffler = await node('reorder', { kind: 'reorder' });
    const honest = await node('honest-for-reorder');
    const b = await client('query', [honest]).search('fractal');
    assert.ok(b.hits.length >= 2, 'an answer with several documents');
    const a = await client('query', [shuffler, honest]).search('fractal');
    assert.deepEqual(a.hits.map((h) => h.v.address), b.hits.map((h) => h.v.address));
    assert.deepEqual(a.caught.map((x) => x.node), [shuffler.url], JSON.stringify(a.caught));
  });

  it("a publisher whose index disagrees with the signed events is refused", async () => {
    // The publisher indexes video 0 under a title its creator never signed.
    const b = new IndexBuilder(BUILD);
    for (const v of docOrder(cat.videos)) b.add(v === cat.videos[0] ? { ...v, title: `${v.title} zebra` } : v, cat.names.get(v.pubkey) ?? '');
    const bad = b.finish();
    const ev = indexEvent('videos', bad.manifest, publisherSk);
    const n = await startSearchNode({ name: 'bad-pub', dir: join(root, 'bad-pub'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: FREE, storage: { pricePerGBMonth: 10, periodSec: 3600 }, ohttp: false });
    nodes.push(n);
    await new IndexFunder({ payer: await ChannelPayer.load(funderWallet), index: bad, event: ev }).place(n.url);
    const c = new DSearchClient({ commitment: parseIndexEvent(ev)!, nodes: [parseNodeOffer(await n.offer())!], wallet: funderWallet, mode: 'query' });
    await assert.rejects(c.search('zebra'), (e: unknown) => e instanceof IntegrityError && e.who === 'publisher');
  });
});

describe('distributed search: payment (needs a local test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  const cat = catalogue(40, 11);
  let index: BuiltIndex;
  let event: ReturnType<typeof indexEvent>;
  const nodes: Node[] = [];
  let funderWallet: ViewerWallet;
  let payer: ChannelPayer;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-dsearch-pay-'));
    funderWallet = await ViewerWallet.open(MINT);
    await funderWallet.topUp(300);
    payer = await ChannelPayer.load(funderWallet);
    index = buildIndex(cat.videos, cat.names, BUILD);
    event = indexEvent('videos', index.manifest, newSk());
    for (let i = 0; i < 3; i++)
      nodes.push(await startSearchNode({ name: `paid-${i}`, dir: join(root, `n${i}`), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 2, pack: 3 }, storage: { pricePerGBMonth: 10, periodSec: 1, graceSec: 3600 }, ohttp: false }));
  });
  after(async () => {
    for (const n of nodes) await n.close();
    await rm(root, { recursive: true, force: true });
  });

  it('the funder pays a node for storage only for periods it proves it still holds its packs', async () => {
    const funder = new IndexFunder({ payer, index, event });
    for (const n of nodes) await funder.place(n.url);
    const packs = index.manifest.packs.length;
    assert.deepEqual(await funder.check(), [], 'all hold their packs');
    for (const n of nodes) assert.equal(n.storage.stats.periodsPaid, packs, `${n.url} paid one period per pack`);
    // One node silently throws away half of a pack.
    const cheat = nodes[1]!;
    await cheat.storage.corrupt(index.manifest.packs[0]![0], 0.5);
    const failed = await funder.check();
    assert.deepEqual(failed.map((p) => [p.node, p.pack]), [[cheat.url, 0]], 'caught by the chunk check');
    assert.equal(cheat.storage.stats.periodsPaid, packs + (packs - 1), 'not paid for the damaged pack this period (its other packs are)');
    for (const n of [nodes[0]!, nodes[2]!]) assert.equal(n.storage.stats.periodsPaid, 2 * packs, 'the honest nodes are paid again');
  });

  it('a search pays the node per request, with a fresh token each time', async () => {
    const n = nodes[0]!;
    const unpaid = await fetch(`${n.url}/dsearch/${index.manifestSha}/lookup`, { method: 'POST', body: JSON.stringify({ terms: ['fractal'] }) });
    assert.equal(unpaid.status, 402);
    assert.match(unpaid.headers.get('x-cashu') ?? '', /^creqA/, 'a NUT-18 payment request');
    const viewer = await ViewerWallet.open(MINT);
    await viewer.topUp(20);
    const before = n.stats.earned;
    const c = new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: [parseNodeOffer(await n.offer())!], wallet: viewer, mode: 'query' });
    const r = await c.search('fractal');
    assert.ok(r.hits.length > 0);
    assert.equal(n.stats.earned - before, c.stats.paid, 'the node took exactly what the client paid');
    assert.ok(c.stats.paid >= 2);
  });

  it('a token already spent is refused', async () => {
    const n = nodes[2]!;
    const viewer = await ViewerWallet.open(MINT);
    await viewer.topUp(10);
    const { token } = await viewer.pay(2);
    const ask = () => fetch(`${n.url}/dsearch/${index.manifestSha}/lookup`, { method: 'POST', headers: { 'X-Cashu': token }, body: JSON.stringify({ terms: ['fractal'] }) });
    assert.equal((await ask()).status, 200, 'paid once');
    const again = await ask();
    assert.equal(again.status, 400, 'the same token again is refused');
    // And so is a token the payer spent elsewhere first.
    const { token: t2 } = await viewer.pay(2);
    await (await ViewerWallet.open(MINT)).receive(t2);
    assert.equal((await fetch(`${n.url}/dsearch/${index.manifestSha}/lookup`, { method: 'POST', headers: { 'X-Cashu': t2 }, body: JSON.stringify({ terms: ['x'] }) })).status, 400);
  });
});
