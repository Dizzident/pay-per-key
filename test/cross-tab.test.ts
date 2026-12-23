/**
 * Fixes for the audit of 2026-12-22 (docs/AUDIT-2026-12-22.md): several tabs
 * of the app share one localStorage entry for the wallet's proofs (S3) and
 * one for its channels (F6, the audit's G2). Each tab must write only its own
 * changes to it, never its whole list over another tab's.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { KeySession } from '../src/web/session.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

/** One localStorage entry, shared by the tabs of an origin: read and written at once. */
const localLike = (): ProofStore & { data: string | null } => {
  const s: ProofStore & { data: string | null } = {
    data: null,
    read: () => s.data,
    load: async () => s.data,
    save: async (d) => void (s.data = d),
  };
  return s;
};
/** The browser's store (src/web/local-store.ts): an entry per item, each read and written at once (audit R1). */
const entriesLike = (): ProofStore => {
  const items = new Map<string, string>();
  let single: string | null = null;
  return {
    load: async () => single,
    save: async (d) => void (single = d || null),
    entries: { all: () => new Map(items), get: (id) => items.get(id) ?? null, set: (id, d) => void items.set(id, d), remove: (id) => void items.delete(id) },
  };
};
/** A store that can only be read asynchronously (a file, say). */
const asyncOnly = (): ProofStore & { data: string | null } => {
  const s: ProofStore & { data: string | null } = {
    data: null,
    load: async () => s.data,
    save: async (d) => void (s.data = d),
  };
  return s;
};

describe("the wallet's proofs across tabs (S3; needs the test mint)", { skip: !mintUp && `no mint at ${MINT}` }, () => {
  for (const [kind, store] of [
    ['localStorage, an entry per proof', entriesLike],
    ['one entry read at once', localLike],
    ['a store read asynchronously', asyncOnly],
  ] as const)
    it(`two tabs each topping up keep both top-ups (${kind})`, async () => {
      const shared = store();
      // Two tabs of the app, both loaded first: each holds its own copy of the (empty) proof list.
      const a = await ViewerWallet.open(MINT, { store: shared });
      const b = await ViewerWallet.open(MINT, { store: shared });
      await a.topUp(10);
      await b.topUp(7); // tab B's write must not erase tab A's proofs
      const next = await ViewerWallet.open(MINT, { store: shared });
      assert.equal(next.balance, 17, 'both top-ups are in storage');
    });

  for (const [kind, store] of [
    ['localStorage, an entry per proof', entriesLike],
    ['one entry read at once', localLike],
  ] as const)
  it(`a tab spends only what it spends: proofs spent in one tab stay gone, the other tab’s stay (${kind})`, async () => {
    const shared = store();
    const a = await ViewerWallet.open(MINT, { store: shared });
    await a.topUp(20);
    const b = await ViewerWallet.open(MINT, { store: shared }); // loads A's 20
    await a.withdraw(5); // tab A spends 5 of the 20 (and the mint's fee)
    const left = a.balance;
    assert.ok(left < 20);
    await b.topUp(3); // tab B adds 3; it still holds the 20 as it loaded them
    const next = await ViewerWallet.open(MINT, { store: shared });
    assert.equal(next.balance, left + 3, 'what A spent is not brought back by B, and B’s top-up is kept');
  });
});

