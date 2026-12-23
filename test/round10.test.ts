/**
 * Round 10 (audit round 9 check: F1, F1b, F2; test/audit-round9.test.ts
 * has the auditor's). "Restore from words" (ViewerWallet.restoreFromWords,
 * the vault's restore since round 10) rebuilds only what the words derive:
 * - a proof the words derive, spent by the other device since, is dropped
 *   (what the old clearing of the store was for);
 * - a top-up left unfinished keeps its record through the restore, and
 *   "Take it back" then claims it. On f31c5fc the vault's restore cleared
 *   the store, the record with it: the paid quote was forgotten.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Proof } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { kvCounters, newMnemonic, restoreFromSeed, seedOptions } from '../src/lib/seed-wallet.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

const kv = () => {
  const m = new Map<string, string>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v) };
};
const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : String(input));
const methodOf = (input: RequestInfo | URL, init?: RequestInit) => (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
const proofsOf = (w: ViewerWallet) => (w as unknown as { proofs: Proof[] }).proofs;

describe('round 10: "Restore from words" (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('drops a proof the words derive that the other device spent, and keeps a top-up left unfinished', { timeout: 120_000 }, async () => {
    const words = newMnemonic();
    const one = await ViewerWallet.open(MINT, { store: new Quota().store(), walletOptions: seedOptions(words, kvCounters(kv(), 'vault:counter:')) });
    await one.topUp(100);
    const c2 = kvCounters(kv(), 'vault:counter:');
    const store = new Quota().store();
    const open = () => ViewerWallet.open(MINT, { store, walletOptions: seedOptions(words, c2) });
    const two = await open();
    await two.add(await restoreFromSeed(two.wallet, c2, 'sat'));
    assert.equal(two.balance, 100);
    // The other device spends what both hold (a payment out: a token it keeps).
    await one.pay(40);
    // This device's top-up never reaches the mint, nor its restore: its record is left, its quote paid.
    const native = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input);
      if (methodOf(input, init) === 'POST' && (url.endsWith('/v1/mint/bolt11') || url.endsWith('/v1/restore'))) throw new TypeError('the network failed');
      return native(input, init);
    }) as typeof fetch;
    try {
      await two.topUp(64).catch(() => undefined);
    } finally {
      globalThis.fetch = native;
    }
    two.pageGone();
    // "Restore from words", as the vault does it now: open on the same store, then restoreFromWords.
    const restored = await open();
    const found = await restored.restoreFromWords(c2);
    const states = await restored.wallet.checkProofsStates(proofsOf(restored));
    assert.deepEqual(
      { spentListed: states.filter((x) => x.state !== 'UNSPENT').length, balance: restored.balance, setAside: restored.interruptedBalance },
      { spentListed: 0, balance: found, setAside: 64 },
      'only unspent proofs listed; the top-up left unfinished still set aside',
    );
    assert.equal(await restored.takeBackInterrupted(), 64, '"Take it back" claims the paid quote');
    assert.equal(restored.balance, found + 64);
  });
});
