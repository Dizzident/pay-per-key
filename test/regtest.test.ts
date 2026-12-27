/**
 * Money between mints over real (regtest) Lightning: two Nutshell mints, each
 * on its own LND node, one channel between the nodes (`npm run regtest:up`).
 * Unlike FakeWallet, nothing here settles itself: a top-up is a real payment
 * from the other node, and a move is mint A's node paying mint B's invoice
 * over the channel. Skipped when the regtest network is down.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { moveBetween } from '../src/lib/multi-mint.ts';
import { MintPurse, type PurseHooks, type PurseStats } from '../src/lib/mint-purse.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { REGTEST_A as A, REGTEST_B as B, channelBalance, holdInvoice, payMintInvoice, regtestUp } from './lib/regtest.ts';

const up = await regtestUp();
const skip = up ? false : 'regtest network not running (npm run regtest:up)';
const log = process.env.PPK_LOG ? (m: string) => console.log(`  ${m}`) : () => undefined;
const memStore = (init: string | null = null): ProofStore & { data: () => string | null } => {
  let d = init;
  return { load: async () => d, save: async (x) => void (d = x), data: () => d };
};
const fund = (w: ViewerWallet, mint: string, amount: number) => w.topUp(amount, (bolt11) => void payMintInvoice(mint, bolt11));
const until = async (what: string, f: () => Promise<boolean>, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
};
const docker = (...args: string[]) => execFileSync('docker', args, { stdio: 'ignore' });

test('value leaves mint A over Lightning and arrives at mint B (and back), with fees accounted', { skip, timeout: 120_000 }, async () => {
  const a = await ViewerWallet.open(A, { store: memStore() });
  const b = await ViewerWallet.open(B, { store: memStore() });
  await fund(a, A, 300);
  await fund(b, B, 50);
  const ln0 = { a: await channelBalance('a'), b: await channelBalance('b') };

  const t0 = Date.now();
  const ab = await moveBetween(a, b, 120);
  log(`A -> B 120: ${JSON.stringify(ab)} in ${Date.now() - t0} ms`);
  assert.equal(ab.state, 'moved', ab.detail);
  assert.equal(b.balance, 50 + 120, 'the 120 arrived at mint B as ecash');
  assert.equal(a.balance, 300 - 120 - ab.fee, 'mint A gave back the unused fee reserve as change');
  // Mint A's node paid mint B's node over the channel: the channel balance moved by the amount (a direct channel routes free).
  const ln1 = { a: await channelBalance('a'), b: await channelBalance('b') };
  assert.equal(ln0.a - ln1.a, 120, 'lnd-a paid 120 over the channel');
  assert.equal(ln1.b - ln0.b, 120, 'lnd-b received 120');
  assert.equal(ab.fee, 1, 'only mint A\'s input fee (100 ppk, rounded up); Lightning routing over one channel cost 0');

  const t1 = Date.now();
  const ba = await moveBetween(b, a, 100);
  log(`B -> A 100: ${JSON.stringify(ba)} in ${Date.now() - t1} ms`);
  assert.equal(ba.state, 'moved', ba.detail);
  assert.equal(ba.fee, 0, 'mint B charges no input fee and the whole reserve came back');
  assert.equal(b.balance, 170 - 100);
  assert.equal(a.balance, 300 - 120 - ab.fee + 100);
  const ln2 = { a: await channelBalance('a'), b: await channelBalance('b') };
  assert.equal(ln2.a - ln1.a, 100);
  assert.equal(ln1.b - ln2.b, 100);
});

test('a payment the network refuses gives the proofs back; one in flight survives a restart and settles either way', { skip, timeout: 180_000 }, async () => {
  let store = memStore();
  let w: ViewerWallet = await ViewerWallet.open(A, { store });
  await fund(w, A, 200);

  // Refused: an invoice cancelled before it is paid. The mint's node fails the payment; nothing is spent.
  const gone = await holdInvoice('b', 20);
  await gone.cancel();
  const refused = await w.payInvoice(gone.bolt11);
  assert.equal(refused.state, 'failed', refused.detail);
  assert.equal(w.balance, 200, 'the proofs came back');

  for (const outcome of ['settle', 'cancel'] as const) {
    // In flight: a hold invoice keeps the HTLC pending at the payee until it is settled or cancelled.
    const hold = await holdInvoice('b', 30);
    const before: number = w.balance;
    const t0 = Date.now();
    const pending = await w.payInvoice(hold.bolt11, { waitMs: 3_000 });
    log(`hold invoice (${outcome}): ${JSON.stringify(pending)} after ${Date.now() - t0} ms`);
    assert.equal(pending.state, 'pending');
    const held = w.pendingBalance;
    assert.ok(held >= 30, 'the proofs are held aside, not lost');
    assert.equal(await hold.state(), 'ACCEPTED', 'the HTLC reached the payee and is held there');

    // The process dies here. A new one opens the saved wallet: the payment is still on record.
    store = memStore(store.data());
    w = await ViewerWallet.open(A, { store });
    assert.equal(w.pendingBalance, held);
    assert.equal(w.balance + held, before, 'nothing lost across the crash');
    assert.equal(await w.settlePending(), 0, 'still in flight: nothing to settle yet');

    // The wallet stays usable while the payment hangs: a top-up goes through.
    await fund(w, A, 10);

    if (outcome === 'settle') await hold.settle();
    else await hold.cancel();
    await until('the mint to learn the outcome', async () => (await w.settlePending()) === 1);
    assert.equal(w.pendingBalance, 0);
    if (outcome === 'settle') {
      assert.equal(await hold.state(), 'SETTLED');
      // Paid, and what it did not use came back: the outputs for the change were saved before the payment was sent.
      const cost = before + 10 - w.balance - 30;
      assert.ok(cost >= 0 && cost <= 2, `${cost} sat beyond the invoice: the input fee alone is due (both nodes share a channel)`);
      log(`paid 30 in flight across a restart for ${cost} sat; the rest of the ${held} held came back`);
    } else {
      assert.equal(w.balance, before + 10, 'cancelled: every held proof came back');
    }
  }
});

test('a key server purse: a move that hangs (payee node frozen) does not block the purse, survives a restart, and finishes', { skip, timeout: 240_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-regtest-'));
  const stats = (): PurseStats => ({ earned: 0, mintRedemptions: 0, mintMoves: 0, moveFees: 0 });
  const open = async () => {
    const db = new StateDb(join(dir, 'state.db'));
    const hooks: PurseHooks = { log, stats: stats() };
    const pa = await MintPurse.open(db, A, { unit: 'sat', primary: true, hooks });
    const pb = await MintPurse.open(db, B, { unit: 'sat', primary: false, hooks });
    return { db, pa, pb, hooks };
  };
  const payer = await ViewerWallet.open(A, { store: memStore() });
  await fund(payer, A, 400);
  let { db, pa, pb, hooks } = await open();
  try {
    await pa.redeem(await payer.withdraw(150));
    const a0 = pa.balance;
    const b0 = pb.balance;

    // A plain move first.
    const plain = await pa.moveTo(pb, 40);
    assert.equal(plain.state, 'moved', plain.detail);
    assert.equal(pb.balance, b0 + 40);
    assert.equal(pa.balance, a0 - 40 - plain.fee);
    assert.equal(hooks.stats.mintMoves, 1);

    // Freeze mint B's node: mint A's node sends the HTLC and waits for an answer that does not come.
    const ln0 = { a: await channelBalance('a'), b: await channelBalance('b') };
    const aBefore = pa.balance;
    let paused = false;
    // After mint B has issued its invoice, before mint A pays it.
    hooks.beforeMelt = () => {
      hooks.beforeMelt = undefined;
      docker('pause', 'ppk-regtest-lnd-b');
      paused = true;
    };
    try {
      const t0 = Date.now();
      const hung = await pa.moveTo(pb, 30, { waitMs: 3_000 });
      log(`move with lnd-b frozen: ${JSON.stringify(hung)} after ${Date.now() - t0} ms`);
      assert.equal(hung.state, 'pending');
      assert.ok(pa.balance < aBefore - 30, 'the proofs left purse A when the melt started');

      // The purse keeps taking payments while the move hangs.
      const r = await Promise.race([pa.redeem(await payer.withdraw(20)), new Promise<number>((res) => setTimeout(() => res(-1), 15_000))]);
      assert.ok(r >= 19, `a redemption at mint A went through during the hung move (got ${r}; 1 sat input fee)`);

      // The melt's change outputs are on record (exact NUT-13 counters), so a restart restores just those.
      const rec = db.table<{ state: string; change?: { count: number } }>('moves').all().map(([, v]) => v).find((v) => v.state === 'melting');
      assert.ok(rec?.change && rec.change.count > 0, 'the change outputs reserved for the melt are recorded');
      // The process dies with the move in flight.
      db.close();
      ({ db, pa, pb, hooks } = await open());
      assert.deepEqual(await MintPurse.resumeMoves([pa, pb]), [], 'still in flight after the restart: nothing finished');

      docker('unpause', 'ppk-regtest-lnd-b');
      paused = false;
      let done: Awaited<ReturnType<typeof MintPurse.resumeMoves>> = [];
      await until('the move to finish once the payee answers', async () => (done = await MintPurse.resumeMoves([pa, pb])).length > 0, 120_000);
      log(`after unpausing: ${JSON.stringify(done)}`);
      const [m] = done;
      if (m!.state === 'moved') {
        assert.equal(pb.balance, b0 + 40 + 30, 'the 30 arrived at mint B, minted by the restarted purse');
        const ln1 = { a: await channelBalance('a'), b: await channelBalance('b') };
        assert.equal(ln0.a - ln1.a, 30);
        assert.equal(ln1.b - ln0.b, 30);
        // The melt's change came back by NUT-09 restore (the purse's secrets are deterministic).
        assert.equal(m!.fee, plain.fee, 'the unused fee reserve came back as change, restored from the counters recorded at the melt');
        assert.equal(pa.balance, aBefore + r - 30 - m!.fee);
      } else {
        // LND may instead fail the HTLC back when the frozen peer times out: then nothing moved and the proofs return.
        assert.equal(m!.state, 'failed');
        assert.equal(pb.balance, b0 + 40);
        assert.equal(pa.balance, aBefore + r);
      }
    } finally {
      if (paused) docker('unpause', 'ppk-regtest-lnd-b');
    }
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
