/** Closing channels at a mint with Nutshell's own limits (MAXREVIEW3.md, finding 33). Needs a test mint (PPK_MINT). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OutputData, getDecodedToken, getEncodedToken } from '@cashu/cashu-ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { limitedBy } from '../src/lib/mint-manners.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { signTowerUpload, startWatchtower, towerAccount } from '../src/tube/watchtower.ts';
import { front } from './maxreview3-lib.ts';
import { Cleanup, noMint } from './reviewret-lib.ts';
import { LIFETIME, clock, oneAddress, pass, shop, viewers } from './maxreview11-lib.ts';

const END = LIFETIME * 1000;
describe('channels that end together, at a mint that takes 20 swaps a minute', { skip: noMint, timeout: 200_000 }, () => {
  it('are closed in time by two programs at one address (a creator’s key server and its seeder)', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const two = [await shop(clean), await shop(clean)];
    c.stop();
    await Promise.all(two.map((s) => viewers(s, 30)));
    oneAddress(...two.map((s) => s.mint));
    await pass(c, END, two);
    const closed = two.map((s) => s.ks.stats.channelsClosed);
    t.diagnostic(`30 channels each; closed before their end: ${closed.join(' and ')}`);
    assert.deepEqual(closed, [30, 30], 'each asks again a minute after it was refused, in the middle of the other’s minute, and so on until all have ended');
  });

  it('are closed in time by a key server that has just been started again, and does not know of the limit yet', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const s = await shop(clean);
    c.stop();
    await viewers(s, 120);
    oneAddress(s.mint);
    await pass(c, END, [s]);
    t.diagnostic(`120 channels; closed before their end: ${s.ks.stats.channelsClosed}`);
    assert.equal(s.ks.stats.channelsClosed, 120, 'it finds out five minutes before the end, when there is time for a hundred at most');
  });

  it('are closed by value if there is no time for all: cheap ones of its own do not keep a payer’s expensive one open', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const s = await shop(clean);
    c.stop();
    await viewers(s, 90);
    c.at += 5000;
    await viewers(s, 2, 256);
    oneAddress(s.mint);
    // It was away, and is back 200 seconds before the first of them end.
    c.at = END - 200_000;
    await pass(c, END, [s]);
    const lost = s.log.join('\n');
    const expensive = s.log.filter((l) => /^closed channel .*: 256 sat/.test(l)).length;
    t.diagnostic(`90 channels of 1 sat, and 2 of 256 that end 5 s later; closed: ${s.ks.stats.channelsClosed}, of these expensive: ${expensive}`);
    assert.ok(s.ks.stats.channelsClosed < 92, `control: there is no time for all\n${lost.slice(-300)}`);
    assert.equal(expensive, 2, 'whoever pays 512 sat by two channels can open cheap ones that end just before them, and take the 512 back');
  });
});

describe('a service that takes in its part of a channel at once (a seeder)', { skip: noMint, timeout: 60_000 }, () => {
  it('does so some minutes later at a mint that limits it: the closes need the swaps', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const s = await shop(clean, { sweepDelaySec: [0, 0] });
    c.stop();
    await viewers(s, 3);
    limitedBy(s.mint.url);
    c.at = END - 299_000;
    const before = s.mint.swaps;
    await s.ks.closeExpiringChannels();
    assert.equal(s.ks.stats.channelsClosed, 3);
    assert.equal(s.mint.swaps - before, 3, 'a second swap for each close: it closes half as many in time');
    const later = s.ks.pendingSweeps();
    assert.equal(later.length, 3, 'control: none of it is forgotten');
    assert.ok(later.every((x) => x.due - Date.now() >= 600_000 && x.due - Date.now() <= 1_200_000));
  });
});

describe('a watchtower, at a mint that takes 20 swaps a minute', { skip: noMint, timeout: 60_000 }, () => {
  it('closes the channel whose owner is down also when many are due whose owners have closed them', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const mint = await front(clean);
    const dir = await mkdtemp(join(tmpdir(), 'ppk-maxreview11-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    const w = await ViewerWallet.open(mint.url);
    await w.topUp(300);
    /** A close, as far as the tower is concerned: a swap. */
    const close = async () => {
      const inputs = getDecodedToken((await w.pay(2)).token, w.wallet.keyChain.getAllKeysetIds()).proofs; // (2 sat, and the fee)
      return { inputs, outputs: [OutputData.createSingleRandomData(2, w.wallet.keysetId).blindedMessage] };
    };
    const closed = [];
    for (let i = 0; i < 45; i++) closed.push(await close());
    await w.receive(getEncodedToken({ mint: mint.url, unit: 'sat', proofs: closed.flatMap((x) => x.inputs) }));
    const open = await close();
    c.stop();
    const tower = await startWatchtower({ name: 'T', dir, mintUrl: mint.url, fee: 0, checkMs: 3_600_000 });
    clean.add(() => tower.close());
    const now = Math.floor(Date.now() / 1000);
    const sk = newSecpKey().sk;
    const at = (i: number) => i.toString(16).padStart(64, '0');
    for (const [i, swap] of [...closed, open].entries()) {
      const body = JSON.stringify(signTowerUpload(sk, at(i), { balance: 2, closeBy: now + (i === 45 ? 1 : 0), swap: { inputs: swap.inputs.map((p) => ({ ...p, amount: Number(p.amount) })), outputs: swap.outputs.map((o) => ({ ...o, amount: Number(o.amount) })) } }));
      assert.equal((await fetch(`${tower.url}/tower/${towerAccount(sk)}/${at(i)}`, { method: 'POST', body })).status, 200);
    }
    oneAddress(mint);
    // From two minutes before the end, as a key server asks for by default.
    await pass(c, 120_000, [{ mint, ks: { closeExpiringChannels: () => tower.tick() } }]);
    t.diagnostic(`45 closed already, 1 not: ${JSON.stringify(tower.stats)}; swaps ${mint.swaps}, turned away ${mint.turnedAway}`);
    assert.equal(tower.stats.submitted, 1, 'each close handed in for nothing is one of the 20 swaps a minute: the time is over before it comes to the one that needs it');
    assert.equal(tower.stats.closedByOwner, 45);
  });
});

