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

  it('an earlier sweep settled again with no room: the channel stays, the mint is not asked about the proofs; with room, "Close all" takes the change (audit round 3, A1)', async () => {
    const d = await device();
    assert.equal((await d.p.buy(ks.url, keyUrl(0), 1, { ...WANT, scope: 'viewing' })).res.status, 200);
    // The page goes while the sweep is at the mint: the mint sweeps, the wallet never hears.
    (d.w as unknown as { add: (ps: Proof[]) => Promise<void> }).add = async () => {
      throw new Error('the page went');
    };
    await d.p.settle();
    d.w.pageGone();
    d.p.pageGone();
    const w = await ViewerWallet.open(MINT, { store: d.ws });
    const p = await ChannelPayer.load(w, d.cs);
    const before = w.balance;
    let nut07 = 0;
    const check = w.wallet.checkProofsStates.bind(w.wallet);
    w.wallet.checkProofsStates = ((ps: Proof[]) => (nut07++, check(ps))) as typeof check;
    d.q.full(300);
    await p.settle();
    assert.equal(p.list().length, 1, 'kept: the only record of the sweep');
    assert.equal(nut07, 0, 'no room is not a spent proof: nothing asked');
    d.q.limit = Infinity;
    const r = await p.settle();
    w.wallet.checkProofsStates = check;
    assert.ok(r.returned > 0 && w.balance === before + r.returned, `the change, taken in: ${r.returned}`);
    assert.deepEqual([...d.cs.m.keys()].filter((k) => k !== '!moved'), [], 'then forgotten');
    assert.equal(nut07, 0);
  });

  it('a channel another tab kept for its wallet, then stored, forgot and spent the change of while this tab waited for its lock: not fetched again (audit round 3, suspected)', async () => {
    const l = await device();
    assert.equal((await l.p.buy(ks.url, keyUrl(0), 1, { ...WANT, scope: 'viewing' })).res.status, 200);
    await settleFull(l); // tab L: closed, its change held in memory, the channel kept (unstored) under L's lock
    const id = [...l.cs.m.keys()].find((k) => k !== '!moved')!;
    l.q.limit = Infinity;
    // Tab N loads the same stores, and sees the kept channel.
    const wn = await ViewerWallet.open(MINT, { store: l.ws });
    const pn = await ChannelPayer.load(wn, l.cs);
    assert.equal(pn.list().length, 1, 'precondition');
    // N's "Close all" asks the channel's lock; just then L stores the change, forgets the channel, and spends the change.
    const locks = navigator.locks;
    const request = locks.request.bind(locks);
    (locks as unknown as { request: unknown }).request = (async (name: string, ...rest: unknown[]) => {
      if (name === `ppk-unstored:${id}`) {
        (locks as unknown as { request: unknown }).request = request;
        assert.equal(await l.w.saveUnsaved(), true);
        assert.equal(l.cs.m.has(id), false, 'L forgot it');
        await (await ViewerWallet.open(MINT)).receive(await l.w.withdraw());
      }
      return (request as (...x: unknown[]) => Promise<unknown>)(name, ...rest);
    }) as unknown;
    const native = globalThis.fetch;
    let restores = 0;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if ((input instanceof Request ? input.url : String(input)).endsWith('/v1/restore')) restores++;
      return native(input, init);
    }) as typeof fetch;
    try {
      await pn.settle();
    } finally {
      globalThis.fetch = native;
      (locks as unknown as { request: unknown }).request = request;
    }
    const next = await ViewerWallet.open(MINT, { store: l.ws });
    const held = (next as unknown as { proofs: Proof[] }).proofs;
    const states = await next.wallet.checkProofsStates(held);
    assert.deepEqual(
      { restoresAtTheMint: restores, spentProofsInWallet: states.filter((x) => x.state === 'SPENT').length },
      { restoresAtTheMint: 0, spentProofsInWallet: 0 },
      'N decides from storage as it is under the lock: the channel is gone, so nothing is asked of the mint and nothing is added',
    );
  });

  it('the same in another renderer: its copy of storage gets the kept channel\'s forgetting only after the lock (lateWrites); nothing asked, nothing added', async () => {
    const l = await device();
    assert.equal((await l.p.buy(ks.url, keyUrl(0), 1, { ...WANT, scope: 'viewing' })).res.status, 200);
    await settleFull(l); // tab L: closed, its change held in memory, the channel kept (unstored) under L's lock
    l.q.limit = Infinity;
    /** Another renderer's view of a store: its own copy, which the store's other writes reach only at deliver(). */
    const lagging = (st: typeof l.ws) => {
      const copy = new Map(st.m);
      const store: ProofStore = {
        load: st.load,
        save: st.save,
        entries: {
          all: () => new Map(copy),
          get: (id) => copy.get(id) ?? null,
          set: (id, v) => (st.entries!.set(id, v), void copy.set(id, v)),
          remove: (id) => (st.entries!.remove(id), void copy.delete(id)),
        },
      };
      return { store, deliver: () => (copy.clear(), [...st.m].forEach(([k, v]) => copy.set(k, v))) };
    };
    const nw = lagging(l.ws);
    const nc = lagging(l.cs);
    const wn = await ViewerWallet.open(MINT, { store: nw.store });
    const pn = await ChannelPayer.load(wn, nc.store);
    assert.equal(pn.list().length, 1, 'precondition');
    // L stores the change, forgets the channel (its lock goes) and spends the change; N's copies get it 100 ms late.
    assert.equal(await l.w.saveUnsaved(), true);
    await (await ViewerWallet.open(MINT)).receive(await l.w.withdraw());
    setTimeout(() => (nw.deliver(), nc.deliver()), 100);
    const native = globalThis.fetch;
    let restores = 0;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if ((input instanceof Request ? input.url : String(input)).endsWith('/v1/restore')) restores++;
      return native(input, init);
    }) as typeof fetch;
    try {
      await pn.settle(); // "Close all"
    } finally {
      globalThis.fetch = native;
    }
    const next = await ViewerWallet.open(MINT, { store: l.ws });
    const states = await next.wallet.checkProofsStates((next as unknown as { proofs: Proof[] }).proofs);
    assert.deepEqual({ restoresAtTheMint: restores, spentProofsInWallet: states.filter((x) => x.state === 'SPENT').length }, { restoresAtTheMint: 0, spentProofsInWallet: 0 });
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
    // Taken in by a swap (adopt), only if unspent: it may have been stored and spent since (review 2026-12-23 round 4,
    // finding 4). Less that swap's input fee.
    const outs = (JSON.parse([...d.cs.m.values()].find((x) => x.includes('"sweep_outputs"')) ?? '{}') as { sweep_outputs?: unknown[] }).sweep_outputs?.length ?? 0;
    const fee = w.wallet.getFeesForKeyset(outs, w.wallet.keysetId).toNumber();
    const r = await p.settle(); // "Close all"
    assert.equal(w.balance, expected - fee, 'the change, from the mint, less the swap that takes it in');
    assert.equal(r.returned, expected - fee - before);
    assert.deepEqual([...d.cs.m.keys()], [], 'then forgotten');
    const states = await w.wallet.checkProofsStates((w as unknown as { proofs: Proof[] }).proofs);
    assert.ok(states.every((x) => x.state === 'UNSPENT'));
  });
});
