/**
 * Review of 30416cf (MAXREVIEW3.md): services whose disk is full for a moment, just as they write down what the mint
 * gave them (src/tube/release-agent.ts, src/lib/mint-purse.ts, deterministicWallet in src/lib/state-db.ts). Says what
 * should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Wallet, type Proof } from '@cashu/cashu-ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { MintPurse } from '../src/lib/mint-purse.ts';
import { payShare, prepayAgent, splitKeys, type ReleaseTerms } from '../src/lib/release.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { keyReleaseEvent, pubkeyOf } from '../src/tube/nostr.ts';
import { entrustShares, startReleaseAgent } from '../src/tube/release-agent.ts';
import { Cleanup, MINT, newSk, noMint, wallet } from './reviewret-lib.ts';
import { dirFor, front, locked, openPurse } from './maxreview3-lib.ts';

/** The disk of every database here: while it is full, a transaction takes its writes, and its commit fails (as SQLite does). */
const disk = { full: false, failed: 0 };
const atomic = StateDb.prototype.atomic;
StateDb.prototype.atomic = function <R>(this: StateDb, fn: () => R): R {
  return atomic.call(this, () => {
    const r = fn();
    if (disk.full) throw (disk.failed++, new Error('database or disk is full'));
    return r;
  }) as R;
};

/** What these proofs are worth at the mint: the spent ones among them nothing. */
async function worth(proofs: readonly Proof[]) {
  const w = new Wallet(MINT, { unit: 'sat' });
  await w.loadMint();
  const states = proofs.length ? await w.checkProofsStates([...proofs]) : [];
  return proofs.reduce((t, p, i) => t + (states[i]?.state === 'UNSPENT' ? p.amount.toNumber() : 0), 0);
}

