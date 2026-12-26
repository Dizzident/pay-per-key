/**
 * Regression tests for the review of the NUT-XX implementation: a payer
 * blocking the close by pre-signing a commitment output, proof-count caps,
 * cheap rejection of hostile opens, crash windows, canonical C, keyset
 * expiry, the inverse scan, and the mint's signature count. Offline tests
 * always run; the rest need the local mint (skipped if it is down).
 */
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { MintQuoteState, OutputData, Wallet, type Proof } from '@cashu/cashu-ts';
import {
  AmountRules,
  SpilmanReceiver,
  SpilmanSender,
  keysetInfoFromWallet,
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

/** A wallet whose next swap reaches the mint but whose answer is lost (or truncated). */
function loseNextSwapAnswer(wallet: Wallet, mode: 'lose' | 'truncate' = 'lose') {
  const mint = wallet.mint as unknown as { swap: (...a: unknown[]) => Promise<{ signatures: unknown[] }> };
  const real = mint.swap.bind(mint);
  mint.swap = async (...a) => {
    mint.swap = real;
    const res = await real(...a);
    if (mode === 'lose') throw new Error('connection reset (the mint did the swap)');
    return { ...res, signatures: res.signatures.slice(1) };
  };
}

describe('the inverse of value-after-fees', () => {
  it('finds answers far above 3y when fees are steep, and stops at once when nothing can qualify', () => {
    // One-unit outputs at 900 ppk: each output nets a tenth of a unit.
    const steep = new AmountRules([1], 0, 900);
    assert.equal(steep.inverseValue(100), 1000);
    assert.equal(steep.valueAfterFees(1000), 100);
    assert.equal(steep.valueAfterFees(999), 99);
    const hopeless = new AmountRules([1], 0, 1000);
    const t = Date.now();
    assert.throws(() => hopeless.inverseValue(1_000_000), /no amount covers/);
    assert.ok(Date.now() - t < 50, 'refused without scanning');
    // Unchanged where the old limit was right.
    const normal = new AmountRules([8, 4, 2, 1], 0, 100);
    for (let y = 0; y < 200; y++) {
      const x = normal.inverseValue(y);
      assert.ok(normal.valueAfterFees(x) >= y);
      for (let z = y; z < x; z++) assert.ok(normal.valueAfterFees(z) < y, `inverse(${y}) = ${x} is the smallest`);
    }
  });
});

describe('NUT-XX review findings against a live mint', { skip: up ? false : `no mint at ${MINT}` }, () => {
  let aliceWallet: Wallet;
  let charlieWallet: Wallet;
  let pool: Proof[] = [];
  let keyset: TrustedKeyset;
  const charlieSk = randomSk();
  const policy = (extra: Partial<ReceiverPolicy> = {}): ReceiverPolicy => ({ keysets: [keyset], minLifetimeSec: 2, closeMarginSec: 1, maxCapacity: 10_000, ...extra });

  async function funded(capacity: number, lifetimeSec = 3600, persist?: (s: SenderState) => void) {
    const alice = await SpilmanSender.create(
      { receiverPubkey: pubkeyOf(charlieSk), mint: MINT, unit: 'sat', keyset, capacity, expiry_timestamp: now() + lifetimeSec },
      { persist: persist && ((s) => persist(structuredClone(s))) },
    );
    const { keep } = await alice.fund(aliceWallet, pool);
    pool = keep;
    return alice;
  }

  /** Alice gets the mint to sign one of her own outputs of the commitment at `balance`, with her own ecash. */
  async function presign(alice: SpilmanSender, balance: number) {
    const target = alice.channel.commitmentOutputs(balance).find((o) => o.context === 'sender')!;
    const { keep, send } = await aliceWallet.ops.send(target.amount, pool).asCustom([alice.channel.outputData(target)]).run();
    pool = keep;
    return send;
  }

  before(async () => {
    aliceWallet = new Wallet(MINT, { unit: 'sat' });
    charlieWallet = new Wallet(MINT, { unit: 'sat' });
    await aliceWallet.loadMint();
    await charlieWallet.loadMint();
    keyset = keysetInfoFromWallet(charlieWallet);
    pool = await topUp(aliceWallet, 2000);
  });

  it('1. the attack: a payer who pre-signs one commitment output blocks the close', async () => {
    const alice = await funded(50);
    const charlie = new SpilmanReceiver(charlieSk, policy());
    charlie.receive({ open: alice.openMessage(), payment: await alice.pay(35) });
    await presign(alice, 35); // her own output: she can sweep it back whenever she likes (fees only)
    await assert.rejects(charlie.close(alice.channelId, charlieWallet), /already signed|outputs/i, 'the mint refuses the close');
    assert.equal(await alice.fundingState(aliceWallet), 'unspent', 'the funding stays with Alice, who reclaims it after expiry');
  });

  it('1a. with the output check, the blocked channel is detected, marked and refuses payments', async () => {
    const alice = await funded(50);
    const saved: ReceiverState = { channels: {} };
    const charlie = new SpilmanReceiver(charlieSk, policy({ outputCheck: {} }), undefined, { persist: (r) => void (saved.channels[r.channel_id] = structuredClone(r)) });
    charlie.openChannel(alice.openMessage());
    // The first payment needs a check at the mint.
    assert.throws(() => charlie.receivePayment({ channel_id: alice.channelId, balance: 10, signature: alice.signBalance(10).signature }), code('check_required'));
    await charlie.receivePaymentChecked(await alice.pay(10), charlieWallet);
    assert.equal(charlie.state.channels[alice.channelId]!.checked, 10);
    // Further payments stay offline (no limit set).
    charlie.receivePayment(await alice.pay(20));
    assert.equal(await charlie.checkCommitment(alice.channelId, charlieWallet), 'clean');
    await presign(alice, 20);
    assert.equal(await charlie.checkCommitment(alice.channelId, charlieWallet), 'blocked', 'the periodic check finds it');
    const rec = charlie.state.channels[alice.channelId]!;
    assert.equal(rec.status, 'blocked');
    assert.equal(rec.blocked?.signed, 1);
    assert.equal(saved.channels[alice.channelId]!.status, 'blocked', 'and persisted');
    assert.throws(() => charlie.receivePayment({ channel_id: alice.channelId, balance: 30, signature: alice.signBalance(30).signature }), code('channel_blocked'));
    await assert.rejects(charlie.close(alice.channelId, charlieWallet), code('channel_blocked'), 'no doomed swap is sent');
  });

  it('1a2. while the mint is at work on a close of ours, the channel is not taken for blocked', async () => {
    const alice = await funded(50);
    const charlie = new SpilmanReceiver(charlieSk, policy());
    charlie.receive({ open: alice.openMessage(), payment: await alice.pay(20) });
    await presign(alice, 20); // (stands for what a mint shows that signs first and marks the inputs spent after)
    const mint = charlieWallet.mint as unknown as { check: (...a: unknown[]) => Promise<{ states: { state: string }[] }> };
    const real = mint.check.bind(mint);
    mint.check = async (...a) => ({ states: (await real(...a)).states.map((s) => ({ ...s, state: 'PENDING' })) });
    try {
      assert.equal(await charlie.checkCommitment(alice.channelId, charlieWallet), 'clean', 'not decided yet');
    } finally {
      mint.check = real;
    }
    const rec = charlie.state.channels[alice.channelId]!;
    assert.equal(rec.status, 'open', 'given up for good, it would never be closed');
    assert.equal(rec.checked, undefined, 'nor does it count as checked');
    assert.equal(await charlie.checkCommitment(alice.channelId, charlieWallet), 'blocked', 'control: it is, once the funding is not in use');
  });

  it('1b. past maxUnverifiedIncrease a payment is checked first, and refused if blocked', async () => {
    const alice = await funded(50);
    const charlie = new SpilmanReceiver(charlieSk, policy({ outputCheck: { maxUnverifiedIncrease: 5 } }));
    charlie.openChannel(alice.openMessage());
    await charlie.receivePaymentChecked(await alice.pay(10), charlieWallet);
    charlie.receivePayment(await alice.pay(15)); // within 5 of the check: offline
    assert.throws(() => charlie.receivePayment({ channel_id: alice.channelId, balance: 16, signature: alice.signBalance(16).signature }), code('check_required'));
    await charlie.receivePaymentChecked(await alice.pay(16), charlieWallet);
    assert.equal(charlie.state.channels[alice.channelId]!.checked, 16);
    // Alice blocks the next commitment before sending it.
    await presign(alice, 30);
    await assert.rejects(charlie.receivePaymentChecked(await alice.pay(30), charlieWallet), code('channel_blocked'));
    assert.equal(charlie.state.channels[alice.channelId]!.balance, 16, 'the blocked payment was not accepted');
  });

  it('1c. before closing, a commitment already executed by someone else is reported as spent, then recovered', async () => {
    const alice = await funded(20);
    const charlie = new SpilmanReceiver(charlieSk, policy({ outputCheck: {} }));
    charlie.openChannel(alice.openMessage());
    await charlie.receivePaymentChecked(await alice.pay(7), charlieWallet);
    // A watchtower (anyone) submits the close we handed it.
    const { swap } = charlie.closeSwapRequest(alice.channelId);
    const res = await fetch(`${MINT}/v1/swap`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(swap) });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(await charlie.checkCommitment(alice.channelId, charlieWallet), 'spent', 'not mistaken for a block');
    await assert.rejects(charlie.close(alice.channelId, charlieWallet), code('funding_spent'));
    const { proofs, balance } = await charlie.recoverClose(alice.channelId, charlieWallet);
    assert.equal(balance, 7);
    assert.ok(total(await charlie.sweep(alice.channelId, charlieWallet, proofs)) >= 7 - 1);
  });

  it('2+3. hostile opens are refused by arithmetic, before any curve work or large allocation', () => {
    const charlie = new SpilmanReceiver(charlieSk, policy({ maxProofs: 990 }));
    const params = (over: Record<string, unknown>) => ({
      sender_pubkey: pubkeyOf(randomSk()), receiver_pubkey: charlie.pubkey, mint: keyset.mint, unit: 'sat', capacity: 1, funding_token_amount: 3,
      keyset_id: keyset.id, input_fee_ppk: keyset.input_fee_ppk, maximum_amount_for_one_output: 0, setup_timestamp: 1, expiry_timestamp: now() + 3600, ...over,
    });
    const timed = (over: Record<string, unknown>, c: string, funding: unknown[] = []) => {
      const t = performance.now();
      assert.throws(() => charlie.openChannel({ params: params(over), funding } as never), code(c), JSON.stringify(over));
      assert.ok(performance.now() - t < 50, `refused fast (${(performance.now() - t).toFixed(1)} ms)`);
    };
    // The reviewer's dos.ts: a huge funding amount in one-unit outputs.
    timed({ funding_token_amount: 1e15, maximum_amount_for_one_output: 1 }, 'too_many_proofs');
    // attack-many.ts: capacity 1000 in one-unit outputs needs more proofs than the mint takes in one swap.
    timed({ capacity: 1000, funding_token_amount: 1300, maximum_amount_for_one_output: 1 }, 'too_many_proofs');
    timed({ capacity: 1, funding_token_amount: 2 ** 50 }, 'bad_params');
    timed({ capacity: 10, funding_token_amount: 13 }, 'bad_funding', [{}, {}]); // wrong proof count, nothing parsed
    assert.throws(() => charlie.openChannel({ params: params({ capacity: 10, funding_token_amount: 13 }), funding: 'x' } as never), code('bad_funding'));
  });

  it('2. the sender refuses to create a channel the mint could not close', async () => {
    await assert.rejects(
      SpilmanSender.create({ receiverPubkey: pubkeyOf(charlieSk), mint: MINT, unit: 'sat', keyset, capacity: 1000, maximum_amount_for_one_output: 1, expiry_timestamp: now() + 3600 }),
      code('too_many_proofs'),
    );
  });

  it('5. funding proofs must carry C in canonical compressed form', async () => {
    const alice = await funded(20);
    const open = alice.openMessage();
    const charlie = new SpilmanReceiver(charlieSk, policy());
    for (const mangle of [(C: string) => C.toUpperCase(), (C: string) => secp256k1.Point.fromHex(C).toHex(false)]) {
      const funding = open.funding.map((p) => ({ ...p, C: mangle(p.C) }));
      assert.throws(() => charlie.openChannel({ params: open.params, funding }), (e: Error) => code('bad_funding')(e) && /canonical/.test(e.message));
    }
    charlie.openChannel(open);
  });

  it('6. a keyset that expires before the channel is refused by both sides', async () => {
    await assert.rejects(
      SpilmanSender.create({ receiverPubkey: pubkeyOf(charlieSk), mint: MINT, unit: 'sat', keyset: { ...keyset, final_expiry: now() + 60 }, capacity: 10, expiry_timestamp: now() + 3600 }),
      code('bad_expiry'),
    );
    const alice = await funded(10);
    const charlie = new SpilmanReceiver(charlieSk, policy());
    charlie.policy.keysets[0]!.final_expiry = alice.state.params.expiry_timestamp; // as if the mint announced it
    try {
      assert.throws(() => charlie.openChannel(alice.openMessage()), code('bad_expiry'));
    } finally {
      delete charlie.policy.keysets[0]!.final_expiry;
    }
  });

  it('6. a swap answer with too few signatures is refused, and the close recovered', async () => {
    const alice = await funded(20);
    const charlie = new SpilmanReceiver(charlieSk, policy());
    charlie.receive({ open: alice.openMessage(), payment: await alice.pay(9) });
    loseNextSwapAnswer(charlieWallet, 'truncate');
    await assert.rejects(charlie.close(alice.channelId, charlieWallet), code('bad_signatures'));
    assert.equal(charlie.state.channels[alice.channelId]!.status, 'closing');
    const { proofs, balance } = await charlie.recoverClose(alice.channelId, charlieWallet);
    assert.equal(balance, 9);
    assert.ok(total(proofs) >= 9);
  });

  it('4. crash windows: funding, sweeps, refund and pruning all survive a lost answer', async () => {
    // Funding whose answer is lost: restoreFunding gets it back.
    let saved: SenderState | undefined;
    const alice = await SpilmanSender.create(
      { receiverPubkey: pubkeyOf(charlieSk), mint: MINT, unit: 'sat', keyset, capacity: 20, expiry_timestamp: now() + 30 },
      { persist: (s) => void (saved = structuredClone(s)) },
    );
    const fundingPool = pool;
    loseNextSwapAnswer(aliceWallet);
    await assert.rejects(alice.fund(aliceWallet, fundingPool));
    pool = []; // spent by the lost swap (its change is lost with the answer)
    pool = await topUp(aliceWallet, 500);
    const alice2 = SpilmanSender.load(structuredClone(saved!), keyset, { persist: (s) => void (saved = structuredClone(s)) });
    assert.equal(alice2.state.status, 'unfunded');
    assert.equal(await alice2.restoreFunding(aliceWallet), true);
    assert.equal(alice2.state.status, 'open');

    // Charlie closes; his sweep's answer is lost: sweeping again returns the same proofs from the mint.
    const charlieState: ReceiverState = { channels: {} };
    const charlie = new SpilmanReceiver(charlieSk, policy(), charlieState);
    charlie.receive({ open: alice2.openMessage(), payment: await alice2.pay(12) });
    const { proofs, notice } = await charlie.close(alice2.channelId, charlieWallet);
    assert.deepEqual(charlie.prune(alice2.state.params.expiry_timestamp + 1), [], 'a closed record whose proofs are not swept is kept');
    loseNextSwapAnswer(charlieWallet);
    await assert.rejects(charlie.sweep(alice2.channelId, charlieWallet, proofs));
    const swept = await charlie.sweep(alice2.channelId, charlieWallet, proofs);
    assert.ok(total(swept) >= 12 - 1);
    assert.deepEqual(charlie.prune(alice2.state.params.expiry_timestamp + 1), [alice2.channelId], 'and dropped once swept');

    // Alice's sweep, likewise, across a restart from her saved state.
    const mine = await alice2.acceptCloseNotice(aliceWallet, notice);
    loseNextSwapAnswer(aliceWallet);
    await assert.rejects(alice2.sweep(aliceWallet, mine));
    const alice3 = SpilmanSender.load(structuredClone(saved!), keyset);
    assert.ok(alice3.state.sweep_outputs?.length, 'the sweep outputs were saved before the swap');
    const back = await alice3.sweep(aliceWallet, mine);
    assert.deepEqual((await alice3.sweptProofs(aliceWallet))!.map((p) => p.C), back.map((p) => p.C));
    pool.push(...back);

    // A refund whose proofs the caller never stored: refundProofs() gets them again.
    let s4: SenderState | undefined;
    const bob = await funded(10, 2, (s) => (s4 = s));
    while (now() <= bob.state.params.expiry_timestamp) await new Promise((r) => setTimeout(r, 250));
    const refund = await bob.reclaim(aliceWallet);
    const bob2 = SpilmanSender.load(s4!, keyset); // as saved: the caller crashed before storing `refund`
    assert.equal(bob2.state.status, 'refunded');
    assert.deepEqual((await bob2.refundProofs(aliceWallet)).map((p) => p.C), refund.map((p) => p.C));
    pool.push(...refund);
    // The refund outputs were never random-and-forgotten: they are still in the state.
    assert.ok(bob2.state.refund_outputs?.every((o) => OutputData.deserialize(o).blindedMessage.B_));
  });
});
