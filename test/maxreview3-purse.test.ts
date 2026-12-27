/**
 * Review of e40dd47 (MAXREVIEW3.md): a purse of many small proofs, and an answer that says nothing about the swap (src/lib/mint-purse.ts, src/lib/state-db.ts).
 * Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Wallet, serializeProofs } from '@cashu/cashu-ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { Cleanup, MINT, noMint, wallet } from './reviewret-lib.ts';
import { dirFor, front, locked, openPurse } from './maxreview3-lib.ts';

/** What `n` sales leave of which each brought 1 sat after the mint's fee, in the purse of `url`. */
async function smallProofs(db: StateDb, n: number, table = 'purse') {
  const cw = new Wallet(MINT, { unit: 'sat' });
  await cw.loadMint();
  const w = await wallet(n + Math.ceil(n / 5) + 50);
  for (let left = n; left > 0; left -= 500) {
    const k = Math.min(500, left);
    const got = await cw.ops.receive((await w.pay(k)).token).asRandom(Array.from({ length: k }, () => 1)).run();
    db.atomic(() => serializeProofs(got).forEach((v, i) => db.table<string>(table).put(got[i]!.secret, v)));
  }
}

describe('a purse full of small payments', { skip: noMint, timeout: 300_000 }, () => {
  it('can pay out a commission or a fee', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const db = new StateDb(join(await dirFor(clean), 's.db'));
    clean.add(() => db.close());
    await smallProofs(db, 1200);
    const { purse } = await openPurse(clean, MINT, { db });
    assert.equal(purse.balance, 1200, 'control');
    const r: string[] = [];
    for (let i = 0; i < 2 && !r.includes('paid'); i++) r.push(await purse.payOut(950).then((x) => (x ? 'paid' : 'not enough'), (e: Error) => `failed: ${e.message}`));
    t.diagnostic(`a purse of 1,200 proofs of 1 sat; pay out 950 sat: ${r.join(', then ')}`);
    assert.ok(r.includes('paid'), 'more than 1000 proofs in one swap: refused each time (a site asks for all it is owed, so its claim never succeeds again)');
  });

  it('can be moved to another mint, as a key server does when one mint holds its limit', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const db = new StateDb(join(await dirFor(clean), 's.db'));
    clean.add(() => db.close());
    await smallProofs(db, 1500);
    const { purse } = await openPurse(clean, MINT, { db });
    const { purse: other } = await openPurse(clean, (await front(clean)).url, { db, primary: false });
    assert.equal(purse.balance, 1500, 'control');
    const small = await purse.moveTo(other, 200);
    assert.equal(small.state, 'moved', `control: ${small.detail}`);
    const r: string[] = [];
    for (let i = 0; i < 2 && !r.includes('moved'); i++) r.push(await purse.moveTo(other, 950).then((x) => `${x.state}${x.detail ? ` (${x.detail})` : ''}`));
    t.diagnostic(`a purse of 1,500 proofs of 1 sat; move 200 sat: ${small.state}; then 950: ${r.join(', then ')}`);
    assert.ok(r.includes('moved'), 'more than 1000 proofs in one payment: refused each time, so the mint stays full, and the key server takes no more payments there');
  });
});

describe('a swap that the mint carried out, and then answered with a fault of its own', { skip: noMint, timeout: 60_000 }, () => {
  it('is not taken for refused: the money is asked for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const { purse, log } = await openPurse(clean, mint.url);
    const key = newSecpKey();
    let once = true;
    // Nutshell answers any exception with 400 and code 0. After the swap itself I found only one: its database connection lost during the commit.
    mint.after = (path, status) => (path === '/v1/swap' && status === 200 && once ? ((once = false), [400, '{"detail":"connection was closed in the middle of operation","code":0}']) : undefined);
    purse.enqueueLocked(await locked(key.pk, 40, 1));
    const got = await purse.flushLocked(key.sk);
    for (let i = 0; i < 3; i++) (purse.enqueueLocked(await locked(key.pk, 10, 1)), await purse.flushLocked(key.sk), await purse.recoverLost());
    t.diagnostic(`40 payments of 1 sat: the flush brought ${got}; three more of 10 later the purse holds ${purse.balance} sat, ${purse.pendingCount} payments are queued; ${log.filter((x) => /error/.test(x)).at(-1)}`);
    assert.ok(purse.balance >= 36 + 27, 'the mint has given 36 sat for them, and nobody asks for those');
  });
});
