/** REVIEW16: a wallet file from before 2026-12-27 (no `.mint` beside it), and the mint named at the first start since. Needs PPK_MINT. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import * as files from '../src/lib/file-store.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { dirFor } from './maxreview3-lib.ts';
import { ownMint } from './review12-lib.ts';
import { Cleanup, MINT, noMint } from './reviewret-lib.ts';

const openAt = (path: string, mint: string) => ((files as { fileWalletAt?: typeof files.fileWalletAt }).fileWalletAt ?? files.fileWallet)(path, mint);
async function setup(clean: Cleanup, mint: string) {
  const path = join(await dirFor(clean), 'wallet.json');
  const store = await files.fileWallet(path); // as every program did before
  const w = await ViewerWallet.open(mint, { store });
  await w.topUp(64);
  store.close();
  return async (url: string) => {
    const s = await openAt(path, url);
    const b = (await ViewerWallet.open(url, { store: s })).balance;
    s.close();
    return b;
  };
}

it('is still found at its own mint after one look at another', { skip: noMint, timeout: 50_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const [a, b] = [await ownMint(clean, 1), await ownMint(clean, 2)];
  const balance = await setup(clean, a.url);
  const [atB, atA] = [await balance(b.url), await balance(a.url)];
  t.diagnostic(`64 sat of A; opened at B: ${atB}; opened at A again: ${atA}`);
  assert.equal(atA, 64, 'the ecash of A is filed under B, and A is given an empty wallet');
});

it('is found when the same mint has another address', { skip: noMint, timeout: 50_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const balance = await setup(clean, MINT);
  const [first, second] = [await balance(MINT), await balance(MINT.replace('127.0.0.1', 'localhost'))];
  t.diagnostic(`at ${MINT}: ${first}; at localhost: ${second}`);
  assert.equal(second, 64);
});
