/**
 * A site's own search index publisher (src/tube/dsearch/publisher.ts): it
 * gathers what its relays carry and its rules allow, appends what changed,
 * has search nodes serve it, and only then signs it as its newest.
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
import { KIND, RelayPool, pubkeyOf, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { KIND_INDEX, latestCommitment, liveDocs } from '../src/tube/dsearch/index.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { startIndexPublisher } from '../src/tube/dsearch/publisher.ts';
import { catalogue } from './lib/dsearch-fixture.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe("a site's search index publisher (needs a local test mint)", { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  let relay: Awaited<ReturnType<typeof startRelay>>;
  let node: Awaited<ReturnType<typeof startSearchNode>>;
  let payer: ChannelPayer;
  let pool: RelayPool;
  const sk = bytesToHex(generateSecretKey());
  const cat = catalogue(30, 5);
  const blocked = cat.videos[3]!.pubkey;
  const allowed = cat.videos.filter((v) => v.pubkey !== blocked);
  const put = async (evs: NostrEvent[]) => {
    for (const e of evs) await pool.publish(e);
  };
  const make = (extra: object = {}) =>
    startIndexPublisher({ dir: join(root, 'publisher'), nostrSk: sk, index: 'videos', relays: [new RelayPool([relay.url])], judge: (v) => v.pubkey !== blocked, nodes: [node.url], payer, build: { packBytes: 24 * 1024 }, ...extra });
  const onRelay = async () => latestCommitment((await pool.query([{ kinds: [KIND_INDEX], authors: [pubkeyOf(sk)] }])).events, [pubkeyOf(sk)], 'videos');

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-publisher-'));
    relay = await startRelay({ name: 'r', port: 0 });
    pool = new RelayPool([relay.url]);
    node = await startSearchNode({ name: 'n', dir: join(root, 'node'), nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600 }, relays: pool });
    const w = await ViewerWallet.open(MINT);
    await w.topUp(100);
    payer = await ChannelPayer.load(w);
    await put(cat.videos.slice(0, 25).map((v) => v.event));
  });
  after(async () => {
    pool?.close();
    await node?.close();
    await relay?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('indexes what the relays carry and the site’s rules allow; a node serves it before it is announced', async () => {
    const p = await make();
    assert.equal(await p.round(), 'published');
    const c = await onRelay();
    assert.ok(c, 'announced');
    const want = allowed.filter((v) => cat.videos.indexOf(v) < 25);
    assert.equal(c.docs, want.length);
    assert.deepEqual([...liveDocs(p.current!.index).keys()].sort(), want.map((v) => v.address).sort());
    assert.ok((await fetch(`${node.url}/dsearch/${c.manifestSha}/manifest`)).ok, 'served');
    assert.equal(await p.round(), 'unchanged', 'nothing new: nothing signed');
    await p.close();
  });

  it('started again, it goes on from its own last version, and adds only what changed', async () => {
    const old = (await onRelay())!;
    await put(cat.videos.slice(25).map((v) => v.event));
    const p = await make();
    const before = p.current!.index.manifest.packs.map((x) => x[0]);
    assert.equal(await p.round(), 'published');
    const c = (await onRelay())!;
    assert.ok(c.createdAt > old.createdAt, 'newer than the last, even within one second');
    assert.equal(c.docs, allowed.length);
    const now = new Set(p.current!.index.manifest.packs.map((x) => x[0]));
    assert.ok(before.every((x) => now.has(x)), 'every pack of the last version is kept');
    await p.close();
  });

  it('a relay that does not answer: the round is skipped, so its videos are not taken as deleted', async () => {
    const p = await make({ relays: [new RelayPool([relay.url]), new RelayPool(['ws://127.0.0.1:1'])] });
    const was = p.current!.event.id;
    assert.equal(await p.round(), 'skipped');
    assert.equal(p.current!.event.id, was);
    await p.close();
  });

  it('no node will serve the new version: it is not announced', async () => {
    const was = (await onRelay())!.event.id;
    const extra = catalogue(31, 77).videos[30]!;
    await put([extra.event]);
    const p = await make({ nodes: ['http://127.0.0.1:1'] });
    assert.equal(await p.round(), 'skipped');
    assert.equal((await onRelay())!.event.id, was);
    await p.close();
  });

  it('a video its creator deleted leaves the index', async () => {
    const v = allowed[0]!;
    const mine = bytesToHex(generateSecretKey());
    const tags = v.event.tags.map((t) => [...t]);
    const own = sign({ kind: KIND.video, content: v.event.content, tags }, mine);
    await put([own]);
    const p = await make();
    await p.round();
    const address = `${KIND.video}:${own.pubkey}:${own.tags.find((t) => t[0] === 'd')![1]}`;
    assert.ok(liveDocs(p.current!.index).has(address));
    await put([sign({ kind: KIND.deletion, content: '', tags: [['a', address], ['e', own.id]], created_at: own.created_at + 1 }, mine)]);
    await p.round();
    assert.ok(!liveDocs(p.current!.index).has(address));
    await p.close();
  });
});
