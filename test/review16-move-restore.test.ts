/** REVIEW16: a paid move between mints whose source mint answers no /v1/restore any more. Needs PPK_MINT and a second mint. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { newSecpKey } from '../src/lib/locked.ts';
import { MintPurse } from '../src/lib/mint-purse.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { Cleanup, noMint, sleep } from './reviewret-lib.ts';
import { FROM_A_PROXY, dirFor, front, locked, openPurse } from './maxreview3-lib.ts';

for (const fails of [false, true])
  it(`what was paid for is minted at the other mint (${fails ? 'restore fails at the first' : 'control'})`, { skip: noMint, timeout: 55_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const a = await front(clean);
    const db = new StateDb(join(await dirFor(clean), 's.db'));
    clean.add(() => db.close());
    const [from, to] = [await openPurse(clean, a.url, { db }), await openPurse(clean, process.env.PPK_MINT_B ?? 'http://127.0.0.1:3339', { db, primary: false })];
    const key = newSecpKey();
    await from.purse.redeem(await locked(key.pk, 10, 32), key.sk);
    let failed = 0;
    a.after = (path) => (path === '/v1/melt/bolt11' ? [504, FROM_A_PROXY] : undefined);
    a.instead = (path) => (fails && path === '/v1/restore' ? (failed++, [500, '{"detail":"internal error","code":0}']) : undefined);
    const r = await from.purse.moveTo(to.purse, 200).catch((e: Error) => e);
    a.after = undefined;
    for (let i = 0; i < 8 && !(to.purse.balance > 0); i++) (await MintPurse.resumeMoves([from.purse, to.purse]), await sleep(700));
    t.diagnostic(`${r instanceof Error ? r.message : r.state}; restore failed ${failed}; A holds ${from.purse.balance}, B ${to.purse.balance}`);
    assert.equal(to.purse.balance, 200, 'paid, and never minted: 200 sat wait for a few sat of change');
  });
