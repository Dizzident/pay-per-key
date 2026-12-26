/**
 * Review of 9a5e633 (MAXREVIEW3.md): a move from one mint to another (`overflow: 'move'`) of which only the last answer is
 * lost (src/lib/mint-purse.ts, finishMove). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { newSecpKey } from '../src/lib/locked.ts';
import { MintPurse } from '../src/lib/mint-purse.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { Cleanup, noMint } from './reviewret-lib.ts';
import { FROM_A_PROXY, dirFor, front, locked, openPurse } from './maxreview3-lib.ts';

describe('money moved from one mint to another', { skip: noMint, timeout: 90_000 }, () => {
  for (const [title, lost] of [['arrives (control)', false], ['arrives, also when the answer with the new ecash is lost', true]] as [string, boolean][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const [a, b] = [await front(clean), await front(clean)]; // two mints
      const file = join(await dirFor(clean), 's.db');
      let db = new StateDb(file);
      const [from, to] = [await openPurse(clean, a.url, { db }), await openPurse(clean, b.url, { db, primary: false })];
      const key = newSecpKey();
      await from.purse.redeem(await locked(key.pk, 10, 32), key.sk);
      const [before, more] = [from.purse.balance, await locked(key.pk, 4, 8)];
      // The mint issues the ecash; the line to it is down for some seconds just then.
      if (lost) b.after = (path) => (path === '/v1/mint/bolt11' ? [502, FROM_A_PROXY] : undefined);
      const r = await from.purse.moveTo(to.purse, 200).catch((e: Error) => e);
      b.after = undefined;
      const said = r instanceof Error ? `failed (${r.message})` : r.state;
      // As the key server does every 30 s; then it takes the next payment there; then it is started again.
      const settled = (await MintPurse.resumeMoves([from.purse, to.purse])).map((x) => x.state);
      await to.purse.redeem(more, key.sk);
      const then = [from.purse.balance, to.purse.balance];
      await Promise.all([from.purse.idle(), to.purse.idle()]);
      db.close();
      db = new StateDb(file);
      clean.add(() => db.close());
      const again = [(await openPurse(clean, a.url, { db })).purse.balance, (await openPurse(clean, b.url, { db, primary: false })).purse.balance];
      t.diagnostic(`${before} sat at A; moved 200 to B: ${said}${settled.length ? `, then ${settled.join()}` : ''}; then 32 sat were earned at B; A and B hold ${then.join(' and ')} sat, after a restart ${again.join(' and ')}`);
      assert.ok(again[0]! + again[1]! >= before + 32 - 15, 'the quote says ISSUED, which is taken for “recovered at start-up” although there was no start; the next payment marks the lost ecash as saved, and it is never asked for');
    });
});
