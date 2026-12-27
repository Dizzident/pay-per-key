/** REVIEW15: a payment that arrives after an older copy of a purse was put back (MintPurse.redeem, code 11003). Needs PPK_MINT. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet } from '@cashu/cashu-ts';
import { StateDb } from '../src/lib/state-db.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { front, locked, openPurse } from './maxreview3-lib.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, MINT, noMint } from './reviewret-lib.ts';

/** A purse that took `later` payments of 8 since the copy that is opened now. */
async function oldCopy(clean: Cleanup, later: number) {
  const mint = await front(clean);
  const now = await openPurse(clean, mint.url);
  const w = await ViewerWallet.open(mint.url);
  await w.topUp(200);
  const token = async () => (await w.pay(8)).token;
  await now.purse.redeem(await token());
  const db = new StateDb(':memory:');
  clean.add(() => db.close());
  for (const t of ['wallet-seed', 'counter-next', 'counter-saved', 'purse']) for (const [k, v] of now.db.table(t).all()) db.table(t).put(k, v);
  const spent: string[] = [];
  for (let i = 0; i < later; i++) { const t = await token(); spent.push(t); await now.purse.redeem(t); }
  return { mint, token, spent, copy: await openPurse(clean, mint.url, { db }) };
}

for (const fails of [false, true])
  it(`locked payments in the queue of an old copy are not dropped untaken (${fails ? 'one question to the mint fails' : 'control'})`, { skip: noMint, timeout: 60_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { mint, copy } = await oldCopy(clean, 3);
    const lock = newSecpKey();
    const proofs = await locked(lock.pk, 1, 8);
    copy.purse.enqueueLocked(proofs);
    let [refused, asked, failed] = [false, 0, 0];
    mint.after = (path, status) => {
      if (path === '/v1/swap' && status === 400) [refused, asked] = [true, 0];
      // (After the refusal: restore, the states of what was found, then the states of this payment.)
      if (fails && refused && !failed && path === '/v1/checkstate' && ++asked === 2) return failed++, [500, '{"detail":"busy"}'];
      return undefined;
    };
    const before = copy.purse.balance;
    const amount = await copy.purse.flushLocked(lock.sk);
    const [state] = await new Wallet(MINT, { unit: 'sat' }).checkProofsStates(proofs);
    t.diagnostic(`refused ${refused}, failed ${failed}; flush says +${amount}; held ${before} -> ${copy.purse.balance}; still queued ${copy.purse.pendingCount}; the payment at the mint: ${state!.state}; ${copy.log.join(' | ')}`);
    assert.ok(refused, 'control: 11003 was met');
    assert.ok(copy.purse.pendingCount === 1 || state!.state === 'SPENT', 'dropped from the queue as redeemed, and it was not');
  });

it('a token that was spent before pays nothing at an old copy', { skip: noMint, timeout: 60_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const { spent, copy } = await oldCopy(clean, 3);
  const got = await copy.purse.redeem(spent[2]!).then((n) => `taken for ${n}`, (e: Error & { code?: number }) => `refused: ${e.code} ${e.message}`);
  t.diagnostic(got);
  assert.match(got, /^refused/);
});
