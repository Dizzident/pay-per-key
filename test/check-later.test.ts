/**
 * Fixes for the audit of 2026-12-22 (docs/AUDIT-2026-12-22.md), the opt-in
 * "Check later" (scheduleChecks, src/web/give-away.ts):
 *
 * - S1: turning it off stops every check and forgets every channel kept for
 *   one, in this tab and in what the tabs share;
 * - F7 (the audit's G3): with several tabs, checks of two viewings never
 *   come within 10 minutes of each other, and they still happen;
 * - RS1 (the re-audit): without Web Locks, the tabs cannot keep their
 *   checks apart, so none runs at all.
 */
import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scheduleChecks, checkLaterOff, checksPossible, sharedChecks } from '../src/web/give-away.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { memoryStore } from './linkability-model.ts';

const MIN = 60_000;

/** One tab's view of the given channels, and its scheduler; `checks` gets every check the mint receives. */
function tab(ids: string[], checks: { id: string; at: number }[], o: { enabled?: () => boolean } = {}) {
  const given = new Set(ids);
  const payer = {
    givenDue: () => [...given],
    checkGiven: async (id: string) => {
      checks.push({ id, at: Date.now() });
      given.delete(id);
      return { returned: 0, done: true };
    },
  } as unknown as ChannelPayer;
  return scheduleChecks(() => [payer], { busy: () => false, ...o });
}

/** Run the fake clock for `hours`, in 10-second steps, letting promises settle. */
async function run(hours: number) {
  for (let m = 0; m < hours * 360; m++) {
    mock.timers.tick(10_000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }
}

describe('"Check later": the setting, and several tabs', () => {
  it('S1: with the setting off, the scheduler checks nothing (it used to run whatever the setting said)', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      const checks: { id: string; at: number }[] = [];
      const stop = tab(['A', 'B'], checks, { enabled: () => false });
      await run(6);
      stop();
      assert.deepEqual(checks, []);
    } finally {
      mock.timers.reset();
    }
  });

  it('S1: turned off while it runs, it checks nothing more', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      let on = true;
      const checks: { id: string; at: number }[] = [];
      const stop = tab(['A', 'B', 'C', 'D'], checks, { enabled: () => on });
      for (let i = 0; i < 12 * 360 && !checks.length; i++) await run(1 / 360);
      assert.equal(checks.length, 1, 'one check while it was on');
      on = false;
      await run(12);
      stop();
      assert.equal(checks.length, 1, 'none after');
    } finally {
      mock.timers.reset();
    }
  });

  it('F7: two or three tabs: checks of two viewings never come within 10 minutes, and every viewing is still checked', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      for (const tabs of [2, 3])
        for (let t = 0; t < 30; t++) {
          const checks: { id: string; at: number }[] = [];
          const stops: (() => void)[] = [];
          for (let k = 0; k < tabs; k++) {
            if (k) mock.timers.tick(5_000);
            stops.push(tab(['A', 'B', 'C'], checks));
          }
          await run(6);
          stops.forEach((s) => s());
          for (const a of checks)
            for (const b of checks) if (a.id < b.id) assert.ok(Math.abs(a.at - b.at) >= 10 * MIN, `${tabs} tabs: ${a.id} and ${b.id} checked ${Math.round(Math.abs(a.at - b.at) / 1000)} s apart`);
          assert.deepEqual([...new Set(checks.map((c) => c.id))].sort(), ['A', 'B', 'C'], `${tabs} tabs: every viewing checked within 6 hours`);
        }
    } finally {
      mock.timers.reset();
    }
  });

  it('RS1: without Web Locks (a page not in a secure context), no check runs, in one tab or several', async () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      assert.equal(checksPossible(), false);
      const checks: { id: string; at: number }[] = [];
      const stops = [tab(['A', 'B', 'C'], checks), tab(['A', 'B', 'C'], checks)];
      await run(12);
      stops.forEach((s) => s());
      assert.deepEqual(checks, [], 'nothing checked in 12 hours');
      let ran = false;
      assert.equal(await sharedChecks('ppk-check-later-rs1').tryLock(async () => (ran = true)), undefined);
      assert.equal(ran, false, 'nothing runs under the stand-in lock either');
    } finally {
      mock.timers.reset();
      Object.defineProperty(globalThis, 'navigator', real);
    }
    assert.equal(checksPossible(), true, 'Node 24 has Web Locks: the other tests here run with them');
  });
});

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('"Check later" turned off forgets what it kept (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-check-later-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });

  it('S1: every channel kept for a check is forgotten, in this tab and in storage (those other tabs kept too), and nothing else', async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(80);
    const store = memoryStore();
    const tabA = await ChannelPayer.load(wallet, store);
    const tabB = await ChannelPayer.load(wallet, store);
    const want = (scope: string) => ({ capacity: 8, lifetime: 3600, scope });
    const a = (await tabA.pay(ks.url, 1, want('a'))).channelId;
    const b = (await tabB.pay(ks.url, 1, want('b'))).channelId;
    const open = (await tabA.pay(ks.url, 1, want('c'))).channelId; // a viewing still going on
    tabA.giveUp(a, true); // tab A's viewing left, kept for a check
    tabB.giveUp(b, true); // tab B's too: tab A never loaded it
    const forgotten = await checkLaterOff([tabA]);
    assert.equal(forgotten, 2, 'both kept records');
    assert.deepEqual(tabA.givenDue(Number.MAX_SAFE_INTEGER), [], 'none left to check in this tab');
    const next = await ChannelPayer.load(wallet, store);
    assert.deepEqual(next.list().map((c) => [c.channelId, c.state]), [[open, 'open']], 'storage keeps only the open channel');
    // Tab B still holds its record in memory; it is no longer stored, so tab B checks nothing about it.
    assert.deepEqual(tabB.givenDue(Number.MAX_SAFE_INTEGER), [], 'another tab’s record, gone from storage, is not checked');
  });
});
