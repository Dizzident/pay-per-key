/**
 * A key server with two mints, whose first one still answers /v1/info (from a cache, or a program without its database)
 * and nothing else: src/lib/keyserver.ts asks only /v1/info whether a mint is there. Says what should hold: what b16dc81
 * made for a mint that is gone holds for this one too. Needs a test mint (PPK_MINT).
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
const ONLY_INFO = (path: string) => (path === '/v1/info' ? undefined : ([502, 'Bad gateway'] as [number, string]));

describe('a key server whose first mint answers /v1/info and nothing else', { skip: noMint, timeout: 120_000 }, () => {
  const setup = async (clean: Cleanup) => {
    const [a, b] = [await ownMint(clean, 1), await ownMint(clean, 2)];
    const out = await mkdtemp(join(tmpdir(), 'ppk-review12-'));
    clean.add(() => rm(out, { recursive: true, force: true }));
    const v = makeVideo({ segments: 16, bytes: 16, price: 16 });
    await putVideo(out, v);
    const lock = newSecpKey();
    const log: string[] = [];
    const start = async () => {
      const ks = await startKeyServer({ outDir: out, mintUrl: a.url, mints: [b.url], stateFile: join(out, 'ks.db'), locked: { privkey: lock.sk, flushMs: 300 }, channels: { privkey: lock.sk }, mintGoneMs: GONE, awayCheckMs: 200, log: (m) => void log.push(m) });
      clean.add(() => ks.close().catch(() => undefined));
      return ks;
    };
    return { a, b, v, lock, start, log };
  };

  it('starts without it after a day', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await setup(clean);
    await (await s.start()).close();
    s.a.instead = ONLY_INFO;
    const t0 = Date.now();
    const starting = s.start();
    const up = await Promise.race([starting.then(() => true), sleep(20_000).then(() => false)]);
    t.diagnostic(`a day is ${GONE / 1000} s here; after ${((Date.now() - t0) / 1000).toFixed(1)} s: ${up ? 'started' : 'still waiting'}; log: ${s.log.at(-1)}`);
    s.a.instead = undefined;
    await starting; // (so that the test ends)
    assert.ok(up, 'it waits for ever, and sells nothing at the other mint either');
  });

  it('takes no more payments locked to it after a day', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await setup(clean);
    const ks = await s.start();
    const w = await ViewerWallet.open(s.a.url);
    await w.topUp(200);
    const pay = async () => getEncodedToken({ mint: s.a.url, unit: 'sat', proofs: (await prepayLocked(w, { creatorPubkey: s.lock.pk, count: 1, price: 16, lockSeconds: 86_400 })).proofs });
    const [first, second] = [await pay(), await pay()];
    const key = (i: number) => `${ks.url}/content/${s.v.manifest.contentId}/key/${i}`;
    s.a.instead = ONLY_INFO;
    assert.equal((await fetch(key(0), { headers: { 'X-Cashu': first } })).status, 200, 'control: a mint may be away for a moment');
    await sleep(GONE + 3000);
    const offered = decodePaymentRequest((await fetch(key(1))).headers.get('X-Cashu')!).mints!.includes(s.a.url);
    const r = await fetch(key(1), { headers: { 'X-Cashu': second } });
    t.diagnostic(`it could redeem nothing there for a day: offered ${offered}; one more payment locked to it: ${r.status}; not redeemed: ${ks.balances()[s.a.url]!.pending}`);
    assert.ok(!offered);
    assert.notEqual(r.status, 200, 'a key for ecash that cannot be redeemed');
  });
});
