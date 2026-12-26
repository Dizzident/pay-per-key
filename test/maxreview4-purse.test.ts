/**
 * Review of 9e54bbf (MAXREVIEW3.md): a purse of many small proofs is put in order before it pays (src/lib/mint-purse.ts,
 * tidy). Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Wallet, serializeProofs } from '@cashu/cashu-ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { Cleanup, MINT, noMint, wallet } from './reviewret-lib.ts';
import { dirFor, front, locked, openPurse } from './maxreview3-lib.ts';

/** What `n` sales leave of which each brought 1 sat after the mint’s fee. */
async function smallProofs(db: StateDb, n: number) {
  const cw = new Wallet(MINT, { unit: 'sat' });
  await cw.loadMint();
  const w = await wallet(n + Math.ceil(n / 5) + 50);
  for (let left = n; left > 0; left -= 500) {
    const k = Math.min(500, left);
    const got = await cw.ops.receive((await w.pay(k)).token).asRandom(Array.from({ length: k }, () => 1)).run();
    db.atomic(() => serializeProofs(got).forEach((v, i) => db.table<string>('purse').put(got[i]!.secret, v)));
  }
}

describe('a purse of 600 small payments, whose program is killed while it pays out', { skip: noMint, timeout: 90_000 }, () => {
  for (const [title, nth] of [['pays out after the next start (control: killed while it made the token)', 2], ['pays out after the next start (killed while it put small proofs together)', 1]] as [string, number][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const dir = await dirFor(clean);
      const db = new StateDb(join(dir, 's.db'));
      clean.add(() => db.close());
      await smallProofs(db, 600);
      const { purse } = await openPurse(clean, mint.url, { db });
      assert.equal(purse.balance, 600, 'control');
      // The mint has carried out the swap, and its answer is on the way: what is on the disk now is what the next start finds.
      let swaps = 0;
      let killed!: () => void;
      const dead = new Promise<void>((r) => (killed = r));
      let let_go!: () => void;
      const held = new Promise<void>((r) => (let_go = r));
      clean.add(() => let_go());
      mint.after = async (path, status) => {
        if (path !== '/v1/swap' || status !== 200 || ++swaps !== nth) return undefined;
        for (const x of ['', '-wal']) if (existsSync(join(dir, 's.db' + x))) copyFileSync(join(dir, 's.db' + x), join(dir, 'next.db' + x));
        killed();
        await held;
        return undefined;
      };
      void purse.payOut(100).catch(() => undefined);
      await dead;
      mint.after = undefined;
      const next = new StateDb(join(dir, 'next.db'));
      clean.add(() => next.close());
      const { purse: again, log } = await openPurse(clean, mint.url, { db: next });
      const r: string[] = [];
      for (let i = 0; i < 4 && !r.includes('paid'); i++) r.push(await again.payOut(100).then((x) => (x ? 'paid' : 'not enough'), (e: Error) => `failed: ${e.message}`));
      t.diagnostic(`killed during swap ${nth}; at the next start: ${log.at(-1) ?? 'nothing to recover'}; the purse says it holds ${again.balance} sat in ${again.purse.length} proofs; pay out 100 sat: ${r.join(', then ')}`);
      assert.ok(r.includes('paid'), 'the 250 smallest are spent and still in the purse: they are the first to be put together each time, and nothing takes them out');
    });
});

describe('a program whose disk is full for 40 minutes', { skip: noMint, timeout: 60_000 }, () => {
  it('redeems its locked payments soon after there is room again', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { purse, log } = await openPurse(clean, MINT);
    const key = newSecpKey();
    purse.enqueueLocked(await locked(key.pk, 40, 4, 6 * 3600));
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const round = async () => (await purse.flushLocked(key.sk).catch(() => 0), t.mock.timers.tick(65_000));
    // What SQLite says then, to whatever is to be written: here before anything is sent to the mint.
    const atomic = StateDb.prototype.atomic;
    clean.add(() => void (StateDb.prototype.atomic = atomic));
    StateDb.prototype.atomic = () => {
      throw Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 });
    };
    for (let i = 0; i < 37; i++) await round();
    StateDb.prototype.atomic = atomic;
    let rounds = 0;
    for (; rounds < 60 && !purse.balance; rounds++) await round();
    t.diagnostic(`40 locked payments of 4 sat; the disk was full for 40 minutes; then it took ${Math.round((rounds * 65) / 60)} minutes until they were in (${purse.balance} sat); ${log.find((x) => /full/.test(x))}`);
    assert.ok(rounds <= 3, 'a fault of our own is taken for one of each payment: put off for longer each time, a day at most, while their locks run out (an hour, and ten minutes are enough to be taken)');
  });
});
