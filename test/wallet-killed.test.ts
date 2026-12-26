/**
 * Review of fb47c68 (MAXREVIEW3.md): the wallet of a program that runs unattended, with its proofs in a file: a site that
 * pays for its viewers, a backup agent, a creator's retainers (src/lib/viewer-wallet.ts, src/lib/file-store.ts; only a
 * browser's store writes operations down before the mint is asked). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { cpSync } from 'node:fs';
import { fileStore, fileWallet } from '../src/lib/file-store.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, noMint, sleep } from './reviewret-lib.ts';
import { FROM_A_PROXY, dirFor, front, keyServer } from './maxreview3-lib.ts';

describe('a program with 300 sat in its wallet file goes on paying', { skip: noMint, timeout: 60_000 }, () => {
  it('after the mint was away for ten seconds just before it did a swap (control)', (t) => run(t, 'before'));
  it('after the mint was away for ten seconds just after it did a swap', (t) => run(t, 'after'));
  it('after it was killed between the mint’s answer and the next write to its file', (t) => run(t, 'killed'));

  async function run(t: import('node:test').TestContext, when: 'before' | 'after' | 'killed') {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const store = fileStore(join(await dirFor(clean), 'wallet.json'));
    let w = await ViewerWallet.open(mint.url, { store });
    await w.topUp(300);
    // (The first payment is an exact match or a swap, as it comes: from the second on each needs a swap.)
    await w.pay(3);
    let until = 0;
    const away = (): [number, string] => ((until ||= Date.now() + 10_000), [503, FROM_A_PROXY]);
    if (when === 'before') mint.instead = (path) => (until ? (until > Date.now() ? away() : undefined) : path === '/v1/swap' ? away() : undefined);
    if (when === 'after') {
      mint.instead = () => (until > Date.now() ? away() : undefined);
      mint.after = (path, status) => (path === '/v1/swap' && status === 200 && !until ? away() : undefined);
    }
    const file = (await store.load())!;
    const first = await w.pay(3).then(() => 'paid', (e: Error) => e.message);
    if (when === 'killed') {
      await store.save(file); // what a program that ends before this write leaves behind
      w = await ViewerWallet.open(mint.url, { store });
    }
    while (Date.now() < until + 200) await sleep(100);
    const said: string[] = [];
    // (Such a file is from before fileWallet: the first payment finds the spent ecash, and it goes.)
    for (let i = 0; i < 8; i++) said.push(await w.pay(3).then(() => 'paid', (e: Error) => e.message));
    w = await ViewerWallet.open(mint.url, { store });
    said.push(await w.pay(3).then(() => 'paid', (e: Error) => e.message));
    t.diagnostic(`the payment at that moment: ${first}; then eight more: ${said.slice(0, 8).filter((x) => x === 'paid').length} made; after a restart: ${said[8]}; its file says it has ${w.balance} sat`);
    assert.ok(said.filter((x) => x === 'paid').length >= 8, 'the ecash of that swap is spent, and stays in the file: every later payment takes it again and is refused, also after a restart, until a person takes it out');
  }
});

/** What a program that is killed now leaves on its disk, opened by the next one. */
async function asKilled(from: string, to: string) {
  cpSync(from, to, { recursive: true });
  const db = new StateDb(join(to, 'wallet.json.db'));
  db.table('lease').delete('wallet'); // (its process is this one here, and still runs)
  db.close();
}

