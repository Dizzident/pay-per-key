/**
 * Review 55: the vault's wallet (src/web/vault/vault.ts, a ViewerWallet on
 * NUT-13 secrets from 12 words, src/lib/seed-wallet.ts). Needs a test mint:
 * PPK_MINT (default http://127.0.0.1:3338). Fails on the current code for the
 * reason in its name, after checking its preconditions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { kvCounters, newMnemonic, restoreFromSeed, seedOptions, type Kv } from '../src/lib/seed-wallet.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const memKv = (): Kv => {
  const m = new Map<string, string>();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
};
const sum = (ps: { amount: { toNumber(): number } }[]) => ps.reduce((s, p) => s + p.amount.toNumber(), 0);
/** What a new device finds from the words alone. */
async function restored(words: string) {
  const counters = kvCounters(memKv(), 'c:');
  const b = await ViewerWallet.open(MINT, { walletOptions: seedOptions(words, counters) });
  return sum(await restoreFromSeed(b.wallet, counters, 'sat'));
}

test('review55 V1: one deposit the mint refuses (which any site that opens the vault may send, unasked) puts later money out of reach of the 12 words', { timeout: 120_000 }, async () => {
  const words = newMnemonic();
  const kv = memKv();
  const vault = await ViewerWallet.open(MINT, { walletOptions: seedOptions(words, kvCounters(kv, 'c:')) });
  await vault.topUp(40);
  assert.equal(await restored(words), vault.balance, 'control: the words give back the whole balance');
  // A site hands the vault, as a `deposit`, a 32,000 sat token that is already spent (vault.ts:227 takes any, with no prompt).
  const other = await ViewerWallet.open(MINT);
  await other.topUp(32_000);
  const spent = await other.withdraw(32_000);
  await (await ViewerWallet.open(MINT)).receive(spent);
  await assert.rejects(vault.receive(spent), /spent/, 'the mint refuses it');
  const burnt = Number(kv.get(`c:${vault.wallet.keysetId}`));
  // Later, the vault receives money as usual.
  await vault.topUp(100);
  const found = await restored(words);
  assert.equal(found, vault.balance, `the words should give back the whole balance (${vault.balance} sat); they give back ${found} sat: the refused deposit moved the counter to ${burnt}, past restore's three empty batches of 100`);
});
