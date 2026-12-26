/**
 * Review of fb47c68 (MAXREVIEW3.md): the wallet of a program that runs unattended, with its ecash on disk: a site that
 * pays for its viewers, a backup agent, a creator's retainers (src/lib/viewer-wallet.ts, src/lib/file-store.ts). Says
 * what should hold. The program that is killed is one of its own. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import * as files from '../src/lib/file-store.ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { Cleanup, noMint, sleep } from './reviewret-lib.ts';
import { FROM_A_PROXY, dirFor, front, keyServer } from './maxreview3-lib.ts';

type Store = ProofStore & { close?: () => void };
/** The store programs give their wallet: a file until fb47c68, a database beside it since. */
const walletStore = async (path: string): Promise<Store> => ((await (files as { fileWallet?: (p: string) => Promise<Store> }).fileWallet?.(path)) ?? files.fileStore(path)) as Store;
const src = (f: string) => JSON.stringify(new URL(`../src/lib/${f}`, import.meta.url).href);

/** Another program, with 300 sat in the wallet file, that does `what` (it has `wallet` and `channels`, a file) and is killed when the mint has carried out the swap for it, before it hears of that. */
async function killedWhile(clean: Cleanup, mint: Awaited<ReturnType<typeof front>>, dir: string, what: string) {
  const file = join(dir, 'other.mts');
  await writeFile(file, `
import { ViewerWallet } from ${src('viewer-wallet.ts')};
import { ChannelPayer } from ${src('channel-payer.ts')};
import * as files from ${src('file-store.ts')};
const path = ${JSON.stringify(join(dir, 'wallet.json'))};
const wallet = await ViewerWallet.open(${JSON.stringify(mint.url)}, { store: (await (files as any).fileWallet?.(path)) ?? files.fileStore(path) });
await wallet.topUp(300);
const channels = files.fileStore(${JSON.stringify(join(dir, 'channels.json'))});
console.log('READY');
await new Promise((r) => process.stdin.once('data', r));
${what}
console.log('DONE');
`);
  const p = spawn(process.execPath, ['--import', 'tsx', file], { cwd: new URL('..', import.meta.url).pathname, stdio: ['pipe', 'pipe', 'pipe'] });
  clean.add(async () => void p.kill('SIGKILL'));
  let out = '';
  for (const from of [p.stdout, p.stderr]) from.on('data', (x: Buffer) => (out += x.toString()));
  const ended = new Promise<void>((r) => p.once('exit', () => r()));
  for (const until = Date.now() + 20_000; Date.now() < until && !out.includes('READY'); ) await sleep(50);
  assert.ok(out.includes('READY'), `control: it runs: ${out.slice(-300)}`);
  mint.after = (path, status) => (path === '/v1/swap' && status === 200 ? (p.kill('SIGKILL'), [503, FROM_A_PROXY]) : undefined);
  p.stdin.write('go\n');
  await ended;
  mint.after = undefined;
  assert.ok(!out.includes('DONE'), 'control: it was killed on the way');
}

