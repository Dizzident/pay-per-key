/**
 * Experiment: atomic "payment releases the key", using Cashu NUT-14 hash-locks.
 *
 * Baseline pay-per-key trusts the key server to hand over the key after it has
 * redeemed the payment. Here the exchange is enforced by the mint instead:
 *
 *   seller:  picks a random secret r, publishes h = sha256(r) and
 *            wrapped = segmentKey XOR kdf(r), sent privately to this buyer
 *   buyer:   locks a token to (h AND the seller's pubkey), refundable to
 *            the buyer after a locktime, and hands it to the seller
 *   seller:  can only redeem by revealing r to the mint (plus a signature)
 *   buyer:   reads r back from the mint's proof state (NUT-07 witness), even
 *            if the seller goes silent, and unwraps the key
 *
 * The mint learns r but never sees `wrapped`, so it cannot decrypt. What this
 * does NOT give: proof, before paying, that `wrapped` is correct. That needs a
 * SNARK (zero-knowledge contingent payment); the plaintext hash in the signed
 * manifest still bounds the loss to one segment.
 *
 * Run: npm run experiment:htlc   (needs the local test mint)
 */
import { createHash, randomBytes } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  CheckStateEnum,
  P2PKBuilder,
  Wallet,
  createHTLCHash,
  getEncodedToken,
  getHTLCWitnessPreimage,
  type Proof,
} from '@cashu/cashu-ts';
import { ViewerWallet } from '../lib/viewer-wallet.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const PRICE = 1;

const keypair = () => {
  const sk = secp256k1.utils.randomSecretKey();
  return { sk: bytesToHex(sk), pk: bytesToHex(secp256k1.getPublicKey(sk, true)) };
};
const kdf = (r: string) => createHash('sha256').update('ppk-htlc-wrap').update(Buffer.from(r, 'hex')).digest().subarray(0, 16);
const xor = (a: Uint8Array, b: Uint8Array) => Buffer.from(a.map((x, i) => x ^ b[i]!));
const sum = (ps: Proof[]) => ps.reduce((s, p) => s + p.amount.toNumber(), 0);

/** Seller side of one sale: a fresh secret per buyer and segment. */
function sellerOffer(segmentKey: Buffer) {
  const { hash, preimage } = createHTLCHash(bytesToHex(randomBytes(32)));
  return { offer: { hash, wrapped: xor(segmentKey, kdf(preimage)) }, preimage };
}

/** Buyer: lock `PRICE` to (hash AND seller key), refundable to the buyer after `lockSeconds`. */
async function buyerLock(viewer: ViewerWallet, hash: string, sellerPk: string, buyerPk: string, lockSeconds: number) {
  const lock = new P2PKBuilder()
    .addHashlock(hash)
    .addLockPubkey(sellerPk)
    .lockUntil(Math.floor(Date.now() / 1000) + lockSeconds)
    .addRefundPubkey(buyerPk)
    .toOptions();
  const proofs = (viewer as unknown as { proofs: Proof[] }).proofs;
  const { keep, send } = await viewer.wallet.ops.send(PRICE, proofs).includeFees(true).asP2PK(lock).run();
  (viewer as unknown as { proofs: Proof[] }).proofs = keep;
  return send;
}

/** Seller redeems: needs both the preimage and its own signature. */
async function sellerRedeem(wallet: Wallet, locked: Proof[], preimage: string, sellerSk: string) {
  const withPreimage = locked.map((p) => ({ ...p, witness: { preimage, signatures: [] as string[] } }));
  return wallet.receive(withPreimage, { privkey: sellerSk });
}

/** Buyer recovers the preimage from the mint once the seller has redeemed. */
async function buyerLearnPreimage(wallet: Wallet, locked: Proof[]) {
  const states = await wallet.checkProofsStates(locked);
  for (const s of states) {
    if (s.state === CheckStateEnum.SPENT && s.witness) {
      const pre = getHTLCWitnessPreimage(s.witness);
      if (pre) return pre;
    }
  }
  return undefined;
}

async function scenario(name: string, fn: () => Promise<string>) {
  try {
    console.log(`✔ ${name}: ${await fn()}`);
  } catch (e) {
    console.log(`✘ ${name}: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

const seller = keypair();
const buyer = keypair();
const sellerWallet = new Wallet(MINT, { unit: 'sat' });
await sellerWallet.loadMint();
const viewer = await ViewerWallet.open(MINT);
await viewer.topUp(32);
const segmentKey = randomBytes(16);
console.log(`mint ${MINT}, viewer balance ${viewer.balance} sat\n`);

await scenario('honest exchange: buyer recovers the key from the mint even though the seller never sends it', async () => {
  const { offer, preimage } = sellerOffer(segmentKey);
  const locked = await buyerLock(viewer, offer.hash, seller.pk, buyer.pk, 600);
  const token = getEncodedToken({ mint: MINT, unit: 'sat', proofs: locked }); // what travels to the seller
  const earned = await sellerRedeem(sellerWallet, sellerWallet.decodeToken(token).proofs, preimage, seller.sk);
  // The seller now goes silent. The buyer asks the mint instead:
  const learned = await buyerLearnPreimage(sellerWallet, locked);
  if (!learned) throw new Error('mint did not reveal the preimage');
  const key = xor(offer.wrapped, kdf(learned));
  if (!key.equals(segmentKey)) throw new Error('unwrapped key mismatch');
  return `seller earned ${sum(earned)} sat, buyer unwrapped the correct key from the mint's witness`;
});

await scenario('a thief who learns the preimage cannot take the payment (seller signature required)', async () => {
  const { offer, preimage } = sellerOffer(segmentKey);
  const locked = await buyerLock(viewer, offer.hash, seller.pk, buyer.pk, 600);
  const thief = keypair();
  try {
    // The thief has r (e.g. a routing node or the mint saw it) but not the seller's key.
    await sellerRedeem(sellerWallet, locked, preimage, thief.sk);
  } catch {
    const earned = await sellerRedeem(sellerWallet, locked, preimage, seller.sk);
    return `thief rejected by the mint; real seller then redeemed ${sum(earned)} sat`;
  }
  throw new Error('thief redeemed the locked token');
});

await scenario('seller cannot redeem with a wrong secret', async () => {
  const { offer, preimage } = sellerOffer(segmentKey);
  const locked = await buyerLock(viewer, offer.hash, seller.pk, buyer.pk, 600);
  try {
    await sellerRedeem(sellerWallet, locked, bytesToHex(randomBytes(32)), seller.sk);
  } catch {
    await sellerRedeem(sellerWallet, locked, preimage, seller.sk); // clean up
    return 'mint rejected the wrong preimage';
  }
  throw new Error('wrong preimage accepted');
});

await scenario('seller never redeems: buyer reclaims after the locktime', async () => {
  const { offer } = sellerOffer(segmentKey);
  const locked = await buyerLock(viewer, offer.hash, seller.pk, buyer.pk, 3);
  try {
    await viewer.wallet.receive(locked, { privkey: buyer.sk });
    throw new Error('refund accepted before locktime');
  } catch (e) {
    if ((e as Error).message.includes('before locktime')) throw e;
  }
  await new Promise((r) => setTimeout(r, 4500));
  const back = await viewer.wallet.receive(locked, { privkey: buyer.sk });
  return `refund refused before locktime (only the hash-lock path is open), accepted after: ${sum(back)} sat back`;
});
