/**
 * Review of a program's wallet in a database beside its file (MAXREVIEW3.md; src/lib/file-store.ts, fileWallet;
 * src/lib/viewer-wallet.ts, Entries.sole). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { fileStore, fileWallet } from '../src/lib/file-store.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, noMint, sleep } from './reviewret-lib.ts';
import { dirFor, front, keyServer } from './maxreview3-lib.ts';

/** A wallet store on a disk that can be full: a transaction’s writes are taken in, and its commit fails (SQLite writes to the disk only then). */
async function onAFullDisk(path: string) {
  const store = await fileWallet(path);
  const disk = { full: false, failed: 0 };
  const together = store.entries!.together!;
  store.entries!.together = (fn) =>
    together(() => {
      const r = fn();
      if (disk.full) throw (disk.failed++, new Error('database or disk is full'));
      return r;
    });
  return { store, disk };
}

describe('a program whose disk is full for a moment', { skip: noMint, timeout: 60_000 }, () => {
  for (const full of [false, true]) {
    it(`still counts the change of a payment${full ? ', full as the change is written' : ' (control)'}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const path = join(await dirFor(clean), 'wallet.json');
      const { store, disk } = await onAFullDisk(path);
      let w = await ViewerWallet.open(mint.url, { store });
      await w.topUp(300);
      // From the mint's answer to the end of that payment.
      let swaps = 0;
      mint.after = (p, status) => (p === '/v1/swap' && status === 200 && !swaps++ && (disk.full = full), undefined);
      let spent = 0;
      for (let i = 0; i < 5 && !swaps; i++) spent += (await w.pay(3)).cost;
      disk.full = false;
      const then = w.balance + w.unsavedBalance;
      await sleep(6000); // (what could not be written is tried again after 5 s)
      spent += (await w.pay(3)).cost;
      const now = w.balance + w.unsavedBalance;
      store.close();
      const again = await fileWallet(path);
      clean.add(async () => again.close());
      w = await ViewerWallet.open(mint.url, { store: again });
      t.diagnostic(`300 sat, ${spent} spent; ${disk.failed} writes failed; right after it ${then} sat, after the next payment ${now}; after a restart ${w.balance}`);
      assert.equal(disk.failed > 0, full, 'control: the write failed');
      assert.ok(now >= 300 - spent - 2, 'the wallet takes it for stored, and the next payment finds it is not: it is gone from the wallet until a restart asks the mint');
      assert.ok(w.balance >= 300 - spent - 2, 'and after a restart');
    });

    it(`still has the change of a channel it closed${full ? ', full as the change is written' : ' (control)'}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const dir = await dirFor(clean);
      const { ks, keyUrl } = await keyServer(clean, mint.url, 8, { channels: { minLifetime: 1, checkMs: 3_600_000 } });
      const { store, disk } = await onAFullDisk(join(dir, 'wallet.json'));
      let w = await ViewerWallet.open(mint.url, { store });
      await w.topUp(300);
      const channels = fileStore(join(dir, 'channels.json'));
      const payer = await ChannelPayer.load(w, channels, { changeDelaySec: [0, 0] });
      assert.equal((await payer.buy(ks.url, keyUrl(0), 4, { capacity: 128, lifetime: 3600, margin: 1 })).res.status, 200);
      const open = w.balance;
      disk.full = full;
      const r = await payer.settle().catch((e: Error) => e.message);
      await sleep(500);
      disk.full = false;
      await sleep(6000);
      await payer.settle().catch(() => undefined);
      await w.pay(3);
      const now = w.balance + w.unsavedBalance;
      store.close();
      const again = await fileWallet(join(dir, 'wallet.json'));
      clean.add(async () => again.close());
      w = await ViewerWallet.open(mint.url, { store: again });
      const p2 = await ChannelPayer.load(w, channels, { changeDelaySec: [0, 0] });
      await p2.settle().catch(() => undefined);
      await sleep(500);
      t.diagnostic(`300 sat; with a channel of 128 open ${open}; closed: ${JSON.stringify(r)}; ${disk.failed} writes failed; then ${now} sat, ${payer.list().length} channels kept; after a restart ${w.balance}, ${p2.list().length} channels`);
      assert.equal(disk.failed > 0, full, 'control: the write failed');
      assert.ok(w.balance >= open + 128 - 4 - 15, 'the channel is forgotten once the wallet says it has stored the change, and it has not: nothing has it any more');
    });
  }
});

describe('a wallet file from before', { skip: noMint, timeout: 60_000 }, () => {
  it('is moved into the database once, also when the program ends before the file is emptied, or an older version writes it again', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const path = join(await dirFor(clean), 'wallet.json');
    const older = await ViewerWallet.open(mint.url, { store: fileStore(path) });
    await older.topUp(300);
    const before = await readFile(path, 'utf8');
    const said: number[] = [];
    const run = async (then?: (w: ViewerWallet) => Promise<unknown>) => {
      const store = await fileWallet(path);
      const w = await ViewerWallet.open(mint.url, { store });
      await then?.(w);
      said.push(w.balance);
      store.close();
    };
    await run();
    await writeFile(path, before); // (it ended before the file was emptied)
    await run((w) => w.pay(100));
    await writeFile(path, before); // (a copy put back, or an older version that ran in between)
    await run((w) => w.pay(20));
    await run();
    t.diagnostic(`300 sat; after the move ${said[0]}; the file still there, and 100 paid: ${said[1]}; the old file put back, and 20 paid: ${said[2]}; then ${said[3]}; the file: ${JSON.stringify(await readFile(path, 'utf8'))}`);
    assert.equal(said[0], 300);
    assert.ok(said[1]! >= 190 && said[1]! <= 200, 'each proof is moved once');
    assert.ok(said[2]! >= 160 && said[2]! <= 180, 'and spent ones do not come back');
    assert.equal(said[3], said[2]);
  });
});
