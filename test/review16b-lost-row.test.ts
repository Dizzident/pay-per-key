/**
 * REVIEW16, second look: a crash with a move's melt sent and a payment's swap under way after it; the source mint does not
 * answer /v1/restore at the start after it, nor when the move is looked at. Needs PPK_MINT and a second mint.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { StateDb } from '../src/lib/state-db.ts';
import { MintPurse } from '../src/lib/mint-purse.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { FROM_A_PROXY, front, locked, openPurse } from './maxreview3-lib.ts';
import { Cleanup, noMint, sleep, until } from './reviewret-lib.ts';

for (const fails of [false, true])
  it(`the payment under way is recovered (${fails ? 'restore fails for a while' : 'control'})`, { skip: noMint, timeout: 55_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const B = process.env.PPK_MINT_B ?? 'http://127.0.0.1:3339';
    const a = await front(clean);
    const db = new StateDb(':memory:');
    clean.add(() => db.close());
    const [from, to] = [await openPurse(clean, a.url, { db }), await openPurse(clean, B, { db, primary: false })];
    const key = newSecpKey();
    await from.purse.redeem(await locked(key.pk, 10, 32), key.sk);
    const w = await ViewerWallet.open(a.url);
    await w.topUp(100);
    const token = (await w.pay(64)).token;
    // What the disk holds at the crash: the melt is sent (paid), the swap after it is done, and neither answer came.
    const disk = new StateDb(':memory:');
    clean.add(() => disk.close());
    const tables = ['wallet-seed', 'counter-next', 'counter-saved', 'counter-lost', 'purse', 'moves'];
    let sent = false;
    let taken = false;
    a.after = async (path) => {
      if (path === '/v1/melt/bolt11' && !sent) {
        sent = true;
        await sleep(6000);
        return [504, FROM_A_PROXY];
      }
      if (path === '/v1/swap' && sent && !taken) {
        taken = true;
        for (const x of [...tables, ...tables.map((y) => `mint:${to.purse.id}:${y}`)]) for (const [k, v] of db.table(x).all()) disk.table(x).put(k, v);
      }
      return undefined;
    };
    void from.purse.moveTo(to.purse, 200, { waitMs: 200 }).catch(() => undefined);
    assert.ok(await until(() => sent, 10_000), 'control: melt sent');
    await from.purse.redeem(token);
    assert.ok(taken);
    a.after = undefined;
    a.instead = (path) => (fails && path === '/v1/restore' ? [500, '{"detail":"internal error","code":0}'] : undefined);
    const again = await openPurse(clean, a.url, { db: disk });
    const lost = () => JSON.stringify(disk.table<{ start: number; count: number }>('counter-lost').all().map(([k, x]) => `${k.slice(-6)}+${x.count}`));
    const [held, row1] = [again.purse.balance, lost()];
    const to2 = await openPurse(clean, B, { db: disk, primary: false });
    await MintPurse.resumeMoves([again.purse, to2.purse]);
    const row2 = lost();
    a.instead = undefined;
    const real = Date.now;
    clean.add(() => void (Date.now = real));
    for (let i = 1; i <= 4; i++) (Date.now = () => real() + i * 3_700_000), await again.purse.recoverLost();
    t.diagnostic(`at the start ${held}, lost rows ${row1}; after the move was looked at ${row2}; in the end ${again.purse.balance}, B ${to2.purse.balance}`);
    // (320 less fees, less 200 and its fee, plus 64)
    assert.ok(again.purse.balance >= 170, 'the 64 sat of a payment that the mint carried out are never asked for again');
  });