describe('a viewer who leaves while the mint takes no more swaps', { skip: noMint, timeout: 60_000 }, () => {
  it('pays only for the keys it bought, when the key server closes the channel later', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const s = await shop(clean);
    const key = await s.film(1);
    c.stop();
    const w = await ViewerWallet.open(s.mint.url);
    await w.topUp(64);
    const payer = await ChannelPayer.load(w);
    // (Signed for the whole channel at once: "ahead", in the settings.)
    assert.equal((await payer.buy(s.ks.url, key(0), 1, { capacity: 16, lifetime: LIFETIME, ahead: 16 })).res.status, 200);
    const left = w.balance;
    // (The mint has just refused something else: it is left alone for a minute.)
    limitedBy(s.mint.url);
    assert.equal((await payer.settle()).closed, 0, 'control: not closed now');
    await pass(c, 300_000, [s]);
    const soon = s.ks.stats.channelsClosed;
    await pass(c, END - 60_000, [s]);
    assert.equal(s.ks.stats.channelsClosed, 1, 'control: closed later');
    await payer.settle();
    t.diagnostic(`one key of 16 bought; back in the wallet: ${w.balance - left} sat; ${s.log.filter((l) => /closed channel|closing at/.test(l)).join('; ')}`);
    assert.ok(w.balance - left >= 13, 'it asked for the change of what it had signed for and not used, and the key server closed at all it had signed for');
    assert.equal(soon, 1, 'five minutes later the mint took swaps again, and its change waited for the channel’s end');
  });
});
