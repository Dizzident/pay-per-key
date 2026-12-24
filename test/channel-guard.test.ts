/**
 * A key server's channels under attack and under failure: a payer who
 * blocks the close is detected and cut off, and a watchtower closes the
 * channels of a key server that died, which recovers its money on restart.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ChannelPayer, type ChannelPayerOptions } from '../src/lib/channel-payer.ts';
import { encodePaymentHeader, type ChannelOffer } from '../src/lib/channel-wire.ts';
import { SpilmanSender, keysetInfoFromWallet } from '../src/lib/spilman/index.ts';
import { startWatchtower, towerAccount } from '../src/tube/watchtower.ts';
/** Change swept at the close: these tests check the wallet right after a settle (the default sweeps later: review 2026-12-23, item 6). */
const SWEEP_NOW: ChannelPayerOptions = { changeDelaySec: [0, 0] };

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/keysets`).then((r) => r.ok, () => false);
const log = process.env.PPK_LOG ? (tag: string) => (m: string) => console.log(`  [${tag}] ${m}`) : () => undefined;

describe('channels under attack and failure (needs a local test mint)', { skip: up ? false : `no mint at ${MINT}` }, () => {
  let out: string;
  let pkg: PackageResult;
  let wallet: ViewerWallet;
  const creator = newSecpKey();
  let ksUrl = '';
  const keyUrl = (i: number, server = ksUrl) => `${server}/content/${pkg.contentId}/key/${i}`;

  before(async () => {
    out = await mkdtemp(join(tmpdir(), 'ppk-guard-'));
    pkg = await packageContent({
      generateSeconds: 16, segmentSeconds: 4, title: 'guard', pricePerSegment: 1, unit: 'sat',
      keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: out,
    });
    wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(300);
  });
  after(async () => {
    await rm(out, { recursive: true, force: true });
  });

  it('detects a payer who blocks the close, refuses its further payments, and counts it', async (t) => {
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', log: log('ks'), channels: { privkey: creator.sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    t.after(() => ks.close());
    ksUrl = ks.url;
    const offer = (await (await fetch(`${ks.url}/channel/info`)).json()) as ChannelOffer;
    const alice = await SpilmanSender.create({
      receiverPubkey: offer.receiver_pubkey, mint: offer.mint, unit: offer.unit, keyset: keysetInfoFromWallet(wallet.wallet, offer.keyset_id),
      capacity: 4, expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
    });
    await alice.acceptFunding(await wallet.sendToOutputs(alice.state.params.funding_token_amount, alice.fundingOutputData()));
    assert.equal((await fetch(`${ks.url}/channel/open`, { method: 'POST', body: JSON.stringify(alice.openMessage()) })).status, 200);
    const buy = async (i: number, balance: number) => fetch(keyUrl(i), { headers: { 'X-PPK-Channel': encodePaymentHeader(await alice.pay(balance)) } });

    assert.equal((await buy(0, 1)).status, 200, 'the first payment, checked at the mint: clean');
    // The attack: Alice has the mint sign one of her own outputs of the commitment at 2, then buys with it.
    const target = alice.channel.commitmentOutputs(2).find((o) => o.context === 'sender')!;
    await wallet.sendToOutputs(target.amount, [alice.channel.outputData(target)]);
    assert.equal((await buy(1, 2)).status, 200, 'accepted offline: nothing is checked between checks');
    await ks.checkChannelOutputs(); // the periodic check
    assert.equal(ks.stats.channelsBlocked, 1);
    const refused = await buy(2, 3);
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /channel blocked/);
    assert.equal(ks.stats.keysSold, 2, 'nothing more was sold on it');
  });

  it('with maxUnverifiedIncrease 0, every new balance is checked before the key goes out', async (t) => {
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', log: log('ks'), channels: { privkey: creator.sk, minLifetime: 1, checkMs: 3_600_000, maxUnverifiedIncrease: 0 } });
    t.after(() => ks.close());
    ksUrl = ks.url;
    const offer = (await (await fetch(`${ks.url}/channel/info`)).json()) as ChannelOffer;
    const alice = await SpilmanSender.create({
      receiverPubkey: offer.receiver_pubkey, mint: offer.mint, unit: offer.unit, keyset: keysetInfoFromWallet(wallet.wallet, offer.keyset_id),
      capacity: 4, expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
    });
    await alice.acceptFunding(await wallet.sendToOutputs(alice.state.params.funding_token_amount, alice.fundingOutputData()));
    await fetch(`${ks.url}/channel/open`, { method: 'POST', body: JSON.stringify(alice.openMessage()) });
    assert.equal((await fetch(keyUrl(0), { headers: { 'X-PPK-Channel': encodePaymentHeader(await alice.pay(1)) } })).status, 200);
    const target = alice.channel.commitmentOutputs(2).find((o) => o.context === 'sender')!;
    await wallet.sendToOutputs(target.amount, [alice.channel.outputData(target)]);
    const r = await fetch(keyUrl(1), { headers: { 'X-PPK-Channel': encodePaymentHeader(await alice.pay(2)) } });
    assert.equal(r.status, 400);
    assert.match(await r.text(), /channel blocked/);
    assert.equal(ks.stats.keysSold, 1, 'the key for the blocked balance was never released');
  });

  it('closeAbove caps what one channel can hold: the payer carries on in a new one', async (t) => {
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', log: log('ks'), channels: { privkey: creator.sk, minLifetime: 1, checkMs: 3_600_000, closeAbove: 2 } });
    t.after(() => ks.close());
    ksUrl = ks.url;
    const payer = await ChannelPayer.load(wallet, undefined, SWEEP_NOW);
    const want = { capacity: 8, lifetime: 3600 };
    for (let i = 0; i < 2; i++) assert.equal((await payer.buy(ks.url, keyUrl(i), 1, want)).res.status, 200);
    for (const deadline = Date.now() + 10_000; ks.stats.channelsClosed < 1; await new Promise((r) => setTimeout(r, 100))) assert.ok(Date.now() < deadline, 'closed at 2');
    const third = await payer.buy(ks.url, keyUrl(2), 1, want);
    assert.equal(third.res.status, 200);
    assert.ok(third.opened, 'through a new channel');
    // The capped channel's change is collected as that purchase goes through (review R6), or by this settle if the
    // collection took longer than the purchase waits for it.
    const closed = (await payer.settle(ks.url)).closed;
    assert.ok(closed === 1 || closed === 2, `closed ${closed}`);
    assert.deepEqual(payer.list(), [], 'both channels settled and forgotten');
  });

  it('a watchtower closes the channels of a key server that died, and the restarted server recovers its money', async (t) => {
    const towerDir = await mkdtemp(join(tmpdir(), 'ppk-tower-'));
    const tower = await startWatchtower({ name: 'tower', dir: towerDir, mintUrl: MINT, fee: 1, checkMs: 300, log: log('tower') });
    const stateFile = join(out, 'tower-ks.db');
    const accountSk = newSecpKey().sk;
    const start = () =>
      startKeyServer({
        outDir: out, mintUrl: MINT, stateFile, log: log('ks'),
        // Its part of a close is swept 1 to 2 s later (standing for the default 10 minutes to 12 hours).
        channels: { privkey: creator.sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, closeMarginSec: 2, sweepDelaySec: [1, 2], watchtower: { url: tower.url, accountSk, everyMs: 3_600_000, leadSec: 22 } },
      });
    let ks = await start();
    ksUrl = ks.url;
    t.after(async () => {
      await ks.close().catch(() => undefined);
      await tower.close();
      await rm(towerDir, { recursive: true, force: true });
    });
    // Some float for the tower's fee: a key bought with a plain token.
    const { token } = await wallet.pay(4);
    assert.equal((await fetch(keyUrl(3), { headers: { 'X-Cashu': token } })).status, 200);
    const purse0 = ks.purse();
    assert.ok(purse0 >= 2);

    // Two keys over a short channel (30 s); the tower is to close it 22 s before expiry.
    const payer = await ChannelPayer.load(wallet, undefined, SWEEP_NOW);
    const want = { capacity: 4, lifetime: 30, margin: 1 };
    for (let i = 0; i < 2; i++) assert.equal((await payer.buy(ks.url, keyUrl(i), 1, want)).res.status, 200);
    await ks.uploadToTower();
    const info = (await (await fetch(`${tower.url}/tower/info`)).json()) as { watching: number; earned: number };
    assert.deepEqual([info.watching, info.earned], [1, 1], 'watched, fee paid');
    assert.ok(ks.purse() < purse0, 'from the purse');

    // The key server dies for good (no clean shutdown: nothing is closed).
    ks.server.closeAllConnections();
    await new Promise((r) => ks.server.close(r));
    const [ch] = payer.list();
    const status = async () => (await fetch(`${tower.url}/tower/${towerAccount(accountSk)}/${ch!.channelId}`).then((r) => r.json())) as { status: string };
    for (const deadline = Date.now() + 20_000; (await status()).status !== 'submitted'; ) {
      assert.ok(Date.now() < deadline, 'the tower closed the channel in time');
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.ok(Math.floor(Date.now() / 1000) < ch!.expiry, 'before expiry');

    // The key server comes back and finds the channel closed: it recovers its outputs from the mint.
    ks = await start();
    ksUrl = ks.url;
    const before = ks.purse();
    await ks.checkChannelOutputs();
    const st = (await (await fetch(`${ks.url}/channel/${ch!.channelId}`)).json()) as { closed: { balance: number; executed: boolean } | null };
    assert.equal(st.closed?.balance, 2, 'recorded as closed at the balance the tower held');
    // Its outputs are swept later, as any close's are (amounts (a)): kept until then, then in the purse.
    assert.deepEqual(ks.pendingSweeps().map((p) => [p.channelId, p.amount >= 2]), [[ch!.channelId, true]], 'recovered, to sweep later');
    assert.equal(ks.purse(), before, 'not swept at once');
    for (const deadline = Date.now() + 10_000; ks.purse() === before; await new Promise((r) => setTimeout(r, 100))) assert.ok(Date.now() < deadline, 'swept within its delay');
    assert.ok(ks.purse() - before >= 1, `the 2 sat reached the purse (+${ks.purse() - before})`);
    assert.deepEqual(ks.pendingSweeps(), []);
    // And the viewer gets its change back too, from the mint.
    const w0 = wallet.balance;
    assert.equal((await payer.settle()).closed, 1); // (the key server came back on another port: the mint has what we need)
    assert.ok(wallet.balance > w0, 'change came back');
  });
});
