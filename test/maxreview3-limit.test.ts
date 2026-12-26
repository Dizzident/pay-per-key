/**
 * Review of e40dd47 (MAXREVIEW3.md): a mint that limits how often it is asked, as Nutshell does unless told otherwise (src/lib/keyserver.ts, src/lib/mint-purse.ts).
 * Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Amount, getEncodedToken } from '@cashu/cashu-ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { MintPurse } from '../src/lib/mint-purse.ts';
import { Cleanup, noMint, sleep } from './reviewret-lib.ts';
import { front, keyServer, locked } from './maxreview3-lib.ts';

describe('a key server at a mint with Nutshell’s own rate limit', { skip: noMint, timeout: 150_000 }, () => {
  for (const [title, junk] of [['has income for longer than the first ten minutes', 0], ['has it also while a stranger sends made-up tokens', 12]] as [string, number][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const s = await keyServer(clean, mint.url, 60);
      const film = await locked(s.key.pk, 60, 4, 3 * 3600);
      const id = film[0]!.id;
      // cashu/mint/limit.py of Nutshell 0.22.1, on unless switched off: 20 swaps a minute for an address, "fixed window with
      // elastic expiry". Each swap, refused or not, starts the minute anew: only a whole minute without any sets it back.
      let [n, until] = [0, 0];
      mint.instead = (path) => {
        if (path !== '/v1/swap') return undefined;
        const now = Date.now();
        if (now >= until) n = 0;
        until = now + 60_000;
        return ++n > 20 ? [429, '{"detail":"Rate limit exceeded."}'] : undefined;
      };
      await s.ks.close(); // (it was only needed for its key; the one below has the test's clock)
      // Half an hour passes here in seconds: each flush is waited for, or the next tick would find it still running, and skip one.
      const flushLocked = MintPurse.prototype.flushLocked;
      let running = 0;
      t.after(() => void (MintPurse.prototype.flushLocked = flushLocked));
      MintPurse.prototype.flushLocked = async function (this: MintPurse, ...a: Parameters<typeof flushLocked>) {
        running++;
        return flushLocked.apply(this, a).finally(() => running--);
      };
      t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
      const k = await keyServer(clean, mint.url, 60, { sk: s.key.sk });
      /** A token of nobody's: only the mint can tell. */
      const madeUp = () => k.buy(0, { id, amount: Amount.from(4), secret: randomBytes(32).toString('hex'), C: newSecpKey().pk } as Parameters<typeof getEncodedToken>[0]['proofs'][number]);
      const at: number[] = [];
      let [sold, taken] = [0, 0];
      // One key every 30 seconds for half an hour (less than one viewer buys), with the key server's usual settings.
      for (let i = 0; i < 60; i++) {
        if ((await k.buy(i, film[i]!)) === 200) sold++;
        for (let j = 0; j < junk; j++) if ((await madeUp()) === 200) taken++;
        t.mock.timers.tick(30_000);
        for (let idle = 0; idle < 2; ) (await sleep(5), (idle = mint.open || running ? 0 : idle + 1));
        if (i % 20 === 19) at.push(k.ks.purse());
      }
      t.diagnostic(`${sold} keys sold for 4 sat each in half an hour${junk ? `, and ${junk} made-up tokens every 30 s` : ''}; in the purse after every ten minutes: ${at.join(', ')} sat (180 at the end if each came in by itself); swaps sent ${mint.swaps}, turned away ${mint.turnedAway}`);
      assert.deepEqual([sold, taken], [60, 0], 'control: locked payments are taken without the mint, and made-up tokens are not');
      assert.ok(k.ks.purse() >= 140, 'after 20 swaps the mint turns every one away, and each new try, sooner than a minute after the last, keeps it so: nothing is redeemed any more');
    });
});
