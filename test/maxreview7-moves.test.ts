/**
 * Review of the fixes after 47e5479 (MAXREVIEW3.md): auditors go on with a move that was left half done at every round
 * (src/tube/endowment.ts, finishMoves). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Cleanup, noMint } from './reviewret-lib.ts';
import { front } from './maxreview3-lib.ts';
import { endowed } from './maxreview6-lib.ts';

describe('an auditor whose move was cut off after the first of three payments', { skip: noMint, timeout: 60_000 }, () => {
  for (const [title, alone] of [['finishes it and is done (control)', false], ['does not ask the mint more and more while the other auditors are away', true]] as [string, boolean][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const b = await endowed(clean, mint.url, 3);
      let [swaps, restores] = [0, 0];
      mint.instead = (path) => {
        restores++; // (whatever it is asked)
        return path === '/v1/swap' && ++swaps === 2 ? [429, '{"detail":"Rate limit exceeded."}'] : undefined;
      };
      await b.lose();
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      await b.round();
      if (alone) await b.othersLeave();
      // Rounds as the service makes them, one every five seconds: ten minutes of them.
      const asked: number[] = [];
      for (let i = 0; i < 120; i++) {
        t.mock.timers.tick(5_000);
        restores = 0;
        await b.round();
        asked.push(restores);
      }
      t.mock.timers.reset();
      const signed = await b.signed();
      t.diagnostic(`moved: ${(await b.now()).held} of 3 payments are known to the new host; questions to the mint in the last round after 1, 4, 7 and 10 minutes: ${[11, 47, 83, 119].map((i) => asked[i]).join(', ')}; in the last five minutes: ${asked.slice(-60).reduce((x, y) => x + y, 0)}; signed proposals kept: ${signed}`);
      assert.ok(Math.max(...asked.slice(24)) <= 5 && asked.slice(-60).reduce((x, y) => x + y, 0) <= 30 && signed <= 5, 'each round signs a new proposal for the same payment and keeps it until the payment’s time is over, and every one kept is asked about at every round');
    });
});
