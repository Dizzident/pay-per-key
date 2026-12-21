/**
 * Mint-rerandomized V2 swap outputs: the wallet side of NUT-03 PR #463
 * (SatsAndSports/nuts 1d528eb, `03.md` "Mint-rerandomized outputs (V2)",
 * vectors in `tests/03-tests.md`), which the draft's rerandomized commitment
 * mode uses for the close swap.
 *
 * A swap with `"rerandomize": true` is authorized by a SIG_ALL signature on a
 * tagged digest of the inputs and the ORIGINAL outputs. The mint then picks a
 * fresh 32-byte `R`, derives a scalar `t(R)`, and reserves and signs
 * `B' = B + t·G` instead of each `B`. So a blinded message signed earlier
 * (the blocked-close attack on ordinary mode) no longer stops the swap. The
 * response, and NUT-07 for the spent inputs, carry `rerandomization_r`; the
 * wallet unblinds with `r + t`.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { SpilmanError } from './params.ts';

const Point = secp256k1.Point;
const N = Point.CURVE().n;

/** `TaggedSHA256(tag, m) = SHA256(SHA256(tag) || SHA256(tag) || m)` (BIP-340 style). */
export function taggedSha256(tag: string, message: Uint8Array): Uint8Array {
  const t = sha256(utf8ToBytes(tag));
  return sha256(concatBytes(t, t, message));
}

/** `uint32_be(len(x)) || x`. */
function frame(x: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + x.length);
  new DataView(out.buffer).setUint32(0, x.length, false);
  out.set(x, 4);
  return out;
}

/** Minimal unsigned big-endian bytes, no leading zero byte; 0 is empty. */
export function minimalBytes(n: number | bigint): Uint8Array {
  let v = BigInt(n);
  if (v < 0n) throw new RangeError('negative amount');
  const bytes: number[] = [];
  for (; v > 0n; v >>= 8n) bytes.unshift(Number(v & 0xffn));
  return Uint8Array.from(bytes);
}

/** A raw 33-byte compressed point from its hex field (rejecting anything else). */
function pointBytes(hex: string, what: string): Uint8Array {
  if (!/^0[23][0-9a-fA-F]{64}$/.test(hex)) throw new SpilmanError('bad_point', `${what} is not a 33-byte compressed point`);
  return hexToBytes(hex.toLowerCase());
}

export const SIG_ALL_RERANDOMIZED_TAG = 'Cashu_SigAllRerandomized_v1';
export const OUTPUT_RERANDOMIZATION_TAG = 'Cashu_OutputRerandomization_secp256k1_v1';

/** The transcript the rerandomized SIG_ALL digest hashes (exposed for the vectors). */
export function rerandomizedSigAllMessage(
  inputs: { secret: string; C: string }[],
  outputs: { amount: number | bigint | { toBigInt(): bigint }; B_: string }[],
): Uint8Array {
  const parts: Uint8Array[] = [frame(new Uint8Array(0))];
  for (const p of inputs) parts.push(frame(utf8ToBytes(p.secret)), frame(pointBytes(p.C, 'input C')));
  for (const o of outputs) {
    const amount = typeof o.amount === 'object' ? o.amount.toBigInt() : o.amount;
    parts.push(frame(minimalBytes(amount)), sha256(pointBytes(o.B_, 'output B_')));
  }
  return concatBytes(...parts);
}

/**
 * The digest a rerandomized swap's SIG_ALL signatures sign, directly as a
 * BIP-340 message (no second hash): `TaggedSHA256("Cashu_SigAllRerandomized_v1",
 * frame("") || frame(secret_i) || frame(C_i) ... || frame(amount_j) || SHA256(B_j) ...)`,
 * over the ORIGINAL outputs in request order. Hex.
 */
export function rerandomizedSigAllDigest(
  inputs: { secret: string; C: string }[],
  outputs: { amount: number | bigint | { toBigInt(): bigint }; B_: string }[],
): string {
  return bytesToHex(taggedSha256(SIG_ALL_RERANDOMIZED_TAG, rerandomizedSigAllMessage(inputs, outputs)));
}

/** Parse `rerandomization_r`: exactly 64 lowercase hex characters (32 bytes). */
export function parseRandomness(r: unknown): Uint8Array {
  if (typeof r !== 'string' || !/^[0-9a-f]{64}$/.test(r)) throw new SpilmanError('bad_randomness', 'rerandomization_r must be 64 lowercase hex characters');
  return hexToBytes(r);
}

/**
 * `t(R)`: the first `TaggedSHA256("Cashu_OutputRerandomization_secp256k1_v1",
 * R || uint32_be(counter))`, counter from 0, that is in [1, n-1] as a
 * big-endian integer.
 */
export function outputTweak(R: string | Uint8Array): bigint {
  const r = typeof R === 'string' ? parseRandomness(R) : R;
  if (r.length !== 32) throw new SpilmanError('bad_randomness', 'R must be 32 bytes');
  const ctr = new Uint8Array(4);
  for (let counter = 0; counter < 2 ** 32; counter++) {
    new DataView(ctr.buffer).setUint32(0, counter, false);
    const c = BigInt('0x' + bytesToHex(taggedSha256(OUTPUT_RERANDOMIZATION_TAG, concatBytes(r, ctr))));
    if (c >= 1n && c < N) return c;
  }
  throw new SpilmanError('bad_randomness', 'no valid tweak for this R');
}

/** `B' = B + t·G`, compressed hex; the point at infinity is rejected. */
export function rerandomizePoint(B_: string, t: bigint): string {
  const B = Point.fromHex(bytesToHex(pointBytes(B_, 'B_')));
  const out = B.add(Point.BASE.multiply(t));
  if (out.equals(Point.ZERO)) throw new SpilmanError('bad_randomness', 'B + tG is the point at infinity');
  return out.toHex(true);
}

/** `(r + t) mod n`, the effective blinding factor of a rerandomized output; zero is rejected. */
export function effectiveBlinding(r: bigint, t: bigint): bigint {
  const e = (r + t) % N;
  if (e === 0n) throw new SpilmanError('bad_randomness', 'effective blinding factor is zero');
  return e;
}
