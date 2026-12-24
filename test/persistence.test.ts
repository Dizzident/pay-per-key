/**
 * A key server that restarts keeps everything that is money (GAPS E1):
 * channels and the credit already used on them, a close the mint did but the
 * server never recorded, locked proofs accepted but not yet redeemed, the
 * secrets already presented, and commission owed to sites.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { P2PKBuilder, getEncodedToken } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { encodePaymentHeader, requestCode, signCloseRequest, type ChannelOffer } from '../src/lib/channel-wire.ts';
import { SpilmanReceiver, SpilmanSender, keysetInfoFromWallet } from '../src/lib/spilman/index.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';

test('a key server restart loses no money and reopens no replays', async (t) => {
  const out = await mkdtemp(join(tmpdir(), 'ppk-persist-'));
  const creator = newSecpKey();
  const stateFile = join(out, 'state.db');
  let crash = false;
  const start = () =>
    startKeyServer({ outDir: out, mintUrl: MINT, stateFile, crashAfterMintOnce: crash, log: process.env.PPK_LOG ? (m) => console.log(`  [ks] ${m}`) : undefined, locked: { privkey: creator.sk, batchSize: 1000, minLockSeconds: 600 }, channels: { minLifetime: 1, checkMs: 3_600_000, sweepDelaySec: [0, 0] }, referralEpochSec: 0 }); // commission visible at once (epochs: sites.test.ts); swept at the close, so the crash below comes in it (a crash in a later sweep: channel-decisions.test.ts)
  let ks = await start();
  t.after(async () => {
    await ks.close().catch(() => undefined);
    await rm(out, { recursive: true, force: true });
  });
  const pkg = await packageContent({
    generateSeconds: 16, segmentSeconds: 4, title: 'persist', pricePerSegment: 1, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: out,
  });
  await writeFile(join(out, 'private', pkg.contentId, 'terms.json'), JSON.stringify({ commission: { max: 10 } }));
  const path = (i: number) => `/content/${pkg.contentId}/key/${i}`;
  const site = 'ab'.repeat(32);
  const buy = (i: number, headers: Record<string, string>) => fetch(`${ks.url}${path(i)}`, { headers: { 'X-PPK-Referrer': site, 'X-PPK-Commission': '10', ...headers } });
  // A crash, not a clean shutdown (which would redeem and close first):
  // stop answering, keep nothing in memory, start again from the same file.
  const restart = async () => {
    ks.server.closeAllConnections();
    await new Promise((r) => ks.server.close(r));
    ks = await start();
  };
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(100);

  // ---- a channel with prepaid credit: signed for 3, used 2
  const offer = (await (await fetch(`${ks.url}/channel/info`)).json()) as ChannelOffer;
  const keyset = keysetInfoFromWallet(wallet.wallet, offer.keyset_id);
  const c = await SpilmanSender.create({ receiverPubkey: offer.receiver_pubkey, mint: offer.mint, unit: offer.unit, keyset, capacity: 4, expiry_timestamp: Math.floor(Date.now() / 1000) + 3600 });
  await c.acceptFunding(await wallet.sendToOutputs(c.state.params.funding_token_amount, c.fundingOutputData()));
  assert.equal((await fetch(`${ks.url}/channel/open`, { method: 'POST', body: JSON.stringify(c.openMessage()) })).status, 200);
  const payHeader = async (balance: number, p?: string) =>
    encodePaymentHeader({ ...(await c.pay(balance)), ...(p && { code: requestCode(c.channel.channelSecret, c.channelId, p, balance) }) });
  assert.equal((await buy(0, { 'X-PPK-Channel': await payHeader(3) })).status, 200, 'one signature prepays three keys');
  assert.equal((await buy(1, { 'X-PPK-Channel': await payHeader(3, path(1)) })).status, 200, 'the second from credit');

  // ---- locked proofs accepted offline, not yet redeemed
  const lock = new P2PKBuilder().addLockPubkey(creator.pk).lockUntil(Math.floor(Date.now() / 1000) + 7200).addRefundPubkey(newSecpKey().pk).toOptions();
  const lockedToken = getEncodedToken({ mint: MINT, unit: 'sat', proofs: await wallet.lockOut(2, lock, [2]) });
  assert.equal((await buy(2, { 'X-Cashu': lockedToken })).status, 200);
  assert.equal(ks.stats.pendingLocked, 1);

  await restart();

  const st = (await (await fetch(`${ks.url}/channel/${c.channelId}`)).json()) as { balance: number; consumed: number; closed: unknown };
  assert.deepEqual([st.balance, st.consumed, st.closed], [3, 2, null], 'the channel, its signed balance and the credit used are all back');
  assert.equal((await buy(2, { 'X-PPK-Channel': await payHeader(3, path(2)) })).status, 200, 'the last prepaid key');
  const over = await buy(3, { 'X-PPK-Channel': await payHeader(3, path(3)) });
  assert.equal(over.status, 400, 'the same credit cannot be spent twice across a restart');
  assert.match(await over.text(), /must cover 4/);
  const replay = await buy(3, { 'X-Cashu': lockedToken });
  assert.equal(replay.status, 400);
  assert.match(await replay.text(), /already presented/, 'a locked proof cannot be replayed after a restart');
  assert.equal(ks.stats.pendingLocked, 1, 'the accepted locked proof is still waiting to be redeemed');
  const earnedBefore = ks.stats.earned;
  await ks.flush();
  assert.deepEqual([ks.stats.pendingLocked, ks.stats.earned - earnedBefore], [0, 1], 'and is redeemed after the restart (2 sat less the 1-sat mint fee)');
  const owed = (await (await fetch(`${ks.url}/referrals/${site}`)).json()) as { owedMsat: number };
  assert.equal(owed.owedMsat, 4 * 100, 'commission owed to the site survived (10% of four 1-sat keys)');

  // ---- the mint closes the channel but the server crashes before recording it:
  // done here by hand with the creator's key, as the server would have.
  const byHand = new SpilmanReceiver(creator.sk, { keysets: [{ ...keyset, mint: offer.mint }], minLifetimeSec: 0, closeMarginSec: 0 });
  byHand.receive({ open: c.openMessage(), payment: await c.pay(3) });
  await byHand.close(c.channelId, wallet.wallet);
  await restart();
  // And the server crashes once more at the worst moment: the mint has
  // swapped its outputs into the server's wallet, nothing is saved yet.
  crash = true;
  await restart();
  crash = false;
  const purseBefore = ks.purse();
  const before = ks.stats.earned;
  // The payer asks for the close (as it does when leaving a video).
  const sig = signCloseRequest(c.channelId, c.state.sender_secret_key);
  const closeReq = await fetch(`${ks.url}/channel/${c.channelId}/close`, { method: 'POST', body: JSON.stringify({ sig }) });
  assert.equal(closeReq.status, 503, 'the crash: the mint paid the server, the server saved nothing');
  assert.equal(ks.stats.earned - before, 0);
  await restart();
  const lost = (await (await fetch(`${ks.url}/channel/${c.channelId}`)).json()) as { closed: unknown };
  assert.equal(lost.closed, null, 'after the restart the channel still looks open');
  const retry = await fetch(`${ks.url}/channel/${c.channelId}/close`, { method: 'POST', body: JSON.stringify({ sig }) });
  assert.equal(retry.status, 200, await retry.clone().text());
  // The sweep's outputs were recovered at start-up (deterministic secrets),
  // and the channel's own outputs again from the mint; their second sweep is
  // refused as already spent, so the money is counted once, in the purse.
  assert.ok(ks.purse() - purseBefore >= 3, `the 3 sat signed reached the purse despite two crashes (+${ks.purse() - purseBefore} sat)`);
  const after = (await (await fetch(`${ks.url}/channel/${c.channelId}`)).json()) as { closed: { balance: number } | null };
  assert.equal(after.closed?.balance, 3, 'recorded as closed at the signed balance');
});
