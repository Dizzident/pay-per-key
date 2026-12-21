/**
 * A gap in the NUT-XX draft's checklist (cashubtc/nuts PR #296 at 0b88306):
 * nothing tells Charlie to check that the mint supports rerandomized swaps
 * (NUT-03 PR #463, advertised as nuts["3"].rerandomize) before he accepts a
 * rerandomized channel.
 *
 * On a mint without the extension (our Nutshell 0.22.1, :3338), the payer's
 * rerandomized authorization can never sign an executable close: the mint
 * ignores `rerandomize: true` and checks ordinary SIG_ALL signatures, which
 * these are not. Charlie accepts every payment (each one verifies) and still
 * can't close; Alice refunds everything after expiry.
 *
 *   1. what a receiver following only the draft's checklist gets: the close
 *      is refused, the funding stays unspent, Alice refunds it all;
 *   2. the property ("after accepting a payment, Charlie can close") as a
 *      todo test: it fails;
 *   3. our extra check (the mint's advertisement) refuses such a channel
 *      before any payment.
 *
 * To act as a receiver following only the draft, both parties are given the
 * keyset marked `rerandomize: true` without asking the mint. That one fact is
 * the check the draft leaves out.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { MintQuoteState, Wallet, type Proof } from '@cashu/cashu-ts';
import { SpilmanReceiver, SpilmanSender, keysetInfoFromWallet, pubkeyOf, type TrustedKeyset } from '../src/lib/spilman/index.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const info = await fetch(`${MINT}/v1/info`).then((r) => (r.ok ? (r.json() as Promise<{ nuts?: Record<string, { rerandomize?: boolean }> }>) : undefined), () => undefined);
const skip = !info ? `no mint at ${MINT}` : info.nuts?.['3']?.rerandomize ? `${MINT} supports rerandomized swaps: this test needs one that does not` : false;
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

describe('rerandomized channel on a mint WITHOUT the extension (the draft omits the check)', { skip }, () => {
  const BALANCE = 35;

  /** Alice opens a rerandomized channel; Charlie, following the draft's checklist only, accepts BALANCE. */
  async function draftOnlyChannel(lifetimeSec: number) {
    const aliceWallet = new Wallet(MINT, { unit: 'sat' });
    const charlieWallet = new Wallet(MINT, { unit: 'sat' });
    await aliceWallet.loadMint();
    await charlieWallet.loadMint();
    const real = keysetInfoFromWallet(charlieWallet);
    assert.ok(!real.rerandomize, 'the mint does not advertise rerandomized swaps');
    const assumed: TrustedKeyset = { ...real, rerandomize: true }; // the check the draft leaves out
    const charlieSk = randomSk();
    const alice = await SpilmanSender.create({ receiverPubkey: pubkeyOf(charlieSk), mint: MINT, unit: 'sat', keyset: assumed, capacity: 50, expiry_timestamp: now() + lifetimeSec, commitmentMode: 'rerandomized' });
    await alice.fund(aliceWallet, await topUp(aliceWallet, 200));
    const charlie = new SpilmanReceiver(charlieSk, { keysets: [assumed], minLifetimeSec: 2, closeMarginSec: 1, maxCapacity: 10_000 });
    const accepted = charlie.receive({ open: alice.openMessage(), payment: await alice.pay(BALANCE) });
    assert.equal(accepted.balance, BALANCE, 'every check in the draft passes: Charlie accepts the payment');
    return { alice, charlie, aliceWallet, charlieWallet, real, charlieSk };
  }

  it('1. following only the draft: the close is refused, and Alice refunds everything after expiry', async () => {
    const { alice, charlie, aliceWallet, charlieWallet } = await draftOnlyChannel(10);
    const funded = alice.state.funding.reduce((t, p) => t + Number(p.amount), 0);
    const err = await charlie.close(alice.channelId, charlieWallet).then(() => undefined, (e: Error) => e);
    assert.ok(err, 'the close must fail');
    console.log(`    the mint's answer to the rerandomized close: ${err.message}`);
    assert.equal(await alice.fundingState(aliceWallet), 'unspent');
    await new Promise((r) => setTimeout(r, (alice.state.params.expiry_timestamp - now() + 2) * 1000));
    const refund = await alice.reclaim(aliceWallet);
    console.log(`    funding ${funded} sat; Charlie accepted ${BALANCE} sat and got 0; Alice refunded ${total(refund)} sat`);
    assert.ok(total(refund) >= funded - 2);
  });

  it(
    '2. the property: after accepting a payment, the receiver can close',
    { todo: 'FAILS when the receiver skips the mint-capability check, which the draft does not require' },
    async () => {
      const { alice, charlie, charlieWallet } = await draftOnlyChannel(3600);
      const { proofs } = await charlie.close(alice.channelId, charlieWallet);
      assert.ok(total(proofs) >= BALANCE);
    },
  );

  it('3. with the check (our receiver and sender ask the mint): such a channel is refused before any payment', async () => {
    const w = new Wallet(MINT, { unit: 'sat' });
    await w.loadMint();
    const real = keysetInfoFromWallet(w);
    const charlieSk = randomSk();
    await assert.rejects(
      SpilmanSender.create({ receiverPubkey: pubkeyOf(charlieSk), mint: MINT, unit: 'sat', keyset: real, capacity: 50, expiry_timestamp: now() + 3600, commitmentMode: 'rerandomized' }),
      /unsupported_mode|does not advertise/,
    );
    // A receiver given the open of a payer who assumed support refuses it.
    const d = await draftOnlyChannel(3600);
    const alice = d.alice;
    const charlie = new SpilmanReceiver(d.charlieSk, { keysets: [real], minLifetimeSec: 2, closeMarginSec: 1, maxCapacity: 10_000 });
    assert.throws(() => charlie.openChannel(alice.openMessage()), /unsupported_mode|does not advertise/);
  });
});
