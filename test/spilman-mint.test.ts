/**
 * NUT-XX Spilman channels end to end against the local Nutshell test mint
 * (FakeWallet, V2 keyset, input_fee_ppk 100). Skipped if the mint is down.
 */
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { MintQuoteState, Wallet, type Proof } from '@cashu/cashu-ts';
import {
  SpilmanReceiver,
  SpilmanSender,
  keysetInfoFromWallet,
  proofFromJSON,
  proofToJSON,
  pubkeyOf,
  type ReceiverPolicy,
  type ReceiverState,
  type SenderState,
  type TrustedKeyset,
} from '../src/lib/spilman/index.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/keysets`).then(
  async (r) => r.ok && ((await r.json()) as { keysets: { unit: string; active: boolean }[] }).keysets.some((k) => k.unit === 'sat' && k.active),
  () => false,
);

const total = (ps: { amount: { toNumber(): number } }[]) => ps.reduce((s, p) => s + p.amount.toNumber(), 0);
const now = () => Math.floor(Date.now() / 1000);
const randomSk = () => bytesToHex(secp256k1.utils.randomSecretKey());
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;

/** Run `fn` with the network disabled. */
async function offline<T>(fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new Error('network used while offline'))) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

/** Mint fresh ecash (the FakeWallet backend pays its own invoices), as ViewerWallet.topUp does. */
async function topUp(wallet: Wallet, amount: number): Promise<Proof[]> {
  const quote = await wallet.createMintQuoteBolt11(amount);
  for (const deadline = Date.now() + 30_000; ; ) {
    const q = await wallet.checkMintQuoteBolt11(quote.quote);
    if (q.state === MintQuoteState.PAID || q.state === MintQuoteState.ISSUED) break;
    if (Date.now() > deadline) throw new Error('invoice not paid');
    await new Promise((r) => setTimeout(r, 200));
  }
  return wallet.mintProofsBolt11(amount, quote.quote);
}

