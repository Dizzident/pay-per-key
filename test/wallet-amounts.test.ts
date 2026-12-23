/**
 * What a viewer's amounts show the mint (CHANNELS.md, "Amounts"): a wallet
 * holds proofs of standard amounts (none above STANDARD_PROOF_CAP, so none
 * that few other wallets hold), and a swap into prepared outputs (a
 * channel's funding) spends one proof where one covers it.
 * test/linkability.test.ts measures what this changes ("amounts (b), (c)").
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OutputData } from '@cashu/cashu-ts';
import { MAX_STANDARD_OUTPUTS, STANDARD_PROOF_CAP, ViewerWallet, standardDenominations } from '../src/lib/viewer-wallet.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const POW2 = Array.from({ length: 31 }, (_, i) => 2 ** i);
const sum = (xs: number[]) => xs.reduce((t, x) => t + x, 0);

test('standard amounts: proofs of the cap, the rest in powers of two; a top-up too large for one request raises the cap', () => {
  assert.equal(STANDARD_PROOF_CAP, 64);
  assert.deepEqual(standardDenominations(10, POW2), [8, 2]);
  assert.deepEqual(standardDenominations(200, POW2), [64, 64, 64, 8]);
  assert.deepEqual(standardDenominations(4096, POW2), Array(64).fill(64), 'one 4,096 would be a proof few wallets hold');
  for (const a of [1, 63, 64, 65, 1000, 5000, 10_000, 64_000, 100_000, 1_000_000]) {
    const d = standardDenominations(a, POW2);
    assert.equal(sum(d), a);
    assert.ok(d.length <= MAX_STANDARD_OUTPUTS + 31, `${a}: ${d.length} outputs`);
    if (a <= 64 * MAX_STANDARD_OUTPUTS) assert.ok(Math.max(...d) <= 64, `${a}: nothing above the cap`);
  }
  assert.ok(Math.max(...standardDenominations(100_000, POW2)) === 256, 'raised as little as it takes');
});

test('a top-up and a token received come in standard amounts; a funding swap spends one proof and keeps the rest of the wallet', async (t) => {
  const w = await ViewerWallet.open(MINT).catch(() => undefined);
  if (!w) return t.skip(`needs a mint at ${MINT}`);
  await w.topUp(300);
  const amounts = () => (w as unknown as { proofs: { amount: { toNumber(): number } }[] }).proofs.map((p) => p.amount.toNumber()).sort((a, b) => a - b);
  assert.deepEqual(amounts(), [4, 8, 32, 64, 64, 64, 64]);

  const before = amounts();
  const keyset = w.wallet.getKeyset();
  const outputs = OutputData.createRandomData(18, keyset);
  const got = await w.sendToOutputs(18, outputs);
  assert.equal(sum(got.map((p) => p.amount.toNumber())), 18);
  assert.equal(w.balance, 300 - 18 - 1, 'the funding and one input fee: nothing else left the wallet');
  const after = amounts();
  const gone = before.filter((a) => { const i = after.indexOf(a); if (i < 0) return true; after.splice(i, 1); return false; });
  assert.deepEqual(gone, [32], 'one proof spent: the smallest that covers 18 and its fee');

  const other = await ViewerWallet.open(MINT);
  await other.topUp(200);
  const r = await ViewerWallet.open(MINT);
  const token = await other.withdraw();
  const received = await r.receive(token);
  assert.equal(received, 200 - 1, 'four proofs in, one input fee');
  assert.ok(Math.max(...(r as unknown as { proofs: { amount: { toNumber(): number } }[] }).proofs.map((p) => p.amount.toNumber())) <= 64);
});

test('canSend finds the proofs where the library\'s selection may not (many proofs of 64 and one of exactly the amount)', async (t) => {
  const w = await ViewerWallet.open(MINT).catch(() => undefined);
  if (!w) return t.skip(`needs a mint at ${MINT}`);
  await w.topUp(20_000); // 312 proofs of 64 and one of 32
  for (let i = 0; i < 20; i++) assert.equal(w.canSend(32), true, 'a 64 covers 32 and its fee');
  assert.equal(w.canSend(20_000), false, 'not everything: the input fees come on top');
  assert.equal(w.canSend(20_000 - 32), true);
});
