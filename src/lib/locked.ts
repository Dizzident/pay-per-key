import { onlyEcash, withKeysFor } from './keysets.ts';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import {
  P2PKBuilder,
  getEncodedToken,
  verifyMintSignatures,
  type P2PKOptions,
  type Proof,
  type Wallet,
} from '@cashu/cashu-ts';

/** Anything that can lock part of its balance to someone else's key (Node or browser wallet). */
export interface LockingWallet {
  readonly mintUrl: string;
  readonly unit: string;
  lockOut(amount: number, lock: P2PKOptions, denoms?: number[]): Promise<Proof[]>;
}

/**
 * Fee-amortised payments (Phase 2).
 *
 * The baseline costs two mint swaps per segment (the viewer splits, the creator
 * redeems). Here the viewer locks a batch of `price`-sized proofs to the
 * creator's key in ONE swap, then hands over one proof per segment with no mint
 * call. Only the creator can spend a proof locked to it (until the refund
 * locktime), so the key server can accept it offline, after checking:
 *   - the mint really signed it (NUT-12 DLEQ),
 *   - it is P2PK-locked to the creator alone, with a long enough locktime,
 *   - it has not been presented before (a local list of used secrets),
 * and then redeem accepted proofs in batches.
 */

export const newSecpKey = () => {
  const sk = secp256k1.utils.randomSecretKey();
  return { sk: bytesToHex(sk), pk: bytesToHex(secp256k1.getPublicKey(sk, true)) };
};
export const secpPublicKey = (skHex: string) => bytesToHex(secp256k1.getPublicKey(hexToBytes(skHex), true));

/** Prepaid proofs the viewer holds for one creator. */
export interface PrepaidPurse {
  creatorPubkey: string;
  mintUrl: string;
  unit: string;
  proofs: Proof[];
  /** Key that can reclaim unused proofs after `refundAfter`. */
  refundSk: string;
  refundAfter: number;
}

/**
 * A refund locktime (Unix seconds) that shows nothing of this device's clock,
 * which may be off by a telling amount: `lockSeconds` from the server's clock
 * (`serverNow`, e.g. from its Date header) when it is within an hour of ours;
 * otherwise our clock rounded up to the hour (it then shows only on the rare
 * viewing whose time falls within the clock's error before an hour).
 */
export function lockUntil(lockSeconds: number, serverNow?: number): number {
  const local = Math.floor(Date.now() / 1000);
  if (serverNow !== undefined && Number.isFinite(serverNow) && Math.abs(serverNow - local) <= 3600) return Math.floor(serverNow) + lockSeconds;
  return Math.ceil((local + lockSeconds) / 3600) * 3600;
}

export async function prepayLocked(
  viewer: LockingWallet,
  opts: { creatorPubkey: string; count: number; price: number; /** Instead of `count` of `price`: these. */ amounts?: number[]; lockSeconds: number; /** The key server's clock (see lockUntil). */ now?: number },
): Promise<PrepaidPurse> {
  const refund = newSecpKey();
  const refundAfter = lockUntil(opts.lockSeconds, opts.now);
  const lock = new P2PKBuilder().addLockPubkey(opts.creatorPubkey).lockUntil(refundAfter).addRefundPubkey(refund.pk).toOptions();
  const denoms = opts.amounts ?? Array.from({ length: opts.count }, () => opts.price);
  const proofs = await viewer.lockOut(denoms.reduce((x, y) => x + y, 0), lock, denoms);
  return { creatorPubkey: opts.creatorPubkey, mintUrl: viewer.mintUrl, unit: viewer.unit, proofs, refundSk: refund.sk, refundAfter };
}

/**
 * Take one prepaid proof worth at least `price` and encode it as a cashuB
 * token. Its DLEQ proof is kept: the key server accepts it offline only
 * because the DLEQ shows the mint signed it (acceptLockedProofs). The DLEQ
 * also lets the key server and the mint, together, find the swap that made
 * the proof; that swap is this viewing's own prepay (a purse never outlives
 * its KeySession), so it links nothing across viewings
 * (test/linkability.test.ts, "locked").
 */
