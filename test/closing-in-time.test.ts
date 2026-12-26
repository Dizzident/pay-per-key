/** Channels closed in time, and the watchtower's fees (docs/REVIEW-55-2026-12-25.md). Needs a test mint (PPK_MINT). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEncodedToken } from '@cashu/cashu-ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { signTowerUpload, startWatchtower, towerAccount } from '../src/tube/watchtower.ts';
import { Cleanup, makeVideo, noMint, sleep } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';
import { FROM_A_PROXY, front, locked, type Answer } from './maxreview3-lib.ts';


describe('a watchtower that takes a fee', { skip: noMint, timeout: 60_000 }, () => {
  it('has the money afterwards, and hands in what is due before it looks at anybody’s fees', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const out = await mkdtemp(join(tmpdir(), 'ppk-maxreview4-'));
    clean.add(() => rm(out, { recursive: true, force: true }));
    const o = { name: 'T', dir: join(out, 'tower'), mintUrl: mint.url, fee: 3, checkMs: 3_600_000 };
    let tower = await startWatchtower(o);
    clean.add(() => tower.close());
    const w = await ViewerWallet.open(mint.url);
    await w.topUp(40);
    const sk = newSecpKey().sk;
    const upload = async (n: number, closeBy: number, token: string) => {
      const id = n.toString(16).padStart(64, '0');
      return (await fetch(`${tower.url}/tower/${towerAccount(sk)}/${id}`, { method: 'POST', headers: { 'X-Cashu': token }, body: JSON.stringify(signTowerUpload(sk, id, { balance: 1, closeBy, swap: { inputs: [{ id: '00', amount: 1, secret: id, C: '02' }], outputs: [{ id: '00', amount: 1, B_: '02' }] } })) })).status;
    };
    const now = () => Math.floor(Date.now() / 1000);
    assert.equal(await upload(1, now() + 3600, (await w.pay(4)).token), 200, 'control: watched');
    await tower.close();
    tower = await startWatchtower(o);
    assert.ok(tower.purse() >= 3, `it holds ${tower.purse()} sat after a restart: fees were counted, and thrown away`);
    // One is due now (and the mint has no answer to it yet): fees wait, and the mint is not asked for them.
    assert.equal(await upload(2, now() - 1, (await w.pay(4)).token), 200);
    const next = await w.pay(4);
    const asked = mint.swaps;
    assert.equal(await upload(3, now() + 3600, next.token), 503);
    assert.equal(mint.swaps, asked, 'made-up fees would use up what the mint allows the tower, just before a close');
  });
});

describe('a key server’s own closing, at a mint with Nutshell’s own rate limit', { skip: noMint, timeout: 100_000 }, () => {
  it('closes its channels before they expire, also if the limit was reached just before', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const out = await mkdtemp(join(tmpdir(), 'ppk-maxreview4-'));
    clean.add(() => rm(out, { recursive: true, force: true }));
    const v = makeVideo({ segments: 4, bytes: 16 });
    await putVideo(out, v);
    const ks = await startKeyServer({ outDir: out, mintUrl: mint.url, stateFile: join(out, 'ks.db'), log: () => undefined, channels: { privkey: newSecpKey().sk, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    clean.add(() => ks.close().catch(() => undefined));
    const w = await ViewerWallet.open(mint.url);
    await w.topUp(120);
    for (let i = 0; i < 3; i++) {
      const payer = await ChannelPayer.load(w);
      assert.equal((await payer.buy(ks.url, `${ks.url}/content/${v.manifest.contentId}/key/${i}`, 1, { capacity: 4, lifetime: 1800 })).res.status, 200);
    }
    const open = ks.stats.channelsOpened;
    // As in cashu/mint/limit.py: 20 swaps a minute, and every try starts the minute anew. 20 have just been made.
    const real = Date.now;
    clean.add(() => void (Date.now = real));
    const t0 = real();
    let at = 1500;
    Date.now = () => t0 + at * 1000;
    let [n, until] = [20, Date.now() + 60_000];
    mint.instead = (path) => {
      if (path !== '/v1/swap') return undefined;
      if (Date.now() >= until) n = 0;
      until = Date.now() + 60_000;
      return ++n > 20 ? [429, '{"detail":"Rate limit exceeded."}'] : undefined;
    };
    // Its last five minutes, looked at every 30 seconds, as by default.
    for (; at < 1790; at += 30) await ks.closeExpiringChannels();
    t.diagnostic(`${open} channels; closed before the expiry: ${ks.stats.channelsClosed}; swaps ${mint.swaps}, turned away ${mint.turnedAway}`);
    assert.ok(open >= 1);
    assert.equal(ks.stats.channelsClosed, open, 'each try, every 30 seconds, kept the limit up until the channels had expired and the viewers could take all of it back');
  });
});
