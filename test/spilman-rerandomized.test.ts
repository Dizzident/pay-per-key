/**
 * NUT-XX RERANDOMIZED commitment mode against a mint with NUT-03 PR #463
 * (cashubtc/nutshell PR #1220 at b7e5bf0, `npm run mint:build:rr` then
 * `npm run mint:start:rr`: 127.0.0.1:3341). Skipped if that mint is down or
 * does not advertise `nuts["3"].rerandomize`.
 *
 * The attack of test/spilman-close-blocking.test.ts (Alice has the mint sign
 * one of her own commitment outputs before Charlie closes) is run again here
 * on a rerandomized channel: the close must go through and pay Charlie his
 * full balance. The same attack on an ordinary channel on this same mint
 * still blocks the close: the mint has not merely stopped refusing outputs
 * it signed before.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { Amount, MintQuoteState, SigAll, Wallet, type Proof } from '@cashu/cashu-ts';
import {
  SpilmanReceiver,
  SpilmanSender,
  checkFundingSpend,
  countSignedOutputs,
  keysetInfoFromWallet,
  pubkeyOf,
  type ReceiverPolicy,
  type TrustedKeyset,
} from '../src/lib/spilman/index.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ChannelPayer, chooseCommitmentMode } from '../src/lib/channel-payer.ts';
import { encodePaymentHeader, signCloseRequest, type ChannelOffer, type CloseReply } from '../src/lib/channel-wire.ts';
import { startWatchtower, towerAccount } from '../src/tube/watchtower.ts';

const MINT = process.env.PPK_MINT_RR ?? 'http://127.0.0.1:3341';
const info = (await fetch(`${MINT}/v1/info`).then(
  (r) => (r.ok ? r.json() : undefined),
  () => undefined,
)) as { nuts?: Record<string, { rerandomize?: boolean }> } | undefined;
const skip = !info ? `no mint at ${MINT} (npm run mint:start:rr)` : info.nuts?.['3']?.rerandomize !== true ? `the mint at ${MINT} does not advertise rerandomized swaps` : false;
const log = process.env.PPK_LOG ? (tag: string) => (m: string) => console.log(`  [${tag}] ${m}`) : () => undefined;
const total = (ps: { amount: { toNumber(): number } }[]) => ps.reduce((s, p) => s + p.amount.toNumber(), 0);
const now = () => Math.floor(Date.now() / 1000);
const randomSk = () => bytesToHex(secp256k1.utils.randomSecretKey());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function topUp(wallet: Wallet, amount: number): Promise<Proof[]> {
  const quote = await wallet.createMintQuoteBolt11(amount);
  for (const deadline = Date.now() + 30_000; ; ) {
    const q = await wallet.checkMintQuoteBolt11(quote.quote);
    if (q.state === MintQuoteState.PAID || q.state === MintQuoteState.ISSUED) break;
    if (Date.now() > deadline) throw new Error('invoice not paid');
    await sleep(200);
  }
  return wallet.mintProofsBolt11(amount, quote.quote);
}

describe('mode selection (no mint)', () => {
  it('auto picks rerandomized only when the mint advertises it and the receiver accepts it', () => {
    assert.equal(chooseCommitmentMode('auto', true, { commitment_modes: ['rerandomized', 'ordinary'] }), 'rerandomized');
    assert.equal(chooseCommitmentMode('auto', false, { commitment_modes: ['rerandomized', 'ordinary'] }), 'ordinary');
    assert.equal(chooseCommitmentMode('auto', true, {}), 'ordinary', 'an older receiver (no commitment_modes) takes ordinary only');
    assert.equal(chooseCommitmentMode('auto', true, { commitment_modes: ['ordinary'] }), 'ordinary');
    assert.throws(() => chooseCommitmentMode('auto', false, { commitment_modes: ['rerandomized'] }), /accepts only rerandomized/);
    assert.throws(() => chooseCommitmentMode('rerandomized', false, { commitment_modes: ['rerandomized', 'ordinary'] }), /does not advertise/);
    assert.throws(() => chooseCommitmentMode('ordinary', true, { commitment_modes: ['rerandomized'] }), /does not accept/);
    assert.equal(chooseCommitmentMode('ordinary', true, { commitment_modes: ['rerandomized', 'ordinary'] }), 'ordinary');
  });
});

describe('NUT-XX rerandomized mode against a NUT-03 #463 mint', { skip }, () => {
  const CAPACITY = 50;
  const BALANCE = 35;

  async function wallets() {
    const aliceWallet = new Wallet(MINT, { unit: 'sat' });
    const charlieWallet = new Wallet(MINT, { unit: 'sat' });
    await aliceWallet.loadMint();
    await charlieWallet.loadMint();
    return { aliceWallet, charlieWallet, keyset: keysetInfoFromWallet(charlieWallet) };
  }

  /** As in spilman-close-blocking.test.ts: Alice funds, Charlie accepts BALANCE offline, then (optionally) Alice pre-signs one of her own commitment outputs. */
  async function setup(o: { attack: boolean; lifetimeSec: number; mode?: 'ordinary' | 'rerandomized'; policy?: Partial<ReceiverPolicy> }) {
    const { aliceWallet, charlieWallet, keyset } = await wallets();
    assert.equal(keyset.rerandomize, true, 'the keyset is marked: its mint advertises rerandomized swaps');
    let pool = await topUp(aliceWallet, 200);
    const charlieSk = randomSk();
    const alice = await SpilmanSender.create({ receiverPubkey: pubkeyOf(charlieSk), mint: MINT, unit: 'sat', keyset, capacity: CAPACITY, expiry_timestamp: now() + o.lifetimeSec, ...(o.mode && { commitmentMode: o.mode }) });
    pool = (await alice.fund(aliceWallet, pool)).keep;
    const charlie = new SpilmanReceiver(charlieSk, { keysets: [keyset], minLifetimeSec: 2, closeMarginSec: 1, maxCapacity: 10_000, ...o.policy });
    const accepted = charlie.receive({ open: alice.openMessage(), payment: await alice.pay(BALANCE) });
    assert.equal(accepted.balance, BALANCE);

    let attackCost = 0;
    if (o.attack) {
      const target = alice.channel.commitmentOutputs(BALANCE).find((x) => x.context === 'sender')!;
      const before = total(pool);
      const { keep, send } = await aliceWallet.ops.send(target.amount, pool).asCustom([alice.channel.outputData(target)]).run();
      pool = keep;
      assert.equal(send.length, 1, 'the mint signed the pre-computed (original) commitment output for Alice');
      try {
        pool.push(...(await alice.sweep(aliceWallet, send)));
      } catch {
        /* dust */
      }
      attackCost = before - total(pool);
      assert.equal(await countSignedOutputs(charlieWallet, [alice.channel.blindedMessage(target)]), 1, 'the original point is signed at the mint');
    }
    return { alice, charlie, aliceWallet, charlieWallet, keyset, attackCost };
  }

  it('the blocked-close attack does NOT block a rerandomized close: Charlie gets his full balance', async () => {
    const { alice, charlie, aliceWallet, charlieWallet, attackCost } = await setup({ attack: true, lifetimeSec: 3600, policy: { outputCheck: {} } });
    assert.equal(alice.state.params.commitment_mode, 'rerandomized', 'picked by default on this mint');
    const alloc = alice.channel.allocation(BALANCE);

    // The output check (on in this policy) does not misfire on a rerandomized channel.
    assert.equal(await charlie.checkCommitment(alice.channelId, charlieWallet), 'clean');
    assert.equal(charlie.state.channels[alice.channelId]!.status, 'open');

    // No downgrade: the mint refuses the rerandomized authorization on an
    // ordinary swap, and ordinary authorization on a rerandomized swap.
    const { swap } = charlie.closeSwapRequest(alice.channelId);
    assert.equal(swap.rerandomize, true);
    const post = (body: unknown) => fetch(`${MINT}/v1/swap`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const asOrdinary = await post({ inputs: swap.inputs, outputs: swap.outputs });
    assert.ok(!asOrdinary.ok, 'rerandomized signatures do not authorize an ordinary swap');
    assert.match(await asOrdinary.text(), /signature/i);
    const ch = alice.channel;
    const digest = SigAll.computeDigests(alice.state.funding.map((f) => ({ secret: f.secret, C: f.C })), swap.outputs.map((o) => ({ amount: Amount.from(o.amount), id: o.id, B_: o.B_ }))).v0;
    const sigs = [ch.signDigest(digest, ch.stage1SecretKey('sender', alice.state.sender_secret_key)), ch.signDigest(digest, ch.stage1SecretKey('receiver', (charlie as unknown as { secretKey: string }).secretKey))];
    const ordinaryAuth = await post({ ...swap, inputs: swap.inputs.map((p, i) => ({ ...p, ...(i === 0 && { witness: JSON.stringify({ signatures: sigs }) }) })) });
    assert.ok(!ordinaryAuth.ok, 'ordinary signatures do not authorize a rerandomized swap');
    assert.match(await ordinaryAuth.text(), /signature/i);
    assert.equal(await alice.fundingState(aliceWallet), 'unspent');

    // THE CLAIM: after accepting a payment, Charlie can close.
    const { proofs, notice } = await charlie.close(alice.channelId, charlieWallet);
    assert.equal(total(proofs), alloc.receiver, `Charlie's commitment outputs: ${total(proofs)} sat`);
    assert.match(notice.rerandomization_r ?? '', /^[0-9a-f]{64}$/);
    const spend = await checkFundingSpend(aliceWallet.mint, alice.state.funding);
    assert.deepEqual(spend, { state: 'spent', randomness: notice.rerandomization_r }, 'every funding input reports the same R (NUT-07)');
    assert.equal(charlie.state.channels[alice.channelId]!.close?.randomness, notice.rerandomization_r);
    const swept = await charlie.sweep(alice.channelId, charlieWallet, proofs);
    assert.ok(total(swept) >= BALANCE, `after the stage-2 sweep Charlie holds ${total(swept)} sat for a ${BALANCE}-sat balance`);
    assert.equal(total(swept), alloc.receiverAfterSweep);

    // Alice gets her side from the notice.
    const mine = await alice.acceptCloseNotice(aliceWallet, notice);
    assert.equal(total(mine), alloc.sender);
    const back = await alice.sweep(aliceWallet, mine);
    console.log(`    rerandomized: Alice pre-signed an original output (cost ${attackCost} sat); Charlie closed anyway: ${total(swept)} sat for a ${BALANCE}-sat balance; Alice swept ${total(back)} sat of change`);
  });

  it('control on the same mint: the same attack still blocks an ORDINARY channel (11003)', async () => {
    const { alice, charlie, charlieWallet } = await setup({ attack: true, lifetimeSec: 3600, mode: 'ordinary' });
    assert.equal(alice.state.params.commitment_mode, undefined);
    const err = await charlie.close(alice.channelId, charlieWallet).then(
      () => undefined,
      (e: Error & { code?: number }) => e,
    );
    assert.ok(err, 'the ordinary close fails');
    assert.equal(err.code, 11003, err.message);
  });

  it('a close posted by someone else (a watchtower), with the attack: both parties recover from NUT-07 R and NUT-09', async () => {
    const { alice, charlie, aliceWallet, charlieWallet } = await setup({ attack: true, lifetimeSec: 3600 });
    const alloc = alice.channel.allocation(BALANCE);
    const { balance, swap } = charlie.closeSwapRequest(alice.channelId);
    const res = await fetch(`${MINT}/v1/swap`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(swap) });
    assert.ok(res.ok, await res.clone().text());
    const { rerandomization_r } = (await res.json()) as { rerandomization_r?: string };
    assert.match(rerandomization_r ?? '', /^[0-9a-f]{64}$/, 'the response carries R');

    // Charlie never saw that response.
    const got = await charlie.recoverClose(alice.channelId, charlieWallet);
    assert.equal(got.balance, balance);
    assert.equal(total(got.proofs), alloc.receiver);
    assert.equal(charlie.state.channels[alice.channelId]!.close?.randomness, rerandomization_r);
    assert.ok(total(await charlie.sweep(alice.channelId, charlieWallet, got.proofs)) >= BALANCE);
    // Nor did Alice.
    const r = await alice.recover(aliceWallet);
    assert.equal(r.status, 'closed');
    assert.equal(total((r as { proofs: Proof[] }).proofs), alloc.sender);
    assert.deepEqual((await alice.restoreAt(aliceWallet, BALANCE)).map((p) => p.C), (r as { proofs: Proof[] }).proofs.map((p) => p.C));
  });

  it('refund after expiry is an ordinary swap: Charlie’s recovery reports no close, Alice recovers her refund', async () => {
    const LIFETIME = 8;
    const { alice, charlie, aliceWallet, charlieWallet } = await setup({ attack: false, lifetimeSec: LIFETIME });
    await sleep((alice.state.params.expiry_timestamp - now() + 2) * 1000);
    const refund = await alice.reclaim(aliceWallet);
    assert.ok(total(refund) > 0);
    assert.deepEqual(await checkFundingSpend(aliceWallet.mint, alice.state.funding), { state: 'spent' }, 'no R on a refund');
    await assert.rejects(charlie.recoverClose(alice.channelId, charlieWallet), /ordinary swap \(a refund\)/);
    const r = await alice.recover(aliceWallet);
    assert.equal(r.status, 'refunded');
  });

  it('who accepts which mode: requireRerandomized, and rerandomized only where the mint advertises it', async () => {
    const { keyset } = await wallets();
    const charlieSk = randomSk();
    const plain: TrustedKeyset = { ...keyset, rerandomize: undefined };
    const create = (k: TrustedKeyset, mode?: 'ordinary' | 'rerandomized') =>
      SpilmanSender.create({ receiverPubkey: pubkeyOf(charlieSk), mint: MINT, unit: 'sat', keyset: k, capacity: 10, expiry_timestamp: now() + 3600, ...(mode && { commitmentMode: mode }) });
    assert.equal((await create(plain)).state.params.commitment_mode, undefined, 'ordinary by default where the mint does not advertise it');
    await assert.rejects(create(plain, 'rerandomized'), (e: Error & { code?: string }) => e.code === 'unsupported_mode');
    const ordinary = await create(keyset, 'ordinary');
    const rr = await create(keyset);
    // Charlie's checks of the mode come before anything about the funding.
    const open = (s: SpilmanSender) => ({ params: s.state.params, funding: [] });
    const strict = new SpilmanReceiver(charlieSk, { keysets: [keyset], minLifetimeSec: 2, closeMarginSec: 1, requireRerandomized: true });
    assert.throws(() => strict.openChannel(open(ordinary)), (e: Error & { code?: string }) => e.code === 'mode_required');
    assert.throws(() => strict.openChannel(open(rr)), (e: Error & { code?: string }) => e.code === 'bad_funding', 'past the mode check');
    const unaware = new SpilmanReceiver(charlieSk, { keysets: [plain], minLifetimeSec: 2, closeMarginSec: 1 });
    assert.throws(() => unaware.openChannel(open(rr)), (e: Error & { code?: string }) => e.code === 'unsupported_mode', 'a rerandomized channel on a keyset not known to rerandomize');
  });
});