describe('NUT-XX Spilman channels against a live mint', { skip: up ? false : `no mint at ${MINT}` }, () => {
  let aliceWallet: Wallet;
  let charlieWallet: Wallet;
  let pool: Proof[] = []; // Alice's ordinary ecash
  let keyset: TrustedKeyset;
  const charlieSk = randomSk();
  const policy = (): ReceiverPolicy => ({ keysets: [keyset], minLifetimeSec: 2, closeMarginSec: 1, maxCapacity: 10_000 });

  /** A funded channel from Alice to Charlie, and Charlie's receiver with its state captured on every change. */
  async function openChannel(capacity: number, lifetimeSec: number, receiverState?: ReceiverState) {
    const saved: { alice?: SenderState; charlie?: ReceiverState } = {};
    const alice = await SpilmanSender.create(
      { receiverPubkey: pubkeyOf(charlieSk), mint: MINT, unit: 'sat', keyset, capacity, expiry_timestamp: now() + lifetimeSec },
      { persist: (s) => void (saved.alice = structuredClone(s)) },
    );
    const before = total(pool);
    const { keep, funding } = await alice.fund(aliceWallet, pool);
    pool = keep;
    const fundingFee = before - total(keep) - total(funding);
    const charlie = new SpilmanReceiver(charlieSk, policy(), receiverState, { persist: (rec) => void ((saved.charlie ??= { channels: {} }).channels[rec.channel_id] = structuredClone(rec)) });
    return { alice, charlie, saved, fundingFee };
  }

  before(async () => {
    aliceWallet = new Wallet(MINT, { unit: 'sat' });
    charlieWallet = new Wallet(MINT, { unit: 'sat' });
    await aliceWallet.loadMint();
    await charlieWallet.loadMint();
    keyset = keysetInfoFromWallet(charlieWallet); // what Charlie trusts, fetched once in advance
    pool = await topUp(aliceWallet, 2000);
  });

  it('funds, pays increasing balances verified offline, closes, and both sides sweep with exactly the planned fees', async () => {
    const { alice, charlie, saved, fundingFee } = await openChannel(50, 3600);
    const p = alice.state.params;
    assert.equal(p.funding_token_amount, alice.channel.rules.minimumFundingAmount(50));
    assert.ok(fundingFee >= 0 && fundingFee <= 2, `the funding swap cost Alice only its input fee (${fundingFee})`);
    assert.equal(total(alice.state.funding.map(proofFromJSON)), p.funding_token_amount);

    // Charlie gets everything with the first payment; neither side touches the network
    // until the close (fetch is disabled meanwhile to prove it).
    const open = alice.openMessage();
    const wire = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T; // as it would travel
    await offline(async () => {
      const first = await charlie.receive(wire({ open, payment: await alice.pay(5) }));
      assert.deepEqual(first, { channel_id: alice.channelId, balance: 5, increase: 5 });
      for (const b of [10, 20, 35]) {
        const r = await charlie.receivePayment(wire(await alice.pay(b)));
        assert.equal(r.balance, b);
      }
    });
    assert.equal(saved.charlie!.channels[alice.channelId]!.balance, 35, 'the receiver state to persist carries the balance');
    assert.equal(saved.alice!.balance, 35);

    // Charlie closes at the latest balance.
    const { proofs: cProofs, notice } = await charlie.close(alice.channelId, charlieWallet);
    const plan = alice.channel.allocation(35);
    assert.equal(total(cProofs), plan.receiver);
    assert.equal(notice.balance, 35);
    assert.equal(charlie.state.channels[alice.channelId]!.status, 'closed');
    assert.ok(cProofs.every((pr) => pr.p2pk_e && pr.dleq), 'commitment proofs carry p2pk_e and a DLEQ');

    // Alice unblinds hers from the notice.
    const aProofs = await alice.acceptCloseNotice(aliceWallet, wire(notice));
    assert.equal(total(aProofs), plan.sender);
    assert.equal(plan.receiver + plan.sender + plan.stage1Fee, p.funding_token_amount, 'stage 1: outputs + fee = funding');
    assert.equal(plan.stage1Fee, Math.ceil((keyset.input_fee_ppk * alice.state.funding.length) / 1000));

    // Stage 2: both sweep into ordinary proofs.
    const cFinal = await charlie.sweep(alice.channelId, charlieWallet, cProofs);
    const aFinal = await alice.sweep(aliceWallet, aProofs);
    assert.equal(total(cFinal), plan.receiverAfterSweep);
    assert.equal(total(aFinal), plan.senderAfterSweep);
    assert.ok(total(cFinal) >= 35, 'Charlie nets at least his balance');
    const stage2Fees = plan.receiver - total(cFinal) + (plan.sender - total(aFinal));
    assert.equal(total(cFinal) + total(aFinal) + plan.stage1Fee + stage2Fees, p.funding_token_amount, 'everything adds up');
    // The swept proofs are plain bearer ecash (random secrets, no spending conditions).
    assert.ok([...cFinal, ...aFinal].every((pr) => /^[0-9a-f]{64}$/.test(pr.secret)));
    pool.push(...aFinal);
    console.log(
      `  funding ${p.funding_token_amount} (open fee ${fundingFee}), balance 35: Charlie ${total(cFinal)} net, Alice ${total(aFinal)} net, stage-1 fee ${plan.stage1Fee}, stage-2 fees ${stage2Fees}`,
    );
  });

  it('lets Alice recover her outputs via NUT-09 after a close she was not told about, and Charlie recover his', async () => {
    const { alice, charlie } = await openChannel(100, 3600);
    await charlie.receive({ open: alice.openMessage(), payment: await alice.pay(30) });
    await charlie.receivePayment(await alice.pay(61));
    assert.deepEqual(await alice.recover(aliceWallet), { status: 'open' }, 'before the close the funding is unspent');

    const { proofs: closed } = await charlie.close(alice.channelId, charlieWallet); // notice never sent
    const { proofs: again } = await charlie.recoverClose(alice.channelId, charlieWallet);
    assert.deepEqual(again.map((p) => p.C), closed.map((p) => p.C), 'Charlie can restore his own close outputs');

    const r = await alice.recover(aliceWallet);
    assert.equal(r.status, 'closed');
    const proofs = r.status === 'closed' ? r.proofs : [];
    assert.equal(total(proofs), alice.channel.allocation(61).sender, 'restored exactly her outputs at the balance Charlie used');
    const swept = await alice.sweep(aliceWallet, proofs);
    assert.equal(total(swept), alice.channel.allocation(61).senderAfterSweep);
    pool.push(...swept);
    await charlie.sweep(alice.channelId, charlieWallet, closed);
  });

  it('lets Alice reclaim everything after expiry if Charlie never closes, and not before', async () => {
    const { alice, charlie } = await openChannel(20, 4);
    await charlie.receive({ open: alice.openMessage(), payment: await alice.pay(7) });
    await assert.rejects(alice.reclaim(aliceWallet), code('not_expired'));
    // Even forcing the call early, the mint enforces the locktime.
    await assert.rejects(alice.reclaim(aliceWallet, alice.state.params.expiry_timestamp), code('not_expired'), 'the refund path opens only after expiry_timestamp');
    await assert.rejects(alice.reclaim(aliceWallet, alice.state.params.expiry_timestamp + 1), 'mint refuses the refund path before locktime');
    // Alice alone cannot execute a commitment before expiry either (2-of-2).
    const ch = alice.channel;
    const funding = alice.state.funding.map(proofFromJSON);
    const sig = ch.signDigest(ch.commitmentDigest(funding, 1), ch.stage1SecretKey('sender', alice.state.sender_secret_key));
    await assert.rejects(
      aliceWallet.mint.swap({
        inputs: funding.map((p, i) => ({ ...p, witness: i === 0 ? JSON.stringify({ signatures: [sig] }) : undefined })),
        outputs: ch.commitmentOutputs(1).map((o) => ch.blindedMessage(o)),
      }),
      'one signature is not enough before expiry',
    );

    while (now() <= alice.state.params.expiry_timestamp) await new Promise((r) => setTimeout(r, 250));
    await assert.rejects(async () => charlie.receivePayment(await alice.pay(8)), code('channel_expiring'));
    assert.deepEqual(charlie.dueForClose(), [alice.channelId]);
    const back = await alice.reclaim(aliceWallet);
    const p = alice.state.params;
    assert.equal(total(back), p.funding_token_amount - Math.ceil((keyset.input_fee_ppk * alice.state.funding.length) / 1000));
    assert.equal(alice.state.status, 'refunded');
    pool.push(...back);
    await assert.rejects(charlie.close(alice.channelId, charlieWallet), 'too late: the funding is gone');
    assert.equal(charlie.state.channels[alice.channelId]!.status, 'closing');
  });

  it('refuses tampered signatures, lower balances, wrong funding and replayed channels', async () => {
    const { alice, charlie } = await openChannel(40, 3600);
    const open = alice.openMessage();

    // Wrong funding, each caught offline.
    const forged = open.funding.map((f, i) => (i === 0 ? { ...f, C: open.funding[1]!.C } : f));
    await assert.rejects(async () => charlie.openChannel({ ...open, funding: forged }), code('bad_funding'), 'a C that is not the mint signature');
    await assert.rejects(async () => charlie.openChannel({ ...open, funding: open.funding.slice(1) }), code('bad_funding'), 'missing proof');
    await assert.rejects(async () => charlie.openChannel({ ...open, funding: open.funding.map(({ dleq: _, ...f }) => f) }), code('bad_funding'), 'no DLEQ');
    await assert.rejects(async () => charlie.openChannel({ ...open, params: { ...open.params, capacity: 39 } }), code('bad_funding'), 'other terms, other channel, other secrets');
    await assert.rejects(async () => charlie.openChannel({ ...open, params: { ...open.params, capacity: 41 } }), code('bad_params'), 'capacity the funding cannot cover');
    await assert.rejects(async () => charlie.openChannel({ ...open, params: { ...open.params, expiry_timestamp: open.params.expiry_timestamp + 60 } }), code('bad_funding'), 'locktime differs');
    await assert.rejects(async () => charlie.openChannel({ ...open, params: { ...open.params, receiver_pubkey: pubkeyOf(randomSk()) } }), code('not_for_us'));
    await assert.rejects(async () => charlie.openChannel({ ...open, params: { ...open.params, input_fee_ppk: 0 } }), code('bad_params'));
    await assert.rejects(async () => charlie.openChannel({ ...open, params: { ...open.params, commitment_mode: 'rerandomized' } as never }), code('unsupported_mode'));
    await assert.rejects(async () => charlie.openChannel({ ...open, params: { ...open.params, commitment_mode: null } as never }), code('bad_params'));
    const strict = new SpilmanReceiver(charlieSk, { ...policy(), minLifetimeSec: 7200 });
    await assert.rejects(async () => strict.openChannel(open), code('bad_expiry'));
    const other = new SpilmanReceiver(charlieSk, { ...policy(), keysets: [] });
    await assert.rejects(async () => other.openChannel(open), code('untrusted_keyset'));
    // Ordinary ecash of the right amounts, not locked to the channel.
    const loose = await aliceWallet.ops.send(alice.state.params.funding_token_amount, pool).asRandom(alice.state.funding.map((f) => f.amount)).run();
    pool = [...loose.keep];
    await assert.rejects(async () => charlie.openChannel({ ...open, funding: loose.send.map(proofToJSON) }), code('bad_funding'));
    pool.push(...loose.send);
    await assert.rejects(async () => charlie.receivePayment(await alice.pay(1)), code('unknown_channel'), 'nothing accepted before a verified open');

    // The genuine channel.
    await charlie.openChannel(open);
    const p10 = await alice.pay(10);
    await charlie.receivePayment(p10);
    const flip = (sig: string) => sig.slice(0, -2) + (sig.endsWith('00') ? '01' : '00');
    await assert.rejects(async () => charlie.receivePayment({ ...(await alice.pay(12)), signature: flip(alice.state.signature!) }), code('bad_signature'));
    await assert.rejects(async () => charlie.receivePayment({ ...p10, balance: 12 }), code('bad_signature'), 'a signature is for one balance only');
    await charlie.receivePayment(await alice.pay(12));
    await assert.rejects(async () => charlie.receivePayment(p10), code('balance_decreased'));
    assert.equal((await charlie.receivePayment(await alice.pay(12))).increase, 0, 'a re-sent update adds nothing');
    await assert.rejects(async () => charlie.receivePayment({ ...p10, balance: 41 }), code('bad_balance'));
    assert.throws(() => alice.channel.allocation(41), code('bad_balance'));

    // Close, then Alice tries to reuse the channel.
    const { proofs } = await charlie.close(alice.channelId, charlieWallet);
    await assert.rejects(async () => charlie.openChannel(open), code('replay'));
    await assert.rejects(async () => charlie.receive({ open, payment: await alice.pay(20) }), code('channel_closed'));
    // A fresh receiver that lost its state would accept it offline: this is why the state must be kept.
    const amnesiac = new SpilmanReceiver(charlieSk, policy());
    await amnesiac.openChannel(open);
    await assert.rejects(amnesiac.close(alice.channelId, charlieWallet), code('nothing_to_close'));
    await amnesiac.receivePayment(await alice.pay(30));
    await assert.rejects(amnesiac.close(alice.channelId, charlieWallet), 'the mint refuses: funding already spent');

    // Clean up: sweep Charlie's outputs; Alice collects hers by NUT-09.
    await charlie.sweep(alice.channelId, charlieWallet, proofs);
    const r = await alice.recover(aliceWallet);
    assert.equal(r.status, 'closed');
    if (r.status === 'closed') pool.push(...(await alice.sweep(aliceWallet, r.proofs)));
  });

  it('persists: a receiver and a sender rebuilt from saved JSON carry on', async () => {
    const { alice, charlie, saved } = await openChannel(30, 3600);
    await charlie.receive({ open: alice.openMessage(), payment: await alice.pay(3) });
    const alice2 = SpilmanSender.load(JSON.parse(JSON.stringify(saved.alice)) as SenderState, keyset);
    const charlie2 = new SpilmanReceiver(charlieSk, policy(), JSON.parse(JSON.stringify(saved.charlie)) as ReceiverState);
    await assert.rejects(alice2.pay(2), code('balance_decreased'), 'the sender state remembers too');
    await assert.rejects(async () => charlie2.receivePayment({ ...(await alice.pay(3)), balance: 2 }), code('balance_decreased'), 'and so does the receiver state');
    assert.equal((await charlie2.receivePayment(await alice2.pay(9))).increase, 6);
    const { proofs, notice } = await charlie2.close(alice2.channelId, charlieWallet);
    const mine = await alice2.acceptCloseNotice(aliceWallet, notice);
    pool.push(...(await alice2.sweep(aliceWallet, mine)));
    assert.ok(total(await charlie2.sweep(alice2.channelId, charlieWallet, proofs)) >= 9);
  });
});
