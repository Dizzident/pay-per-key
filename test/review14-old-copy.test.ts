/**
 * REVIEW14: docs/guide/creator.md: a copy of the whole folder. What a creator has with one that is some payments old.
 * Needs a test mint (PPK_MINT).
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet, getEncodedToken } from '@cashu/cashu-ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { prepayLocked, secpPublicKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { creatorDir, loadOrCreateCreator } from '../src/tube/publish.ts';
import { putVideo } from './maxreview-lib.ts';
import { Cleanup, MINT, makeVideo, noMint } from './reviewret-lib.ts';

for (const later of [0, 6])
  it(`payments after putting back a copy that is ${later} payments old`, { skip: noMint, timeout: 60_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const [first, second] = [await mkdtemp(join(tmpdir(), 'ppk-review14-')), await mkdtemp(join(tmpdir(), 'ppk-review14-'))];
    clean.add(() => Promise.all([first, second].map((d) => rm(d, { recursive: true, force: true }))));
    const log: string[] = [];
    const start = async (root: string) => {
      const { creator } = await loadOrCreateCreator(root, 'Ada');
      const ks = await startKeyServer({ outDir: creatorDir(root, creator.slug), mintUrl: MINT, locked: { privkey: creator.lockSk, flushMs: 3_600_000 }, log: (m) => void log.push(m) });
      return { ks, home: creatorDir(root, creator.slug), pk: secpPublicKey(creator.lockSk) };
    };
    const v = makeVideo({ segments: 40, bytes: 16, price: 8 });
    let s = await start(first);
    await putVideo(s.home, v);
    const w = await ViewerWallet.open(MINT);
    await w.topUp(400);
    const get = async (i: number, token: string) => fetch(`${s.ks.url}/content/${v.manifest.contentId}/key/${i}`, { headers: { 'X-Cashu': token } }).then(async (r) => (await r.arrayBuffer(), r.status));
    const buy = async (i: number) => get(i, (await w.pay(8)).token);
    for (let i = 0; i < 2; i++) assert.equal(await buy(i), 200);
    await s.ks.close();
    await cp(first, second, { recursive: true });
    s = await start(first);
    for (let i = 0; i < later; i++) assert.equal(await buy(2 + i), 200);
    const real = s.ks.purse();
    await s.ks.close();
    s = await start(second);
    clean.add(() => s.ks.close());
    const had = s.ks.purse();
    const lk = (await prepayLocked(await (async () => { const x = await ViewerWallet.open(MINT); await x.topUp(100); return x; })(), { creatorPubkey: s.pk, count: 4, price: 8, lockSeconds: 3600 })).proofs;
    for (let i = 0; i < 4; i++) assert.equal(await get(20 + i, getEncodedToken({ mint: MINT, unit: 'sat', proofs: [lk[i]!] })), 200);
    await s.ks.flush();
    await s.ks.flush();
    const afterLocked = s.ks.purse();
    const pending = s.ks.stats.pendingLocked;
    const mint = new Wallet(MINT, { unit: 'sat' });
    const states = (await mint.checkProofsStates(lk)).map((x) => x.state);
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push(await buy(10 + i));
    t.diagnostic(`held at the end: ${real}; in the copy: ${had}; after 32 sat locked: ${afterLocked} (${pending} still queued; at the mint they are ${states.join()}); then online payments: ${statuses.join(' ')}, held ${s.ks.purse()}; ${log.filter((x) => /error|recover/.test(x)).slice(0, 4).join(' | ')}`);
    assert.ok(pending || states.every((x) => x === 'SPENT'), 'payments are dropped as redeemed, and were not');
    assert.ok(statuses.every((x) => x === 200), 'payments are refused');
  });
