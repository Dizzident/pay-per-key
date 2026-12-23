/**
 * Audit Q1: a channel closed and its change back in the wallet is
 * forgotten, as one given away is; nothing about the viewing stays on the
 * device, and storage does not fill with closed channels. Kept only while
 * a later recovery needs it: when the wallet could not store the change
 * (storage full, Q2), until it has, or, if the page goes first, until
 * "Close all" has fetched the change from the mint again (not the next load
 * by itself: that would tell the mint the viewer is back, as a left-over
 * channel's would).
 * Needs the test mint.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Proof } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const WANT = { capacity: 16, lifetime: 3600 };

describe('closed channels are forgotten (audit Q1; needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-channel-storage-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', ohttp: false, referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'q1' });
  });
  after(async () => {
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });
  const keyUrl = (i: number) => `${ks.url}/content/${video.contentId}/key/${i}`;
  /** A wallet and its channels over one quota, as the app keeps them in one origin's localStorage. */
  const device = async (q = new Quota()) => {
    const ws = q.store();
    const cs = q.store();
    const w = await ViewerWallet.open(MINT, { store: ws });
    await w.topUp(64);
    return { q, ws, cs, w, p: await ChannelPayer.load(w, cs) };
  };

  it('a channel closed and its change back leaves nothing in storage, with entries or in one entry', async () => {
    const d = await device();
    assert.equal((await d.p.buy(ks.url, keyUrl(0), 1, WANT)).res.status, 200);
    assert.equal(d.cs.m.size, 1);
    const r = await d.p.settle();
    assert.equal(r.closed, 1);
    assert.ok(r.returned > 0);
    assert.deepEqual([...d.cs.m.keys()], [], 'its entry is gone');
    assert.deepEqual(d.p.list(), []);
    // One entry (a file, in Node): the list written back holds no closed channel.
    let file: string | null = null;
    const one: ProofStore = { load: async () => file, save: async (x) => void (file = x) };
    const p = await ChannelPayer.load(d.w, one);
    assert.equal((await p.buy(ks.url, keyUrl(1), 1, WANT)).res.status, 200);
    assert.equal((JSON.parse(file!) as unknown[]).length, 1);
    await p.settle();
    assert.deepEqual(JSON.parse(file!), []);
  });

  it('closed channels kept by an older version go at load; open ones stay', async () => {
    const q = new Quota();
    const cs = q.store();
    const rec = (id: string, state: string) => JSON.stringify({ channel_id: id.repeat(64), sender_secret_key: '11'.repeat(32), state, keyServer: ks.url, params: { capacity: 16, expiry_timestamp: 2e9 }, balance: 0 });
    cs.entries!.set('a'.repeat(64), rec('a', 'closed'));
    cs.entries!.set('b'.repeat(64), rec('b', 'open'));
    // And in the single entry, from before entries.
    await cs.save(`[${rec('c', 'closed')},${rec('d', 'open')}]`);
    const w = await ViewerWallet.open(MINT, { store: q.store() });
    const p = await ChannelPayer.load(w, cs);
    assert.deepEqual([...cs.m.keys()].filter((k) => k !== '!moved').sort(), ['b'.repeat(64), 'd'.repeat(64)], 'the one moved from the single entry recorded as moved (M1)');
    assert.deepEqual(p.list().map((c) => c.state), ['open', 'open']);
  });

  /** Settle with no room for the change in the wallet (room only for the channel record's mark). */
  const settleFull = async (d: Awaited<ReturnType<typeof device>>) => {
    const add = ViewerWallet.prototype.add;
    (d.w as unknown as { add: typeof add }).add = (ps: Proof[]) => (d.q.full(300), add.call(d.w, ps));
    try {
      return await d.p.settle();
    } finally {
      delete (d.w as unknown as { add?: unknown }).add;
    }
  };

  it('storage full when the change comes back: the channel is kept until the wallet has stored the change, then forgotten', async () => {
    const d = await device();
    assert.equal((await d.p.buy(ks.url, keyUrl(0), 1, WANT)).res.status, 200);
    const r = await settleFull(d);
    assert.equal(r.closed, 1);
    assert.ok(d.w.unsavedBalance > 0 && r.returned === d.w.unsavedBalance, `the change is held by the wallet: ${d.w.unsavedBalance}`);
    const kept = [...d.cs.m.values()].map((x) => JSON.parse(x) as { state: string; unstored?: number });
    assert.equal(kept.length, 1, 'the channel is kept');
    assert.equal(kept[0]!.state, 'closed');
    assert.ok(kept[0]!.unstored, 'marked: its change is not stored yet');
    d.q.limit = Infinity;
    assert.equal(await d.w.saveUnsaved(), true);
    assert.deepEqual([...d.cs.m.keys()], [], 'the wallet stored the change: the channel is forgotten');
  });

  it('storage full when the change comes back and the page goes before it is stored: kept; "Close all" fetches the change from the mint, not the load by itself', async () => {
    const d = await device();
    assert.equal((await d.p.buy(ks.url, keyUrl(0), 1, { ...WANT, scope: 'viewing' })).res.status, 200);
    await settleFull(d);
    const expected = d.w.balance + d.w.unsavedBalance;
    d.w.pageGone();
    d.p.pageGone();
    d.q.limit = Infinity;
    const w = await ViewerWallet.open(MINT, { store: d.ws });
    const p = await ChannelPayer.load(w, d.cs);
    assert.equal(p.list().length, 1, 'kept for this');
    assert.ok(p.leftOver > 0, 'counted as left over');
    const before = w.balance;
    await p.settleOnLoad();
    assert.equal(w.balance, before, 'not fetched at load: that would tell the mint and the key server the viewer of that viewing is back');
    assert.equal(p.list().length, 1);
    const r = await p.settle(); // "Close all"
    assert.equal(w.balance, expected, 'the change, from the mint');
    assert.equal(r.returned, expected - before);
    assert.deepEqual([...d.cs.m.keys()], [], 'then forgotten');
    const states = await w.wallet.checkProofsStates((w as unknown as { proofs: Proof[] }).proofs);
    assert.ok(states.every((x) => x.state === 'UNSPENT'));
  });
});
