/** A program's wallet settles what a lost answer left open by itself, with no payment to come. Needs a test mint (PPK_MINT). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileWallet } from '../src/lib/file-store.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, noMint, sleep, until } from './reviewret-lib.ts';
import { dirFor, front, FROM_A_PROXY, type Answer } from './maxreview3-lib.ts';

describe('a program’s wallet, after an answer of the mint was lost', { skip: noMint, timeout: 60_000 }, () => {
  for (const busy of [false, true])
    it(`counts all its money again once the mint is back${busy ? ', also if it was used again just before the first look' : ''}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const store = await fileWallet(join(await dirFor(clean), 'wallet.json'));
      clean.add(() => store.close());
      const w = await ViewerWallet.open(mint.url, { store });
      await w.topUp(256);
      const away: Answer = [503, FROM_A_PROXY];
      let lost = false;
      mint.instead = () => (lost ? away : undefined);
      mint.after = (path) => (path === '/v1/swap' ? ((lost = true), away) : undefined);
      await assert.rejects(w.pay(3), 'control: the answer was lost');
      const before = w.balance;
      if (busy) for (let i = 0; i < 3; i++) await sleep(900), await w.add([]);
      mint.instead = mint.after = undefined;
      await until(() => w.balance > 240, 25_000);
      t.diagnostic(`256 sat; ${before} counted after the lost answer, ${w.balance} once the mint was back`);
      assert.ok(before < 240 && w.balance > 240);
    });
});