describe('a program whose wallet is a database (fileWallet)', { skip: noMint, timeout: 60_000 }, () => {
  for (const [title, when] of [['has all of a file wallet', 'moved'], ['goes on, and has the change of a swap, after the mint was away for ten seconds just after it', 'after'], ['goes on, and has the change of a swap, after it was killed just after it', 'killed']] as [string, string][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      let dir = join(await dirFor(clean), 'a');
      cpSync(await dirFor(clean), dir, { recursive: true });
      const old = await ViewerWallet.open(mint.url, { store: fileStore(join(dir, 'wallet.json')) });
      await old.topUp(300);
      const open = async () => {
        const store = await fileWallet(join(dir, 'wallet.json'));
        clean.add(async () => store.close());
        return { store, w: await ViewerWallet.open(mint.url, { store }) };
      };
      let { store, w } = await open();
      assert.equal(w.balance, 300, 'what the file held is there');
      await assert.rejects(fileWallet(join(dir, 'wallet.json')), /lease/, 'one program at a time');
      await w.pay(3);
      const before = w.balance;
      let until = 0;
      let copied: Promise<void> | undefined;
      const next = `${dir}-next`;
      mint.instead = () => (until > Date.now() ? [503, FROM_A_PROXY] : undefined);
      mint.after = (path, status) => {
        if (path !== '/v1/swap' || status !== 200 || until || copied) return undefined;
        if (when === 'killed') return void (copied = asKilled(dir, next));
        if (when === 'after') return (until = Date.now() + 10_000), [503, FROM_A_PROXY];
        return undefined;
      };
      const first = await w.pay(3).then(() => 'paid', (e: Error) => e.message);
      if (when === 'killed') (await copied, (dir = next), ({ store, w } = await open()));
      while (Date.now() < until + 200) await sleep(100);
      const said: string[] = [];
      for (let i = 0; i < 8; i++) said.push(await w.pay(3).then(() => 'paid', (e: Error) => e.message));
      store.close();
      ({ store, w } = await open());
      said.push(await w.pay(3).then(() => 'paid', (e: Error) => e.message));
      t.diagnostic(`the payment at that moment: ${first}; then ${said.filter((x) => x === 'paid').length} of 9 made (${[...new Set(said)].join('; ')}); it had ${before} sat, and has ${w.balance}; set aside: ${w.interruptedBalance}`);
      assert.ok(said.every((x) => x === 'paid'), 'no payment meets the ecash of that swap again');
      assert.ok(w.balance >= before - 10 * (3 + 3), 'the change of the swap came back');
      // (The wallet opened first is still in this process, and may be asking the mint about the same swap for a moment.)
      for (let i = 0; i < 100 && w.interruptedBalance; i++) await sleep(100);
      assert.equal(w.interruptedBalance, 0);
    });
});

describe('a program with 300 sat in its wallet file, that pays three services through channels', { skip: noMint, timeout: 60_000 }, () => {
  for (const [title, killed] of [['opens a channel with each (control)', false], ['does so also after it was killed as it opened the first', true]] as [string, boolean][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const dir = await dirFor(clean);
      const services = await Promise.all([0, 1, 2].map(() => keyServer(clean, mint.url, 8, { channels: { minLifetime: 1, checkMs: 3_600_000 } })));
      let on = join(dir, 'a');
      cpSync(await dirFor(clean), on, { recursive: true });
      const start = async () => {
        const store = await fileWallet(join(on, 'wallet.json'));
        clean.add(async () => store.close());
        return ChannelPayer.load(await ViewerWallet.open(mint.url, { store }), fileStore(join(on, 'channels.json')));
      };
      let payer = await start();
      await payer.wallet.topUp(300);
      const buy = (i: number) => payer.buy(services[i]!.ks.url, services[i]!.keyUrl(0), 4, { capacity: 16, lifetime: 3600, margin: 1 }).then((r) => r.res.status, (e: Error) => e.message);
      if (killed) {
        // The mint does the swap; the program hears nothing more, and what is on its disk then is what it starts with.
        let heard = true;
        mint.instead = () => (heard ? undefined : [503, FROM_A_PROXY]);
        mint.after = (path, status) => (heard && path === '/v1/swap' && status === 200 ? ((heard = false), [503, FROM_A_PROXY]) : undefined);
        await buy(0);
        mint.instead = mint.after = undefined;
        await asKilled(on, join(dir, 'b'));
        on = join(dir, 'b');
        payer = await start();
      }
      const got = [await buy(0), await buy(1), await buy(2)];
      t.diagnostic(`three services asked for a key each: ${got.join(', ')}; the wallet says it has ${payer.wallet.balance} sat; channels: ${JSON.stringify(payer.list().map((c) => Object.fromEntries(Object.entries(c).filter(([, v]) => typeof v !== "object" && String(v).length < 40))))}`);
      assert.deepEqual(got, [200, 200, 200], 'the swap that funds a channel takes the spent ecash again, whichever service it is for');
    });
});
