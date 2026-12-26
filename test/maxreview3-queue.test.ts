/**
 * Review of e40dd47 (MAXREVIEW3.md): locked payments that wait at a key server while its mint has a bad time (src/lib/mint-purse.ts).
 * Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { newSecpKey } from '../src/lib/locked.ts';
import { Cleanup, noMint } from './reviewret-lib.ts';
import { FROM_A_PROXY, front, keyServer, locked, openPurse, type Answer } from './maxreview3-lib.ts';

describe('locked payments that wait at a key server', { skip: noMint, timeout: 120_000 }, () => {
  /** Flushes every 30 s; the mint is `away` for so many minutes. When is the money in, and how often was the mint asked for a swap meanwhile? */
  const outage = async (clean: Cleanup, away: number, instead: (path: string) => Answer | undefined) => {
    const mint = await front(clean);
    const { purse } = await openPurse(clean, mint.url);
    const key = newSecpKey();
    purse.enqueueLocked(await locked(key.pk, 40, 2));
    mint.instead = instead;
    const real = Date.now;
    const t0 = real();
    let asked = 0;
    try {
      for (let m = 0; m <= 60; m += 0.5) {
        if (m === away) (mint.instead = undefined), (asked = mint.swaps);
        Date.now = () => t0 + m * 60_000;
        await purse.flushLocked(key.sk);
        if (purse.balance) return { at: m, asked };
      }
    } finally {
      Date.now = real;
    }
    return { at: undefined, asked };
  };

  it('come in when the mint is back, also when a proxy in front of it said 404 meanwhile', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const r = await outage(clean, 20, () => [404, FROM_A_PROXY]);
    t.diagnostic(`404 for 20 minutes: the money is in at minute ${r.at ?? '(not within the hour)'}`);
    assert.ok(r.at !== undefined && r.at <= 22, 'each is taken for refused by the mint, and put off for 2, 4, 8, 16 … minutes; a payment is taken with ten minutes left on its lock');
  });

  it('are no reason to ask a mint more often that limits swaps', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const r = await outage(clean, 20, (path) => (path === '/v1/swap' ? [429, '{"detail":"Rate limit exceeded."}'] : undefined));
    t.diagnostic(`429 for swaps for 20 minutes, 40 flushes: ${r.asked} swaps sent; the money is in at minute ${r.at ?? '(not within the hour)'}`);
    assert.ok(r.asked <= 45, 'from the fourth 429 on the batch is halved down to single payments: up to 79 swaps for 40 payments instead of one');
    // (A mint that refuses again and again is left alone for three minutes at most.)
    assert.ok(r.at !== undefined && r.at <= 24, 'and each payment is put off for ever longer');
  });

  it('do not hold up a clean stop while the mint’s swaps fail', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const s = await keyServer(clean, mint.url, 4, { flushMs: 3_600_000 });
    const film = await locked(s.key.pk, 4, 2);
    for (const [i, p] of film.entries()) assert.equal(await s.buy(i, p), 200);
    mint.instead = (path) => (path === '/v1/swap' ? [500, 'no'] : undefined);
    const took = async (f: () => Promise<unknown>) => {
      const t0 = performance.now();
      await f();
      return Math.round((performance.now() - t0) / 100) / 10;
    };
    const flushes = [await took(() => s.ks.flush()), await took(() => s.ks.flush()), await took(() => s.ks.flush())];
    const stop = await took(() => s.ks.close());
    t.diagnostic(`4 payments wait; three flushes with a mint whose swaps fail: ${flushes.join(', ')} s; the stop after that: ${stop} s`);
    assert.ok(stop < 20, 'the last flush halves them: 7 swaps for 4 payments, each sent again for 5 s (250 payments: 40 minutes)');
  });
});
