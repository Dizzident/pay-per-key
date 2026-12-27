/** REVIEW13: a program (a site, say) that is started at another mint than before: each mint's ecash has files of its own (filesAt). Needs a test mint (PPK_MINT). */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileWallet, filesAt } from '../src/lib/file-store.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, noMint } from './reviewret-lib.ts';
import { ownMint } from './review12-lib.ts';

it('ecash of the mint before is not counted, nor paid out, as ecash of this one', { skip: noMint, timeout: 60_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const [a, b] = [await ownMint(clean, 1), await ownMint(clean, 2)];
  const dir = await mkdtemp(join(tmpdir(), 'ppk-review13-'));
  clean.add(() => rm(dir, { recursive: true, force: true }));
  const at = async <T>(mint: string, use: (w: ViewerWallet) => Promise<T>) => {
    const store = await fileWallet((await filesAt(join(dir, 'wallet.json'), mint)).of(join(dir, 'wallet.json')));
    try {
      return await use(await ViewerWallet.open(mint, { store }));
    } finally {
      store.close();
    }
  };
  await at(a.url, (w) => w.topUp(50));
  await at(b.url, async (w) => {
    t.diagnostic(`at the second mint it says that it holds ${w.balance} sat`);
    await w.topUp(20);
    const paid = await w.pay(10).then(() => 'paid', (e: Error) => e.message);
    t.diagnostic(`10 of the 20 sat put in here: ${paid}`);
    assert.equal(paid, 'paid', 'its own money at this mint cannot be used');
  });
  await at(a.url, async (w) => assert.equal(w.balance, 50, 'and what it holds at the first is there when it is back'));
});
