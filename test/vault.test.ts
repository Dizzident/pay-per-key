import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { isMnemonic, kvCounters, newMnemonic, restoreFromSeed, seedOptions, type Kv } from '../src/lib/seed-wallet.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const memKv = (): Kv => {
  const m = new Map<string, string>();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
};

test('a wallet rebuilt from its 12 words gets back what it had, and not what it gave away', async (t) => {
  const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
  if (!up) return t.skip(`no mint at ${MINT}`);
  const words = newMnemonic();
  assert.ok(isMnemonic(words) && words.split(' ').length === 12);
  assert.ok(!isMnemonic('abandon '.repeat(12).trim()), 'the checksum catches a mistyped backup');

  const kv = memKv();
  const a = await ViewerWallet.open(MINT, { walletOptions: seedOptions(words, kvCounters(kv, 'c:')) });
  await a.topUp(100);
  const gift = await a.withdraw(30);
  const other = await ViewerWallet.open(MINT);
  await other.receive(gift); // spent by someone else: gone for good
  const pocket = await a.withdraw(20); // handed over but never redeemed: still ours
  const kept = a.balance;
  assert.ok(kept > 0 && kept <= 50);

  // The device is lost: only the words remain.
  const kv2 = memKv();
  const counters = kvCounters(kv2, 'c:');
  const b = await ViewerWallet.open(MINT, { walletOptions: seedOptions(` ${words.toUpperCase()} `, counters) });
  const found = await restoreFromSeed(b.wallet, counters, 'sat');
  await b.add(found);
  const total = found.reduce((s, p) => s + p.amount.toNumber(), 0);
  assert.equal(total, kept + 20, `restored ${total}: the balance (${kept}) plus the unredeemed 20, not the 30 given away`);

  // New secrets after a restore never collide with old ones.
  const n = b.balance;
  await b.withdraw(5);
  assert.ok(b.balance <= n - 5);
  void pocket;
});
