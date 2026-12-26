/**
 * A seeder's and a search node's own wallet is on disk: what they earned is still theirs after a restart, and after a
 * crash while the disk was full. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { newSecpKey } from '../src/lib/locked.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { RelayPool } from '../src/tube/nostr.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { Cleanup, host, makeVideo, newSk, noMint, until } from './reviewret-lib.ts';
import { dirFor, front } from './maxreview3-lib.ts';

/** While full, every write is refused as its transaction commits. */
const disk = { full: false };
const atomic = StateDb.prototype.atomic;
StateDb.prototype.atomic = function <R>(this: StateDb, fn: () => R): R {
  return atomic.call(this, () => {
    const r = fn();
    if (disk.full) throw new Error('database or disk is full');
    return r;
  }) as R;
};

describe('a seeder with a wallet of its own', { skip: noMint, timeout: 60_000 }, () => {
  for (const crash of [false, true])
    it(crash ? 'has what it was paid while its disk was full, though it crashed before it could write that' : 'still has its earnings after a restart', async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      t.after(() => void (disk.full = false));
      const mint = await front(clean);
      const video = makeVideo({ segments: 3 });
      const free = await host([video]);
      clean.add(free.close);
      const dir = await dirFor(clean);
      const [nostrSk, channelSk] = [newSk(), newSecpKey().sk];
      const start = async (at: string) => {
        const s = await startSeeder({ name: 'H', dir: join(dir, at), nostrSk, channelSk, mintUrl: mint.url, price: 20, relays: new RelayPool([]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000, ohttp: false });
        let open = true;
        const close = async () => void (open && ((open = false), await s.close()));
        clean.add(close);
        return { s, close };
      };
      const first = await start('a');
      await first.s.seed(video.manifestSha256, [free.url]);
      const w = await ViewerWallet.open(mint.url);
      await w.topUp(100);
      const { token } = await w.pay(20);
      if (crash) mint.after = (path) => void (path === '/v1/swap' && (disk.full = true));
      const seg = [...video.blobs.keys()].find((k) => k !== video.manifestSha256)!;
      const res = await fetch(`${first.s.url}/${seg}`, { headers: { 'X-Cashu': token } });
      await res.arrayBuffer();
      const earned = 20;
      mint.after = undefined;
      if (crash) {
        // What is on disk now is what a crash leaves.
        await cp(join(dir, 'a'), join(dir, 'b'), { recursive: true });
        disk.full = false;
        const path = join(dir, 'b', 'wallet.json.db');
        if (existsSync(path)) {
          const db = new StateDb(path);
          db.table('lease').delete('wallet'); // (its process is this one here, and still runs)
          await db.durable();
          db.close();
        }
        // The one that did not crash writes it as soon as there is room, and does not count it twice as it asks the mint again.
        await until(() => first.s.balance > 0);
        await first.s.tick();
        await new Promise((r) => setTimeout(r, 1000));
        assert.equal(first.s.balance, earned, 'once, with room again');
      }
      await first.close();
      const again = await start(crash ? 'b' : 'a');
      t.diagnostic(`answered ${res.status}; earned ${earned}; after ${crash ? 'the crash' : 'a restart'} ${again.s.balance}`);
      assert.equal(first.s.stats.tokenPayments, 1, 'control: it was paid');
      assert.equal(again.s.balance, earned);
    });
});

describe('a search node', { skip: noMint, timeout: 60_000 }, () => {
  it('still has what is in its purse after a restart', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const dir = await dirFor(clean);
    const [nostrSk, channelSk] = [newSk(), newSecpKey().sk];
    const start = () => startSearchNode({ name: 'N', dir, nostrSk, channelSk, mintUrl: mint.url, prices: { lookup: 1, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600 }, ohttp: false, answerMs: 0 });
    const a = await start();
    await a.purse.topUp(50);
    await a.close();
    const b = await start();
    clean.add(() => b.close());
    assert.equal(b.purse.balance, 50);
  });
});