describe('channels across tabs (F6; needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-cross-tab-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });
  const want = (scope: string) => ({ capacity: 16, lifetime: 3600, scope });
  const settled = () => new Promise((r) => setTimeout(r, 50));

  for (const [kind, store] of [
    ['localStorage, an entry per channel', entriesLike],
    ['one entry read at once', localLike],
    ['a store read asynchronously', asyncOnly],
  ] as const)
    it(`each tab writes only its own channels: a forget in one tab erases nothing of the other's (${kind})`, async () => {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(60);
      const shared = store();
      const tabA = await ChannelPayer.load(wallet, shared);
      const tabB = await ChannelPayer.load(wallet, shared);
      const y = (await tabB.pay(ks.url, 1, want('B'))).channelId;
      const x = (await tabA.pay(ks.url, 1, want('A'))).channelId;
      await tabB.pay(ks.url, 1, want('B')); // tab B's channel changes after tab A last read it
      await settled();
      tabA.forget(x); // tab A gives its channel away
      await settled();
      const next = await ChannelPayer.load(wallet, shared);
      assert.deepEqual(
        next.list().map((c) => [c.channelId, c.used]),
        [[y, 2]],
        'tab B’s channel, as tab B last wrote it; tab A’s forgotten',
      );
    });

  for (const [kind, store] of [
    ['localStorage, an entry per channel', entriesLike],
    ['one entry read at once', localLike],
  ] as const)
  it(`a tab that did not change a channel does not write its stale copy over another tab’s (${kind})`, async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(40);
    const shared = store();
    const first = await ChannelPayer.load(wallet, shared);
    const y = (await first.pay(ks.url, 1, want('B'))).channelId;
    // Both tabs load the channel; tab B pays on it, tab A opens its own.
    const tabA = await ChannelPayer.load(wallet, shared);
    const tabB = await ChannelPayer.load(wallet, shared);
    await tabB.pay(ks.url, 1, want('B'));
    await tabA.pay(ks.url, 1, want('A'));
    const next = await ChannelPayer.load(wallet, shared);
    assert.deepEqual(next.list().find((c) => c.channelId === y)?.used, 2, 'tab A wrote its own channel only, not its copy of Y (used 1)');
    assert.equal(next.list().length, 2);
  });

  // The re-audit's R2 and R4 (test/audit-fixes.test.ts, with the browser's store) with the other stores too.
  for (const [kind, store] of [
    ['localStorage, an entry per channel', entriesLike],
    ['one entry read at once', localLike],
  ] as const) {
    it(`R2: "Check later" turned off forgets a channel another tab kept, which this tab still holds as open (${kind})`, async () => {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(40);
      const shared = store();
      const tabB = await ChannelPayer.load(wallet, shared);
      const x = (await tabB.pay(ks.url, 1, want('B'))).channelId;
      const tabA = await ChannelPayer.load(wallet, shared);
      tabB.giveUp(x, true);
      await settled();
      assert.equal(await tabA.forgetGiven(), 1);
      assert.deepEqual(tabA.list(), [], 'its stale copy goes too');
      const next = await ChannelPayer.load(wallet, shared);
      assert.deepEqual(next.list(), []);
    });

    it(`R4: a channel another tab gave away is not left over here, not closed again, not written back (${kind})`, async () => {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(40);
      const shared = store();
      const tabB = await ChannelPayer.load(wallet, shared);
      const x = (await tabB.pay(ks.url, 1, want('B'))).channelId;
      const tabA = await ChannelPayer.load(wallet, shared);
      const [u, init] = tabB.giveAwayRequest(x);
      tabB.giveUp(x, false);
      assert.equal((await fetch(u, init)).status, 200);
      await settled();
      assert.equal(tabA.leftOver, 0);
      assert.equal((await tabA.settle()).closed, 0);
      assert.deepEqual((await ChannelPayer.load(wallet, shared)).list(), []);
    });
  }
});

/**
 * "Close all" (ChannelPayer.settle() with no scope) in a tab loaded while a
 * viewing played in another: that tab holds the viewing's channel as it was
 * stored, and used to close it under the viewing (the re-audit's R4 note).
 * A live viewing holds a Web Lock, ppk-viewing:<scope>, from its first key
 * until it settles or its page goes; "Close all" in any tab skips the
 * channels of viewings whose lock is held.
 */
describe('"Close all" and a live viewing in another tab (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-cross-tab-live-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'live' });
  });
  after(async () => {
    await ks.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
  });
  const closedAt = (id: string) => fetch(`${ks.url}/channel/${id}`).then(async (r) => ((await r.json()) as { closed: unknown }).closed);

  it("a stale tab's \"Close all\" never closes a live viewing's channel; once the viewing has settled, nothing is left to close", async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(60);
    const shared = entriesLike();
    // Tab B plays a video.
    const tabB = await ChannelPayer.load(wallet, shared);
    const s = new KeySession(video.signed.manifest, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: tabB, onEvent: () => undefined });
    await s.buyKey(0);
    const [id] = tabB.openIn(s.scope);
    assert.ok(id, 'the viewing has its channel');
    // Tab A loads now, and stays as it is (stale); its viewer clicks "Close all".
    const tabA = await ChannelPayer.load(wallet, shared);
    assert.deepEqual(tabA.list().map((c) => c.channelId), [id], 'tab A holds the live viewing\'s channel');
    assert.equal((await tabA.settle()).closed, 0, '"Close all" skips it');
    assert.equal(await closedAt(id), null, 'the key server still has it open');
    // The viewing goes on in the same channel.
    await s.buyKey(1);
    assert.deepEqual(tabB.openIn(s.scope), [id]);
    assert.equal(tabB.list().find((c) => c.channelId === id)?.used, 2);
    // It ends: it settles its own channel, and lets its lock go.
    assert.equal((await s.settleChannels()).closed, 1);
    assert.equal((await tabA.settle()).closed, 0, 'nothing more to close');
    assert.deepEqual((await ChannelPayer.load(wallet, shared)).list().filter((c) => c.state === 'open'), []);
  });

  it('a channel of a viewing whose page went (its lock gone with it) is still closed by "Close all"', async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(60);
    const shared = entriesLike();
    const tabB = await ChannelPayer.load(wallet, shared);
    const s = new KeySession(video.signed.manifest, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: tabB, onEvent: () => undefined });
    await s.buyKey(0);
    const [id] = tabB.openIn(s.scope);
    s.pageGone(); // tab B is closed mid-video, its channel kept (a give-away that did not fit, say): the browser drops its locks
    const tabA = await ChannelPayer.load(wallet, shared);
    assert.equal((await tabA.settle()).closed, 1, 'left over: "Close all" takes it back');
    assert.notEqual(await closedAt(id!), null);
  });
});
