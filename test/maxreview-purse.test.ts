/**
 * Adversarial review of 5938476..HEAD (MAXREVIEW.md): a key server's purse when the mint's answer is lost
 * (src/lib/mint-purse.ts, src/lib/state-db.ts; changed by 97a8d5c for review 55's M4). Each test says what should hold.
 * Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MintPurse } from '../src/lib/mint-purse.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, noMint } from './reviewret-lib.ts';
import { mintProxy } from './maxreview-lib.ts';

describe('the purse, when the mint carries out a swap and the line fails for a few seconds', { skip: noMint, timeout: 120_000 }, () => {
  const open = async (clean: Cleanup) => {
    const dir = await mkdtemp(join(tmpdir(), 'ppk-maxpurse-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    const mint = await mintProxy();
    clean.add(mint.close);
    const log: string[] = [];
    let crash = false;
    const hooks = () => ({ log: (x: string) => void log.push(x), stats: { mintRedemptions: 0, earned: 0 }, crashNow: () => crash && !(crash = false) });
    let db = new StateDb(join(dir, 's.db'));
    clean.add(() => db.close());
    const start = () => MintPurse.open(db, mint.url, { unit: 'sat', primary: true, hooks: hooks() as never });
    let purse = await start();
    const w = await ViewerWallet.open(mint.url);
    await w.topUp(300);
    /** The mint does the next swap; then nobody hears from it until `up()`. */
    const failNextSwap = () => {
      let down = false;
      mint.hooks.before = () => (down ? 'drop' : undefined);
      mint.hooks.after = (c) => (c.path.startsWith('/v1/swap') && !down ? ((down = true), 'drop') : undefined);
      return () => void ((mint.hooks.before = undefined), (mint.hooks.after = undefined));
    };
    const restart = async () => {
      db.close();
      db = new StateDb(join(dir, 's.db'));
      return (purse = await start());
    };
    return { purse: () => purse, w, failNextSwap, restart, log, mint, crashNext: () => void (crash = true) };
  };

  it('can pay out again afterwards', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await open(clean);
    await c.purse().redeem((await c.w.pay(100)).token);
    assert.ok(await c.purse().payOut(5), 'control: a payout works');
    const up = c.failNextSwap();
    const failed = await c.purse().payOut(5).then(() => 'paid', (e: Error) => e.message);
    up();
    const later: string[] = [];
    for (let i = 0; i < 3; i++) later.push(await c.purse().payOut(5).then((x) => (x ? 'paid' : 'too little'), (e: Error) => e.message));
    await c.restart();
    const restarted: string[] = [];
    for (let i = 0; i < 3; i++) restarted.push(await c.purse().payOut(5).then((x) => (x ? 'paid' : 'too little'), (e: Error) => e.message));
    t.diagnostic(`the payout: ${failed}; the next three: ${later.join(', ')}; after a restart: ${restarted.join(', ')}; it says it holds ${c.purse().balance} sat; ${c.log.join('; ')}`);
    assert.deepEqual([...later, ...restarted], Array(6).fill('paid'), 'the spent proofs stay in the purse and are picked every time: no commission is ever paid out again, also not after a restart');
  });

  it('gets the money of a sale without a restart', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await open(clean);
    const { token } = await c.w.pay(40);
    const up = c.failNextSwap();
    const failed = await c.purse().redeem(token).then(() => 'redeemed', (e: Error) => e.message);
    up();
    // Days of ordinary business.
    for (let i = 0; i < 3; i++) await c.purse().redeem((await c.w.pay(2)).token);
    const running = c.purse().balance;
    await c.restart();
    t.diagnostic(`the sale of 40: ${failed}; three sales of 2 later it holds ${running}; after a restart ${c.purse().balance}; ${c.log.join('; ')}`);
    assert.ok(c.purse().balance >= 44, 'control: a restart brings it');
    assert.ok(running >= 44, 'the mint is asked for it at the next start only: a server that runs for months goes without, and its sale was refused');
  });

  it('still finds what a crash left unsaved, if the mint could not be asked at the first start after it', async (t) => {
    const crashed = async (asked: boolean) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const c = await open(clean);
      c.crashNext();
      await assert.rejects(c.purse().redeem((await c.w.pay(40)).token), /simulated crash/);
      // The computer starts again while the mint is busy: it gives its keys, and no more yet.
      if (!asked) c.mint.hooks.before = (x) => (x.path.startsWith('/v1/restore') ? 'refuse' : undefined);
      await c.restart();
      c.mint.hooks.before = undefined;
      await c.purse().redeem((await c.w.pay(2)).token); // the first sale
      await c.restart();
      const held = c.purse().balance;
      const said = c.log.filter((x) => /recover/.test(x)).join('; ');
      await clean.run();
      return { held, said };
    };
    const [good, bad] = [await crashed(true), await crashed(false)];
    t.diagnostic(`the mint answered at the start: ${good.held} sat; it did not: ${bad.held} sat (${bad.said})`);
    assert.equal(good.held, 42, 'control');
    assert.equal(bad.held, 42, '40 sat are gone for good: the first sale marks their counters as saved');
  });
});