describe('a program with 300 sat in its wallet file goes on paying', { skip: noMint, timeout: 60_000 }, () => {
  it('after the mint was away for ten seconds just before it did a swap (control)', (t) => run(t, 'before'));
  it('after the mint was away for ten seconds just after it did a swap', (t) => run(t, 'after'));
  it('after it was killed between the mint’s swap and its answer', (t) => run(t, 'killed'));

  async function run(t: import('node:test').TestContext, when: 'before' | 'after' | 'killed') {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const dir = await dirFor(clean);
    if (when === 'killed') await killedWhile(clean, mint, dir, 'for (;;) await wallet.pay(3);');
    let store = await walletStore(join(dir, 'wallet.json'));
    clean.add(async () => store.close?.());
    let w = await ViewerWallet.open(mint.url, { store });
    if (when !== 'killed') {
      await w.topUp(300);
      let until = 0;
      const away = (): [number, string] => ((until ||= Date.now() + 10_000), [503, FROM_A_PROXY]);
      if (when === 'before') mint.instead = (path) => (until ? (until > Date.now() ? away() : undefined) : path === '/v1/swap' ? away() : undefined);
      else {
        mint.instead = () => (until > Date.now() ? away() : undefined);
        mint.after = (path, status) => (path === '/v1/swap' && status === 200 && !until ? away() : undefined);
      }
      // (A payment needs no swap if the wallet has just that amount.)
      for (let i = 0; i < 5 && !until; i++) await w.pay(3).catch(() => undefined);
      assert.ok(until, 'control: the mint was asked for a swap');
      while (Date.now() < until + 200) await sleep(100);
    }
    const start = w.balance;
    const said: string[] = [];
    const pay = async () => said.push(await w.pay(3).then(() => 'paid', (e: Error) => e.message));
    for (let i = 0; i < 8; i++) await pay();
    store.close?.();
    store = await walletStore(join(dir, 'wallet.json'));
    w = await ViewerWallet.open(mint.url, { store });
    await pay();
    t.diagnostic(`its file said it had ${start} sat; eight payments of 3: ${said.slice(0, 8).filter((x) => x === 'paid').length} made; after a restart: ${said[8]}; ${said.find((x) => x !== 'paid') ?? 'no error'}; it says it has ${w.balance} sat`);
    assert.equal(said.filter((x) => x === 'paid').length, 9, 'the ecash of that swap is spent, and stays in the file: every later payment takes it again and is refused, also after a restart, until a person takes it out');
    // And the swap’s change is not lost: 300 sat, less what was paid (3 and a fee of 1 or 2, each time), and that swap.
    assert.ok(w.balance >= start - 9 * 5 - 5, 'control: it paid what the payments cost');
  }
});

describe('a program with 300 sat in its wallet file, that pays three services through channels', { skip: noMint, timeout: 60_000 }, () => {
  for (const [title, killed] of [['opens a channel with each (control)', false], ['does so also after it was killed as it opened the first', true]] as [string, boolean][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const dir = await dirFor(clean);
      const services = await Promise.all([0, 1, 2].map(() => keyServer(clean, mint.url, 8, { channels: { minLifetime: 1, checkMs: 3_600_000 } })));
      const terms = { capacity: 16, lifetime: 3600, margin: 1 };
      if (killed) await killedWhile(clean, mint, dir, `await (await ChannelPayer.load(wallet, channels)).buy(${JSON.stringify(services[0]!.ks.url)}, ${JSON.stringify(services[0]!.keyUrl(0))}, 4, ${JSON.stringify({ ...terms, lifetime: 5 })});`);
      const store = await walletStore(join(dir, 'wallet.json'));
      clean.add(async () => store.close?.());
      const wallet = await ViewerWallet.open(mint.url, { store });
      if (!killed) await wallet.topUp(300);
      const payer = await ChannelPayer.load(wallet, files.fileStore(join(dir, 'channels.json')));
      const buy = (i: number) => payer.buy(services[i]!.ks.url, services[i]!.keyUrl(0), 4, terms).then((r) => r.res.status, (e: Error) => e.message);
      const got = [await buy(0), await buy(1), await buy(2)];
      const closed = await payer.settle().then((r) => r.returned, () => 0);
      const left = payer.list().length;
      // (The one it did not live to use is refunded once it has expired: 5 s after it was made.)
      for (const until = Date.now() + 15_000; payer.list().length && Date.now() < until; await sleep(1000)) await payer.settle().catch(() => undefined);
      t.diagnostic(`three services asked for a key each: ${got.join(', ')}; the channels closed again brought ${closed} sat; ${left} left until it expired; the wallet says it has ${wallet.balance} sat`);
      assert.deepEqual(got, [200, 200, 200], 'the swap that funds a channel takes the spent ecash again, whichever service it is for');
      assert.equal(payer.list().length, 0, 'and the channel it did not live to use is refunded when it has expired');
      assert.ok(wallet.balance >= 300 - 3 * 4 - 25, 'with what was locked in it');
    });
});