describe('a release agent that has sold 60 shares', { skip: noMint, timeout: 60_000 }, () => {
  for (const full of [false, true])
    it(`has its fees for them${full ? ', also when the disk was full as the first half was written' : ' (control)'}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      Object.assign(disk, { full: false, failed: 0 });
      const mint = await front(clean);
      const dir = await dirFor(clean);
      const sk = newSecpKey().sk;
      const log: string[] = [];
      const start = () => startReleaseAgent({ name: 'A', dir, mintUrl: mint.url, sk, fee: 1, flushMs: 3_600_000, ohttp: false, log: (m: string) => void log.push(m) });
      let agent = await start();
      clean.add(() => agent.close());
      const [nostrSk, lock] = [newSk(), newSecpKey()];
      const terms: ReleaseTerms = { contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 1, creatorPubkey: lock.pk, mint: mint.url, unit: 'sat', agents: [{ url: agent.url, pubkey: agent.pubkey, fee: 1 }, { url: 'http://127.0.0.1:9', pubkey: newSecpKey().pk, fee: 1 }] };
      const shares = await splitKeys(Array.from({ length: 60 }, () => randomBytes(16).toString('hex')), 2, 2);
      assert.equal((await entrustShares(agent.url, keyReleaseEvent(terms, nostrSk), shares[0]!, nostrSk)).status, 200);
      const w = await wallet(200);
      const sell = async (from: number) => {
        const purse = await prepayAgent(w, { ...terms, mint: MINT }, terms.agents[0]!, 30);
        for (let i = 0; i < 30; i++) assert.equal((await fetch(`${agent.url}/release/${pubkeyOf(nostrSk)}/${terms.contentId}/share/${from + i}`, { headers: { 'X-Cashu': payShare(purse, terms)! } })).status, 200);
      };
      await sell(0);
      // From the mint's answer to the end of that round.
      mint.after = (path, status) => (path === '/v1/swap' && status === 200 && (disk.full = full), undefined);
      await agent.flush().catch(() => undefined);
      disk.full = false;
      mint.after = undefined;
      const first = agent.purse();
      await sell(30);
      await agent.flush();
      const second = agent.purse();
      await agent.close();
      agent = await start();
      t.diagnostic(`fees of 30 sat, twice; after the first round its purse has ${first} sat (${disk.failed} writes failed), after the second ${second}, after a restart ${agent.purse()}; ${log.filter((x) => /error/.test(x)).at(-1) ?? 'no error'}`);
      assert.equal(disk.failed > 0, full, 'control: the write failed');
      assert.ok(agent.purse() >= 50, 'the mint says that those fees are spent, so they are dropped; what it gave for them is on no record, and the next round marks it as saved');
    });
});

describe('a key server’s purse at one mint', { skip: noMint, timeout: 60_000 }, () => {
  for (const full of [false, true]) {
    it(`gets what it moved to another mint${full ? ', also when the disk was full as that was written' : ' (control)'}`, (t) =>
      purses(t, full, async ({ from, to, b }) => {
        b.after = (path, status) => (path === '/v1/mint/bolt11' && status === 200 && (disk.full = full), undefined);
        const r = await from.moveTo(to, 200).catch((e: Error) => e);
        disk.full = false;
        // (As the key server does every 30 s, but here it earns something first.)
        return `moved 200 to B: ${r instanceof Error ? `failed (${r.message})` : r.state}`;
      }));

    it(`still has a payout that it did not hand out${full ? ', because the disk was full' : ' (control: it hands it out)'}`, (t) =>
      purses(t, full, async ({ from, a }) => {
        a.after = (path, status) => (path === '/v1/swap' && status === 200 && (disk.full = full), undefined);
        const token = await from.payOut(200).catch((e: Error) => e);
        disk.full = false;
        a.after = undefined;
        if (typeof token === 'string') await from.redeem(token, undefined, { income: false }); // (here: taken back, so that both cases compare)
        return `a payout of 200 without a lock (as for a watchtower): ${typeof token === 'string' ? 'handed out, and taken back' : `not handed out (${(token as Error | undefined)?.message})`}`;
      }));
  }

  async function purses(t: import('node:test').TestContext, full: boolean, what: (o: { from: MintPurse; to: MintPurse; a: Awaited<ReturnType<typeof front>>; b: Awaited<ReturnType<typeof front>> }) => Promise<string>) {
    const clean = new Cleanup();
    t.after(clean.run);
    Object.assign(disk, { full: false, failed: 0 });
    const [a, b] = [await front(clean), await front(clean)]; // two mints
    const file = join(await dirFor(clean), 's.db');
    let db = new StateDb(file);
    const [from, to] = [(await openPurse(clean, a.url, { db })).purse, (await openPurse(clean, b.url, { db, primary: false })).purse];
    const key = newSecpKey();
    await from.redeem(await locked(key.pk, 10, 32), key.sk);
    const before = from.balance;
    const said = await what({ from, to, a, b });
    b.after = undefined;
    // The next payments, at both.
    for (const p of [from, to]) await p.redeem(await locked(key.pk, 4, 8), key.sk);
    await MintPurse.resumeMoves([from, to]);
    const then = [await worth(from.purse), await worth(to.purse)];
    await Promise.all([from.idle(), to.idle()]);
    db.close();
    db = new StateDb(file);
    clean.add(() => db.close());
    const again = [(await openPurse(clean, a.url, { db })).purse, (await openPurse(clean, b.url, { db, primary: false })).purse];
    await MintPurse.resumeMoves(again);
    const now = [await worth(again[0]!.purse), await worth(again[1]!.purse)];
    t.diagnostic(`${before} sat at A; ${said}; ${disk.failed} writes failed; 32 sat earned at each; then A and B hold ${then.join(' and ')} good sat, after a restart ${now.join(' and ')} (they say ${again.map((p) => p.balance).join(' and ')})`);
    assert.equal(disk.failed > 0, full, 'control: the write failed');
    assert.ok(now[0]! + now[1]! >= before + 64 - 20, 'what could not be written is on no record, and the next payment marks it as saved: it is never asked for');
  }
});
