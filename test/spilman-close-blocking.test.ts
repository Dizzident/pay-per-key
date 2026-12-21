/**
 * Can a sender block the receiver's close in an ORDINARY-mode NUT-XX channel?
 * (cashubtc/nuts PR #296 at 0b88306, implemented in src/lib/spilman/.)
 *
 * The draft says, under "Charlie's verification": having checked the funding,
 * Charlie "knows that any commitment transaction that is formed
 * deterministically will also have unspent outputs".
 *
 * But every commitment output's blinded message B_ is deterministic and known
 * to Alice (the draft: "both parties can construct all these outputs"), and
 * mints refuse a swap with an output they have already signed (NUT-03, error
 * 11003 "Outputs already signed"). So Alice can, with her own ecash, have the
 * mint sign one of her OWN commitment outputs for the balance Charlie holds.
 * That output is locked to Alice's per-proof key, so she sweeps it straight
 * back (cost: fees). Charlie's close then fails, the funding stays unspent,
 * and after expiry Alice refunds all of it.
 *
 * These tests run the real draft construction (our implementation passes all
 * of the draft's ordinary-mode vectors) against a real mint:
 *   1. control: the same channel without the attack closes normally;
 *   2. THE PROPERTY THE DRAFT CLAIMS: after accepting a payment, Charlie can
 *      close. It fails under the attack (marked `todo`, so the suite stays
 *      green: the flaw is in the protocol, pending the rerandomized mode of
 *      NUTs PR #463, which says it removes exactly this);
 *   3. the impact, asserted: close refused with 11003, funding unspent, Alice
 *      refunds everything after expiry, Charlie is left with nothing.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { MintQuoteState, Wallet, type Proof } from '@cashu/cashu-ts';
import { SpilmanReceiver, SpilmanSender, keysetInfoFromWallet, pubkeyOf, type TrustedKeyset } from '../src/lib/spilman/index.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const total = (ps: { amount: { toNumber(): number } }[]) => ps.reduce((s, p) => s + p.amount.toNumber(), 0);
const now = () => Math.floor(Date.now() / 1000);
const randomSk = () => bytesToHex(secp256k1.utils.randomSecretKey());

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

describe('NUT-XX ordinary mode: can the sender block the receiver’s close?', { skip: up ? false : `no mint at ${MINT}` }, () => {
  const CAPACITY = 50;
  const BALANCE = 35;

  /** Alice funds a channel to Charlie; Charlie accepts BALANCE offline. Optionally, Alice then pre-signs one of her own commitment outputs. */
  async function setup(o: { attack: boolean; lifetimeSec: number }) {
    const aliceWallet = new Wallet(MINT, { unit: 'sat' });
    const charlieWallet = new Wallet(MINT, { unit: 'sat' });
    await aliceWallet.loadMint();
    await charlieWallet.loadMint();
    const keyset: TrustedKeyset = keysetInfoFromWallet(charlieWallet);
    let pool = await topUp(aliceWallet, 200);
    const charlieSk = randomSk();
    const alice = await SpilmanSender.create({ receiverPubkey: pubkeyOf(charlieSk), mint: MINT, unit: 'sat', keyset, capacity: CAPACITY, expiry_timestamp: now() + o.lifetimeSec });
    pool = (await alice.fund(aliceWallet, pool)).keep;
    const charlie = new SpilmanReceiver(charlieSk, { keysets: [keyset], minLifetimeSec: 2, closeMarginSec: 1, maxCapacity: 10_000 });
    const accepted = charlie.receive({ open: alice.openMessage(), payment: await alice.pay(BALANCE) });
    assert.equal(accepted.balance, BALANCE, 'Charlie accepted the payment offline, after the full verification checklist');

    let attackCost = 0;
    if (o.attack) {
      // One of Alice's own ('sender') outputs of the commitment for the balance Charlie holds.
      const target = alice.channel.commitmentOutputs(BALANCE).find((x) => x.context === 'sender')!;
      const before = total(pool);
      const { keep, send } = await aliceWallet.ops.send(target.amount, pool).asCustom([alice.channel.outputData(target)]).run();
      pool = keep;
      assert.equal(send.length, 1, 'the mint signed the pre-computed commitment output for Alice');
      try {
        pool.push(...(await alice.sweep(aliceWallet, send))); // it is hers: take it back
      } catch {
        /* a 1-sat output is dust after the sweep fee: then it costs 1 sat more */
      }
      attackCost = before - total(pool);
    }
    return { alice, charlie, aliceWallet, charlieWallet, attackCost };
  }

  it('1. control: without the attack, Charlie closes and gets his balance', async () => {
    const { alice, charlie, charlieWallet } = await setup({ attack: false, lifetimeSec: 3600 });
    const { proofs } = await charlie.close(alice.channelId, charlieWallet);
    assert.ok(total(proofs) >= BALANCE, `Charlie's commitment outputs: ${total(proofs)} sat`);
  });

  it(
    '2. the draft’s claim: after accepting a payment, the receiver can always close',
    { todo: 'FAILS: a protocol flaw in ordinary mode (deterministic commitment outputs can be pre-signed by the sender); see NUTs PR #463' },
    async () => {
      const { alice, charlie, charlieWallet } = await setup({ attack: true, lifetimeSec: 3600 });
      const { proofs } = await charlie.close(alice.channelId, charlieWallet);
      assert.ok(total(proofs) >= BALANCE);
    },
  );

  it('3. the impact: close refused (11003), funding unspent, Alice refunds everything after expiry', async () => {
    const LIFETIME = 10;
    const { alice, charlie, aliceWallet, charlieWallet, attackCost } = await setup({ attack: true, lifetimeSec: LIFETIME });
    const funded = alice.state.funding.reduce((t, p) => t + Number(p.amount), 0);

    // Charlie tries to close straight away, long before expiry.
    const err = await charlie.close(alice.channelId, charlieWallet).then(
      () => undefined,
      (e: Error) => e,
    );
    assert.ok(err, 'the close must fail for the attack to work');
    assert.match(err.message, /already signed/i, `the mint's reason: ${err.message}`);
    assert.equal((err as Error & { code?: number }).code, 11003, 'NUT error code 11003: Outputs already signed');
    await assert.rejects(charlie.recoverClose(alice.channelId, charlieWallet), 'and nothing was issued to Charlie that he could restore');
    assert.equal(await alice.fundingState(aliceWallet), 'unspent', 'the funding is still unspent (NUT-07)');

    // After expiry Alice takes all of it back with her refund key.
    await new Promise((r) => setTimeout(r, (alice.state.params.expiry_timestamp - now() + 2) * 1000));
    const refund = await alice.reclaim(aliceWallet);
    console.log(
      `    funding ${funded} sat; Charlie accepted ${BALANCE} sat of payments and got 0; ` +
        `Alice refunded ${total(refund)} sat after expiry; the attack cost her ${attackCost} sat (mint fees)`,
    );
    assert.ok(total(refund) >= funded - 2, 'Alice got the whole channel back, less the refund swap fee');
    assert.ok(attackCost <= 3, `the attack costs Alice only mint fees (${attackCost} sat)`);
  });
});
