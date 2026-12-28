/** REVIEW16, second look: a wallet file from before (no `.mint`) whose ecash is all in channels. Needs PPK_MINT. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileWallet, fileWalletAt } from '../src/lib/file-store.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { dirFor } from './maxreview3-lib.ts';
import { ownMint } from './review12-lib.ts';
import { Cleanup, noMint } from './reviewret-lib.ts';

for (const left of [true, false])
  it(`its channels are still found after one look at another mint (${left ? 'control: some ecash left' : 'no ecash left'})`, { skip: noMint, timeout: 50_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const [a, b] = [await ownMint(clean, 1), await ownMint(clean, 2)];
    const dir = await dirFor(clean);
    const [path, channels] = [join(dir, 'wallet.json'), join(dir, 'channels.json')];
    const before = await fileWallet(path);
    const w = await ViewerWallet.open(a.url, { store: before });
    await w.topUp(64);
    if (!left) await w.withdraw();
    await before.beside(channels).save(JSON.stringify([{ channel_id: 'x', params: { mint: a.url, keyset_id: a.keyset } }]));
    before.close();
    const at = async (url: string) => {
      const s = await fileWalletAt(path, url);
      const x = await s.beside(channels).load();
      s.close();
      return x;
    };
    const atB = await at(b.url);
    const atA = await at(a.url);
    t.diagnostic(`channels seen at B: ${atB}; at A again: ${atA}`);
    assert.ok(atA, 'the channels of A went to B, and A has none');
  });

it('a wallet that another program has open can be asked whose it is', { skip: noMint, timeout: 50_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const [a, b] = [await ownMint(clean, 1), await ownMint(clean, 2)];
  const path = join(await dirFor(clean), 'wallet.json');
  const open = await fileWallet(path);
  const w = await ViewerWallet.open(a.url, { store: open });
  await w.topUp(64);
  const other = await fileWalletAt(path, b.url);
  other.close();
  await w.topUp(8);
  open.close();
  const again = await fileWalletAt(path, a.url);
  assert.equal((await ViewerWallet.open(a.url, { store: again })).balance, 72);
  again.close();
});
