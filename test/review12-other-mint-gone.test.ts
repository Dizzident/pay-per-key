/**
 * A key server with two mints, whose second one goes for good while it runs: b16dc81 has the first one not offered any more
 * after a day, "as payments locked to us are taken before it is asked". Says what should hold: so with any other. Needs a
 * test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePaymentRequest, getEncodedToken } from '@cashu/cashu-ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey, prepayLocked } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { putVideo } from './maxreview-lib.ts';
import { Cleanup, makeVideo, noMint, sleep } from './reviewret-lib.ts';
import { ownMint } from './review12-lib.ts';

/** A day, here. */
const GONE = 2500;

describe('a key server with two mints', { skip: noMint, timeout: 120_000 }, () => {
  for (const [title, which] of [['the first is gone (control)', 0], ['the second is gone', 1]] as [string, number][])
    it(`${title}: after a day it is not offered, and gives no keys for ecash of it`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mints = [await ownMint(clean, 1), await ownMint(clean, 2)];
      const m = mints[which]!;
      const out = await mkdtemp(join(tmpdir(), 'ppk-review12-'));
      clean.add(() => rm(out, { recursive: true, force: true }));
      const v = makeVideo({ segments: 16, bytes: 16, price: 16 });
      await putVideo(out, v);
      const lock = newSecpKey();
      const ks = await startKeyServer({ outDir: out, mintUrl: mints[0]!.url, mints: [mints[1]!.url], stateFile: join(out, 'ks.db'), locked: { privkey: lock.sk }, channels: { privkey: lock.sk }, mintGoneMs: GONE, awayCheckMs: 200 });
      clean.add(() => ks.close().catch(() => undefined));
      const w = await ViewerWallet.open(m.url);
      await w.topUp(100);
      const { proofs } = await prepayLocked(w, { creatorPubkey: lock.pk, count: 1, price: 16, lockSeconds: 86_400 });
      const key = `${ks.url}/content/${v.manifest.contentId}/key/0`;
      const offered = async () => ({
        payments: decodePaymentRequest((await fetch(key)).headers.get('X-Cashu')!).mints!.includes(m.url),
        channels: (await fetch(`${ks.url}/channel/info?mint=${encodeURIComponent(m.url)}`)).status === 200,
      });
      assert.deepEqual(await offered(), { payments: true, channels: true }, 'control');
      m.instead = () => [502, 'Bad gateway'];
      await sleep(GONE + 3000);
      const now = await offered();
      const r = await fetch(key, { headers: { 'X-Cashu': getEncodedToken({ mint: m.url, unit: 'sat', proofs }) } });
      t.diagnostic(`gone for a day: offered ${JSON.stringify(now)}; a payment locked to it: ${r.status}`);
      assert.deepEqual(now, { payments: false, channels: false });
      assert.notEqual(r.status, 200, 'a key for ecash of nobody');
    });
});
