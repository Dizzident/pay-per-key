import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import {
  P2PKBuilder,
  getEncodedToken,
  parseP2PKSecret,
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
  opts: { creatorPubkey: string; count: number; price: number; lockSeconds: number; /** The key server's clock (see lockUntil). */ now?: number },
): Promise<PrepaidPurse> {
  const refund = newSecpKey();
  const refundAfter = lockUntil(opts.lockSeconds, opts.now);
  const lock = new P2PKBuilder().addLockPubkey(opts.creatorPubkey).lockUntil(refundAfter).addRefundPubkey(refund.pk).toOptions();
  const denoms = Array.from({ length: opts.count }, () => opts.price);
  const proofs = await viewer.lockOut(opts.count * opts.price, lock, denoms);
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

/**
 * Are this lock's tags ones we can redeem with others, in one swap, and read
 * as the mint does? Each of the known ones once at most, and no SIG_ALL: the
 * mint takes a SIG_ALL proof only with others of the very same lock, so one
 * would hold up every payment redeemed with it until their senders could take
 * them back (review 55, H3).
 */
export function plainLock(tags: string[][] | undefined): string | undefined {
  if (tags === undefined) return undefined;
  if (!Array.isArray(tags) || !tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string'))) return 'malformed lock';
  const names = tags.map((t) => t[0]!);
  if (new Set(names).size !== names.length || names.some((n) => !['pubkeys', 'n_sigs', 'locktime', 'refund', 'n_sigs_refund', 'sigflag'].includes(n))) return 'lock with tags this service does not know';
  const value = (name: string) => tags.find((t) => t[0] === name)?.[1];
  if ((value('sigflag') ?? 'SIG_INPUTS') !== 'SIG_INPUTS') return 'lock must be SIG_INPUTS';
  if (!/^[1-9]\d{0,11}$/.test(value('locktime') ?? '1')) return 'malformed locktime';
  return undefined;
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
  for (const p of proofs) {
    // Twice in one payment would count twice here; the mint would only take it once.
    if (opts.seen.has(p.secret) || inThis.has(p.secret)) return { ok: false, reason: 'proof already presented' };
    inThis.add(p.secret);
    let kind: string, data: { data: string; tags?: string[][] };
    try {
      [kind, data] = parseP2PKSecret(p.secret) as [string, { data: string; tags?: string[][] }];
    } catch {
      return { ok: false, reason: 'not a P2PK proof' };
    }
    if (kind !== 'P2PK' || data.data !== opts.creatorPubkey) return { ok: false, reason: 'not locked to this creator' };
    const odd = plainLock(data.tags);
    if (odd) return { ok: false, reason: odd };
    const tag = (name: string) => data.tags?.find((t) => t[0] === name)?.slice(1);
    // Extra spending keys would let someone else redeem it before us.
    if (tag('pubkeys')?.length || (tag('n_sigs') && tag('n_sigs')![0] !== '1')) return { ok: false, reason: 'lock admits other spenders' };
    // A locktime is required: the record of used secrets expires after it, so without one an
    // old, redeemed proof would be accepted again once its record is pruned.
    const locktime = tag('locktime');
    if (!locktime) return { ok: false, reason: 'no refund locktime: pay online instead' };
    if (!(Number(locktime[0]) >= now + opts.minLockSeconds)) return { ok: false, reason: 'refund locktime too soon' };
  }
  const { invalid } = await verifyMintSignatures(proofs, (id) => wallet.getKeyset(id), { require: true });
  if (invalid.length) return { ok: false, reason: 'missing or invalid DLEQ (not signed by the mint)' };
  for (const p of proofs) opts.seen.add(p.secret);
  return { ok: true, amount: proofs.reduce((s, p) => s + p.amount.toNumber(), 0) };
}
