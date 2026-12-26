/** A program's wallet settles what a lost answer left open by itself, with no payment to come. Needs a test mint (PPK_MINT). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileWallet } from '../src/lib/file-store.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, MINT, noMint, sleep, until } from './reviewret-lib.ts';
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

describe('a program that was paused so long that another took its wallet over', { skip: noMint, timeout: 60_000 }, () => {
  it('writes neither the wallet nor its channels over what the other has written', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await dirFor(clean);
    const path = join(dir, 'wallet.json');
    const paused = await fileWallet(path);
    clean.add(() => paused.close());
    const channels = paused.beside(join(dir, 'channels.json'));
    paused.entries!.set('x:1', 'before');
    await channels.save('["before"]');
    const w = await ViewerWallet.open(MINT, { store: paused });
    await w.topUp(64);
    // What another finds after 30 s: a lease that was not renewed.
    const db = new StateDb(`${path}.db`);
    const row = db.table<{ renewed: number }>('lease');
    row.put('wallet', { ...row.get('wallet')!, renewed: 0 });
    db.close();
    const other = await fileWallet(path);
    clean.add(() => other.close());
    other.entries!.set('x:1', 'after');
    await other.beside(join(dir, 'channels.json')).save('["after"]');
    // It goes on.
    await assert.rejects(w.pay(3), /taken over/, 'it says why, not that the disk is full');
    await assert.rejects(async () => channels.save('["before"]'), /taken over/);
    assert.throws(() => paused.entries!.set('x:1', 'before'), /taken over/);
    assert.throws(() => paused.entries!.together!(() => paused.entries!.remove('x:1')), /taken over/);
    assert.equal(other.entries!.get('x:1'), 'after');
    assert.equal(await channels.load(), '["after"]');
  });
});
