/**
 * REVIEW13: docs/guide/creator.md and start:creator tell a creator to keep a copy of the whole folder, made while the
 * program is not running. (They named creator.json and recovery.json alone, which hold neither the money nor the videos'
 * keys.) What a creator has after losing the disk, with that copy. Needs a test mint (PPK_MINT).
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { creatorDir, loadOrCreateCreator } from '../src/tube/publish.ts';
import { putVideo } from './maxreview-lib.ts';
import { Cleanup, MINT, makeVideo, noMint } from './reviewret-lib.ts';

it('the folder that a creator is told to keep a copy of gives the money and the videos back', { skip: noMint, timeout: 60_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const [first, second] = [await mkdtemp(join(tmpdir(), 'ppk-review13-')), await mkdtemp(join(tmpdir(), 'ppk-review13-'))];
  clean.add(() => Promise.all([first, second].map((d) => rm(d, { recursive: true, force: true }))));
  // As src/cli/start.ts starts it.
  const start = async (root: string) => {
    const { creator, created } = await loadOrCreateCreator(root, 'Ada');
    const ks = await startKeyServer({ outDir: creatorDir(root, creator.slug), mintUrl: MINT, locked: { privkey: creator.lockSk, retired: creator.retiredLockSks, flushMs: 15_000 }, log: () => undefined });
    return { ks, created, home: creatorDir(root, creator.slug) };
  };
  const v = makeVideo({ segments: 3, bytes: 16, price: 8 });
  const a = await start(first);
  await putVideo(a.home, v);
  const w = await ViewerWallet.open(MINT);
  await w.topUp(60);
  const buy = async (url: string, i: number) => (await fetch(`${url}/content/${v.manifest.contentId}/key/${i}`, { headers: { 'X-Cashu': (await w.pay(8)).token } })).status;
  assert.equal(await buy(a.ks.url, 0), 200);
  const earned = a.ks.purse();
  assert.ok(earned > 0, 'control: paid');
  await a.ks.close();
  await cp(first, second, { recursive: true });
  const b = await start(second);
  clean.add(() => b.ks.close());
  assert.equal(b.created, false, 'control: the same creator');
  const video = (await fetch(`${b.ks.url}/content/${v.manifest.contentId}/key/1`)).status;
  t.diagnostic(`held before: ${earned} sat, now: ${b.ks.purse()} sat; a key of the video: ${video} (402 is for sale)`);
  assert.deepEqual([b.ks.purse(), video], [earned, 402]);
});
