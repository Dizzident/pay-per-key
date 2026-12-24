/**
 * Review round 4 (2026-12-24) of the change-record and tower-token fixes of
 * round 3 (8cf17f3). Each test asserts what should hold, so it fails on the
 * finding it is named after.
 */
import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OutputData, type Proof } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { Quota } from './quota-store.ts';
import { QUIET_MS, ViewingActivity, type LastActivity } from '../src/web/viewing-activity.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const proofsOf = (w: ViewerWallet) => (w as unknown as { proofs: Proof[] }).proofs;

describe('review-dec4: change records (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let v: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-dec4-change-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    v = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'review-dec4-change' });
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });

  /** One viewing of 3 keys on a 16-sat channel, settled at its end: 13 sat of change wait for their own moment. */
  async function view(payer: ChannelPayer, scope: string) {
    for (let i = 0; i < 3; i++) {
      const url = `${ks.url}/content/${v.contentId}/key/${i}`;
      const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope }, new URL(url).pathname);
      assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
    return payer.settle(undefined, { scope });
  }

  it('change swept and stored while the wallet held other money unsaved is not added again by "Close all" once spent (the kept record is read now, and recoverUnstored adds what it restores, never adopts it)', async () => {
    const qw = new Quota();
    const qc = new Quota();
    const ws = qw.store();
    const cs = qc.store();
    const w = await ViewerWallet.open(MINT, { store: ws });
    await w.topUp(60);
    const payer = await ChannelPayer.load(w, cs, { sweepsBy: 'caller' });
    assert.equal((await view(payer, 'v')).later, 13, '(precondition) the change waits for its own moment');
    const id = payer.list().find((c) => c.state === 'change')!.channelId;

    // Storage nearly full: a top-up's six proofs cannot be written (held in this tab: allStored false), but two more
    // proofs fit. retire() asks the wallet as a whole (allStored), not whether this sweep's proofs were written.
    qw.full(0);
    await w.topUp(63);
    assert.ok(w.unsavedBalance > 0 && w.allStored === false, '(precondition) the top-up is held in this tab, unsaved');
    qw.limit = qw.used() + 1200;
    const before = w.balance;
    // (Round 4, chan: the record's writes are watched for its sweep's outputs, since the record now goes once this
    // sweep's proofs are stored; on f3bc81b it was kept, closed, "unstored", as the wallet held other money unsaved.)
    const written: string[] = [];
    const set = cs.entries!.set.bind(cs.entries);
    cs.entries!.set = (k: string, d: string) => (written.push(d), set(k, d));
    const s = await payer.sweepChange(id);
    assert.equal(s.done, true, '(precondition) swept');
    assert.equal(w.balance - before, 12, '(precondition) the sweep’s 12 sat are stored, spendable (not held)');
    const rec = JSON.parse(written.filter((d) => d.includes('"sweep_outputs"')).at(-1) ?? '{}') as { state?: string; unstored?: number; sweep_outputs?: unknown[] };
    assert.ok(rec.sweep_outputs?.length, '(precondition) the sweep’s outputs were written down');
    const swept = new Set((rec.sweep_outputs ?? []).map((o) => new TextDecoder().decode(OutputData.deserialize(o as never).secret)));

    // The page goes. The next visit has room: the sweep's proofs are in the wallet, and the viewer spends them.
    w.pageGone();
    payer.pageGone();
    qw.limit = Infinity;
    const w2 = await ViewerWallet.open(MINT, { store: ws });
    const p2 = await ChannelPayer.load(w2, cs, { sweepsBy: 'caller' });
    assert.ok(
      proofsOf(w2).some((p) => swept.has(p.secret)),
      '(precondition) the swept change is in the wallet at the next visit',
    );
    const shown = p2.leftOver;
    const elsewhere = await ViewerWallet.open(MINT);
    await elsewhere.receive(await w2.withdraw());
    assert.equal(w2.balance, 0, '(precondition) all spent');

    // "Close all": recoverUnstored(true) restores the sweep's outputs (NUT-09) and adds them (w.add), spent or not.
    await p2.settle();
    const held = proofsOf(w2);
    const states = held.length ? await w2.wallet.checkProofsStates(held) : [];
    const spentHeld = states.filter((x) => x.state === 'SPENT').length;
    assert.deepEqual(
      { balance: w2.balance, spentHeld },
      { balance: 0, spentHeld: 0 },
      `after "Close all" the wallet shows ${w2.balance} sat in ${held.length} proofs, ${spentHeld} of them already spent at the mint: the swept change counted twice. The page had listed it as ${shown} sat left over ("change a page could not store"), though it had been stored and was spent since.`,
    );
  });
});

describe('review-dec4: "Close all" and the load’s settle, seen from another tab', () => {
  /** One localStorage entry, as the tabs of an origin share it. */
  const memoryLast = (): LastActivity => {
    let ms = 0;
    return { read: () => ms, write: (x) => void (ms = x) };
  };

  it('"Close all" (and the load’s settle) keep another tab’s scheduled sweep or check away while they talk to the mint, as a top-up or "Take it back" does (ViewingActivity.during), not only from when they end', async () => {
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try {
      const last = memoryLast();
      const tabA = new ViewingActivity(last, { enabled: () => true });
      const tabB = new ViewingActivity(last, { enabled: () => true });
      tabA.settledOutside(); // a viewing settled long ago
      mock.timers.tick(QUIET_MS + 1);
      assert.equal(await tabB.busy(), false, '(precondition) quiet: tab B’s scheduler may sweep now');

      // Control: a top-up in tab A, as the app runs it (app.ts:422, activity.during): tab B is busy while it runs.
      let endTopUp!: () => void;
      const topUp = tabA.during(() => new Promise<void>((r) => (endTopUp = r)));
      const duringTopUp = await tabB.busy();
      endTopUp();
      await topUp;
      mock.timers.tick(QUIET_MS + 1);
      assert.equal(duringTopUp, true, '(control) a top-up in tab A keeps tab B’s sweep away while it runs');
      assert.equal(await tabB.busy(), false, '(precondition) quiet again');

      // "Close all" in tab A, as the app wires it (the load’s settleAll is the same). On f3bc81b (app.ts:1544, :386) that
      // was `channels.settle().finally(() => activity.settledOutside())`, and this failed; since round 4 (chan) it is
      // `activity.during(() => channels.settle())`, as modelled here (test/review-dec4-change-more.test.ts checks app.ts
      // itself). Its closes, the change it fetches and the change it sweeps because its keyset expires soon
      // (sweepUrgent, round 3) all go to the mint while it runs.
      let endSettle!: () => void;
      const settle = tabA.during(() => new Promise<void>((r) => (endSettle = r)));
      const duringCloseAll = await tabB.busy();
      endSettle();
      await settle;
      assert.equal(
        duringCloseAll,
        true,
        'while tab A’s "Close all" closes channels and sweeps change at the mint, tab B finds nothing busy (no lock, and the time is stamped only when it ends): its scheduler may sweep another viewing’s change in the middle of it, which is what "Close all" leaves to its own moment so as not to tie those viewings to this batch',
      );
    } finally {
      mock.timers.reset();
    }
  });
});