export function spendFromPurse(purse: PrepaidPurse, price: number): string | undefined {
  const i = purse.proofs.findIndex((p) => p.amount.toNumber() >= price);
  if (i < 0) return undefined;
  const [proof] = purse.proofs.splice(i, 1);
  return getEncodedToken({ mint: purse.mintUrl, unit: purse.unit, proofs: [proof!] });
}

/** An amount as a mint's proofs make it up: powers of two, the largest first. */
export const binary = (amount: number): number[] => (amount > 0 ? [2 ** Math.floor(Math.log2(amount)), ...binary(amount - 2 ** Math.floor(Math.log2(amount)))] : []);
const sumOf = (ps: Proof[]) => ps.reduce((t, p) => t + p.amount.toNumber(), 0);
/** Of the purse, the largest that still fit in `price`. (Powers of two: if any of them make it up exactly, these do.) */
function towards(purse: PrepaidPurse | undefined, price: number): Proof[] {
  let left = price;
  return [...(purse?.proofs ?? [])].sort((a, b) => b.amount.toNumber() - a.amount.toNumber()).filter((p) => p.amount.toNumber() <= left && ((left -= p.amount.toNumber()), true));
}
/** The amounts that the purse lacks to pay `price` exactly. */
export function missingFor(purse: PrepaidPurse | undefined, price: number): number[] {
  return binary(price - sumOf(towards(purse, price)));
}
/** One token of exactly `price`, for keys sold together (lib/min-buy.ts). */
export function spendAmounts(purse: PrepaidPurse, price: number): string | undefined {
  const proofs = towards(purse, price);
  if (sumOf(proofs) !== price) return undefined;
  purse.proofs = purse.proofs.filter((p) => !proofs.includes(p));
  return getEncodedToken({ mint: purse.mintUrl, unit: purse.unit, proofs });
}

/** The longest a locked payment may be locked for: our record of it is kept as long. */
export const MAX_LOCK_SECONDS = 31 * 86_400;

/** The lock of a locked payment. */
export interface PlainLock {
  /** The key it is locked to, and those that must sign with it. */
  data: string;
  others: string[];
  locktime: number;
}
/** A compressed key that is a point on the curve, written as the mint compares it. */
const isPoint = (k: unknown): k is string => {
  if (typeof k !== 'string' || !/^0[23][0-9a-f]{64}$/.test(k)) return false;
  try {
    return !!secp256k1.Point.fromHex(k);
  } catch {
    return false;
  }
};

/**
 * Read a payment's lock, or say why it is not one we take. Only the shape
 * that prepayLocked and prepayAgent make: a payment is accepted without
 * asking the mint, so whatever the mint would make something else of, or
 * refuse for good, would be a key for nothing, and its sender could have the
 * money back after the locktime (review 55 H3, and the review after it). So:
 * the known fields and tags, each once, valid and different keys, all of them
 * signing, one refund key, and no SIG_ALL (the mint takes that only with
 * others of the very same lock). Other wallets' valid but different locks are
 * turned away: they can pay with a token that is redeemed at once.
 */