describe('key server and watchtower on a NUT-03 #463 mint', { skip }, () => {
  let out: string;
  let pkg: PackageResult;
  let wallet: ViewerWallet;
  const creator = newSecpKey();
  let ksUrl = '';
  const keyUrl = (i: number, server = ksUrl) => `${server}/content/${pkg.contentId}/key/${i}`;

  before(async () => {
    out = await mkdtemp(join(tmpdir(), 'ppk-rr-'));
    pkg = await packageContent({
      generateSeconds: 16, segmentSeconds: 4, title: 'rr', pricePerSegment: 1, unit: 'sat',
      keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: out,
    });
    wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(300);
  });
  after(async () => {
    await rm(out, { recursive: true, force: true });
  });

  it('a payer who pre-signs a commitment output is no threat: not flagged, the close pays the key server', async (t) => {
    // The key servers here sweep at the close (sweepDelaySec [0, 0]): their purses are checked right after it. Sweeping
    // later is checked in test/channel-decisions.test.ts and, after a watchtower's close, test/channel-guard.test.ts.
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', log: log('ks'), channels: { privkey: creator.sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, maxUnverifiedIncrease: 0, sweepDelaySec: [0, 0] } });
    t.after(() => ks.close());
    ksUrl = ks.url;
    const offer = (await (await fetch(`${ks.url}/channel/info`)).json()) as ChannelOffer;
    assert.deepEqual(offer.commitment_modes, ['rerandomized', 'ordinary']);
    const aliceSk = newSecpKey().sk;
    const alice = await SpilmanSender.create({
      receiverPubkey: offer.receiver_pubkey, mint: offer.mint, unit: offer.unit, keyset: keysetInfoFromWallet(wallet.wallet, offer.keyset_id),
      capacity: 4, expiry_timestamp: now() + 3600, senderSecretKey: aliceSk,
    });
    assert.equal(alice.state.params.commitment_mode, 'rerandomized');
    await alice.acceptFunding(await wallet.sendToOutputs(alice.state.params.funding_token_amount, alice.fundingOutputData()));
    assert.equal((await fetch(`${ks.url}/channel/open`, { method: 'POST', body: JSON.stringify(alice.openMessage()) })).status, 200);
    const buy = async (i: number, balance: number) => fetch(keyUrl(i), { headers: { 'X-PPK-Channel': encodePaymentHeader(await alice.pay(balance)) } });

    assert.equal((await buy(0, 1)).status, 200);
    const target = alice.channel.commitmentOutputs(3).find((o) => o.context === 'sender')!;
    await wallet.sendToOutputs(target.amount, [alice.channel.outputData(target)]);
    assert.equal((await buy(1, 2)).status, 200);
    assert.equal((await buy(2, 3)).status, 200);
    await ks.checkChannelOutputs();
    assert.equal(ks.stats.channelsBlocked, 0, 'nothing to flag: this cannot block a rerandomized close');

    const before = ks.purse();
    const res = await fetch(`${ks.url}/channel/${alice.channelId}/close`, { method: 'POST', body: JSON.stringify({ sig: signCloseRequest(alice.channelId, aliceSk) }) });
    assert.equal(res.status, 200, await res.clone().text());
    const reply = (await res.json()) as CloseReply;
    assert.equal(reply.balance, 3);
    assert.ok(reply.executed && reply.rerandomization_r);
    assert.equal(ks.stats.channelsClosed, 1);
    assert.ok(ks.purse() - before >= 2, `the key server got its 3 sat less fees (+${ks.purse() - before})`);
    assert.ok(total(await alice.acceptCloseNotice(wallet.wallet, reply)) > 0, 'and the payer its change');
  });

  it('closeAbove leaves rerandomized channels alone unless capRerandomized; requireRerandomized offers only that mode', async (t) => {
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', log: log('ks'), channels: { privkey: creator.sk, minLifetime: 1, checkMs: 3_600_000, closeAbove: 2, sweepDelaySec: [0, 0] } });
    t.after(() => ks.close());
    ksUrl = ks.url;
    const payer = await ChannelPayer.load(wallet);
    const want = { capacity: 8, lifetime: 3600 };
    for (let i = 0; i < 3; i++) assert.equal((await payer.buy(ks.url, keyUrl(i), 1, want)).res.status, 200);
    assert.deepEqual(payer.list().map((c) => c.mode), ['rerandomized']);
    await sleep(500);
    assert.equal(ks.stats.channelsClosed, 0, 'not closed at 2: a rerandomized close cannot be blocked');
    assert.equal((await payer.settle(ks.url)).closed, 1);

    const capped = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', log: log('ks2'), channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, closeAbove: 2, capRerandomized: true, requireRerandomized: true, sweepDelaySec: [0, 0] } });
    t.after(() => capped.close());
    ksUrl = capped.url;
    assert.deepEqual(((await (await fetch(`${capped.url}/channel/info`)).json()) as ChannelOffer).commitment_modes, ['rerandomized']);
    const ordinaryPayer = await ChannelPayer.load(wallet, undefined, { commitmentMode: 'ordinary' });
    await assert.rejects(ordinaryPayer.buy(capped.url, keyUrl(0), 1, want), /does not accept/);
    for (let i = 0; i < 2; i++) assert.equal((await payer.buy(capped.url, keyUrl(i), 1, want)).res.status, 200);
    for (const deadline = Date.now() + 10_000; capped.stats.channelsClosed < 1; await sleep(100)) assert.ok(Date.now() < deadline, 'closed at 2 with capRerandomized');
  });

  it('a watchtower closes a rerandomized channel of a key server that died, and the restarted server recovers its money', async (t) => {
    const towerDir = await mkdtemp(join(tmpdir(), 'ppk-tower-rr-'));
    const tower = await startWatchtower({ name: 'tower', dir: towerDir, mintUrl: MINT, fee: 1, checkMs: 300, log: log('tower') });
    const stateFile = join(out, 'tower-ks-rr.db');
    const accountSk = newSecpKey().sk;
    const start = (closeMarginSec = 2) =>
      startKeyServer({
        outDir: out, mintUrl: MINT, stateFile, log: log('ks'),
        channels: { privkey: creator.sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, closeMarginSec, watchtower: { url: tower.url, accountSk, everyMs: 3_600_000, leadSec: 22 }, sweepDelaySec: [0, 0] },
      });
    let ks = await start();
    ksUrl = ks.url;
    t.after(async () => {
      await ks.close().catch(() => undefined);
      await tower.close();
      await rm(towerDir, { recursive: true, force: true });
    });
    const { token } = await wallet.pay(4);
    assert.equal((await fetch(keyUrl(3), { headers: { 'X-Cashu': token } })).status, 200);

    const payer = await ChannelPayer.load(wallet);
    const want = { capacity: 4, lifetime: 30, margin: 1 };
    for (let i = 0; i < 2; i++) assert.equal((await payer.buy(ks.url, keyUrl(i), 1, want)).res.status, 200);
    const [ch] = payer.list().filter((c) => c.state === 'open' && c.keyServer === ks.url);
    assert.equal(ch!.mode, 'rerandomized');
    await ks.uploadToTower();
    const info = (await (await fetch(`${tower.url}/tower/info`)).json()) as { watching: number };
    assert.equal(info.watching, 1);

    ks.server.closeAllConnections();
    await new Promise((r) => ks.server.close(r));
    const status = async () => (await fetch(`${tower.url}/tower/${towerAccount(accountSk)}/${ch!.channelId}`).then((r) => r.json())) as { status: string; detail?: string };
    for (const deadline = Date.now() + 20_000; (await status()).status !== 'submitted'; ) {
      const s = await status();
      assert.notEqual(s.status, 'failed', s.detail);
      assert.ok(Date.now() < deadline, 'the tower closed the channel in time');
      await sleep(300);
    }
    assert.ok(now() < ch!.expiry, 'before expiry');

    // It comes back with the channel inside its close margin. (No periodic
    // output check runs for rerandomized channels: the key server finds the
    // tower's close when it closes the channel itself.)
    ks = await start(60);
    ksUrl = ks.url;
    const before = ks.purse();
    await ks.checkChannelOutputs();
    assert.equal(ks.purse(), before, 'the periodic check skips rerandomized channels');
    await ks.closeExpiringChannels();
    const st = (await (await fetch(`${ks.url}/channel/${ch!.channelId}`)).json()) as { closed: { balance: number; executed: boolean } | null };
    assert.equal(st.closed?.balance, 2, 'recorded as closed at the balance the tower held');
    assert.ok(ks.purse() - before >= 1, `recovered via NUT-07 R + NUT-09 (+${ks.purse() - before})`);
    const w0 = wallet.balance;
    assert.equal((await payer.settle()).closed, 1);
    assert.ok(wallet.balance > w0, 'the payer’s change came back too');
  });
});
