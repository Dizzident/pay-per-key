/**
 * REVIEW14: a move between two mints (src/lib/mint-purse.ts) whose melt got no answer, settled right afterwards
 * (`settleMelt`) while the mint is only just coming back. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { newSecpKey } from '../src/lib/locked.ts';
import { MintPurse } from '../src/lib/mint-purse.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { Cleanup, noMint } from './reviewret-lib.ts';
import { FROM_A_PROXY, dirFor, front, locked, openPurse } from './maxreview3-lib.ts';

describe('a melt that got no answer and was not carried out', { skip: noMint, timeout: 90_000 }, () => {
  for (const [title, states] of [
    ['the mint then answers all questions (control)', undefined],
    ['the mint then says UNPAID of the quote, and does not answer about the proofs', [502, FROM_A_PROXY]],
  ] as [string, [number, string] | undefined][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const [a, b] = [await front(clean), await front(clean)];
      const db = new StateDb(join(await dirFor(clean), 's.db'));
      clean.add(() => db.close());
      const [from, to] = [await openPurse(clean, a.url, { db }), await openPurse(clean, b.url, { db, primary: false })];
      const key = newSecpKey();
      await from.purse.redeem(await locked(key.pk, 10, 32), key.sk);
      const before = from.purse.balance;
      a.instead = (path) => (path === '/v1/melt/bolt11' ? [504, FROM_A_PROXY] : path === '/v1/checkstate' ? states : undefined);
      const r = await from.purse.moveTo(to.purse, 200).catch((e: Error) => e);
      a.instead = undefined;
      const settled = (await MintPurse.resumeMoves([from.purse, to.purse])).map((x) => x.state);
      t.diagnostic(`${before} sat at A; the move: ${r instanceof Error ? r.message : r.state}; later: ${settled.join() || 'nothing'}; A holds ${from.purse.balance}, B ${to.purse.balance}`);
      assert.equal(from.purse.balance + to.purse.balance, before, 'the move is written off as failed, and its proofs are in no purse');
    });
});
