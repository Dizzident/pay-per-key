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
    ['localStorage', localLike],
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

  it('a tab spends only what it spends: proofs spent in one tab stay gone, the other tab’s stay', async () => {
    const shared = localLike();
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
    ['localStorage', localLike],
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

  it('a tab that did not change a channel does not write its stale copy over another tab’s', async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(40);
    const shared = localLike();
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
});