export function readLock(secret: string): PlainLock | string {
  let kind: unknown, d: { nonce?: unknown; data?: unknown; tags?: unknown };
  try {
    const x = JSON.parse(secret) as [unknown, typeof d];
    if (!Array.isArray(x) || x.length !== 2) return 'not a P2PK proof';
    [kind, d] = x;
    // (Written in just one way: a field named twice, say, is not read one way here and another at the mint.)
    if (kind !== 'P2PK' || !d || typeof d !== 'object') return 'not a P2PK proof';
    if (JSON.stringify(x) !== secret) return 'malformed lock';
  } catch {
    return 'not a P2PK proof';
  }
  if (Object.keys(d).sort().join() !== 'data,nonce,tags' || typeof d.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(d.nonce)) return 'malformed lock';
  if (!Array.isArray(d.tags) || !d.tags.every((t) => Array.isArray(t) && t.length >= 2 && t.every((x) => typeof x === 'string'))) return 'malformed lock';
  const tags = new Map((d.tags as string[][]).map((t) => [t[0]!, t.slice(1)]));
  if (tags.size !== d.tags.length || [...tags.keys()].some((n) => !['pubkeys', 'n_sigs', 'locktime', 'refund', 'n_sigs_refund', 'sigflag'].includes(n))) return 'lock with tags this service does not know';
  const one = (name: string, otherwise: string) => (tags.has(name) ? (tags.get(name)!.length === 1 ? tags.get(name)![0]! : undefined) : otherwise);
  if (one('sigflag', 'SIG_INPUTS') !== 'SIG_INPUTS') return 'lock must be SIG_INPUTS';
  // A locktime is required: the record of used secrets expires after it, so without one an
  // old, redeemed proof would be accepted again once its record is pruned.
  if (!tags.has('locktime')) return 'no refund locktime: pay online instead';
  const locktime = one('locktime', '');
  if (!locktime || !/^[1-9]\d{0,11}$/.test(locktime)) return 'malformed locktime';
  if (Number(locktime) > Date.now() / 1000 + MAX_LOCK_SECONDS) return 'refund locktime too far ahead';
  const [others, refund] = [tags.get('pubkeys') ?? [], tags.get('refund') ?? []];
  const keys = [d.data, ...others];
  if (!keys.every(isPoint) || new Set(keys.map((k) => (k as string).slice(2))).size !== keys.length) return 'malformed lock';
  if (one('n_sigs', '1') !== String(keys.length)) return 'lock admits other spenders';
  if (refund.length !== 1 || !isPoint(refund[0]) || one('n_sigs_refund', '1') !== '1') return 'malformed refund';
  return { data: d.data as string, others, locktime: Number(locktime) };
}

/** When a locked proof can be taken back by its sender (Unix seconds); 0 if it says nothing of that. */
export function lockExpiry(secret: string): number {
  try {
    const t = Number((JSON.parse(secret) as [string, { tags?: string[][] }])[1].tags?.find((x) => x[0] === 'locktime')?.[1]);
    return Number.isFinite(t) && t > 0 ? t : 0;
  } catch {
    return 0;
  }
}

export type LockedCheck = { ok: true; amount: number } | { ok: false; reason: string };

/** Offline acceptance of proofs locked to `creatorPubkey`. Records accepted secrets in `seen`. */
export async function acceptLockedProofs(
  wallet: Wallet,
  proofs: Proof[],
  opts: { creatorPubkey: string; minLockSeconds: number; seen: { has(secret: string): boolean; add(secret: string): unknown } },
): Promise<LockedCheck> {
  const now = Math.floor(Date.now() / 1000);
  const inThis = new Set<string>();
  onlyEcash(proofs);
  for (const p of proofs) {
    // Twice in one payment would count twice here; the mint would only take it once.
    if (opts.seen.has(p.secret) || inThis.has(p.secret)) return { ok: false, reason: 'proof already presented' };
    inThis.add(p.secret);
    const lock = readLock(p.secret);
    if (typeof lock === 'string') return { ok: false, reason: lock };
    if (lock.data !== opts.creatorPubkey) return { ok: false, reason: 'not locked to this creator' };
    // Extra spending keys would let someone else redeem it before us.
    if (lock.others.length) return { ok: false, reason: 'lock admits other spenders' };
    if (!(lock.locktime >= now + opts.minLockSeconds)) return { ok: false, reason: 'refund locktime too soon' };
  }
  await withKeysFor(wallet, proofs);
  const { invalid } = await verifyMintSignatures(proofs, (id) => wallet.getKeyset(id), { require: true });
  if (invalid.length) return { ok: false, reason: 'missing or invalid DLEQ (not signed by the mint)' };
  // Again, now that nothing is waited for before it is on record: the same proof may have been shown meanwhile.
  if (proofs.some((p) => opts.seen.has(p.secret))) return { ok: false, reason: 'proof already presented' };
  for (const p of proofs) opts.seen.add(p.secret);
  return { ok: true, amount: proofs.reduce((s, p) => s + p.amount.toNumber(), 0) };
}
