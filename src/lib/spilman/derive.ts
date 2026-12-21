/**
 * Deterministic scalars and keys (NUT-XX "Deterministic outputs: secrets,
 * nonces, and blinding factors", "Funding Token Secret", "Commitment Output
 * Secrets"). Every value is an HMAC-SHA256 keyed with the channel secret, used
 * as a scalar only if it is in [1, n) (never reduced), else retried once with
 * a 0xff byte appended.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { deriveP2BKBlindedPubkeys, deriveP2BKSecretKey, deriveP2BKSecretKeys } from '@cashu/cashu-ts';
import { SpilmanError } from './params.ts';

const N = secp256k1.Point.CURVE().n;

export type OutputContext = 'funding' | 'sender' | 'receiver';
export type Stage1Context = 'sender_stage1' | 'receiver_stage1' | 'sender_stage1_refund';
export type Stage2Context = 'receiver_stage2' | 'sender_stage2';

const toBig = (b: Uint8Array) => BigInt('0x' + bytesToHex(b));

/** HMAC-SHA256(key, message) as a scalar in [1, n), with the draft's single 0xff retry. */
export function hmacScalarBytes(key: Uint8Array, message: Uint8Array): Uint8Array {
  for (const m of [message, concatBytes(message, Uint8Array.of(0xff))]) {
    const c = hmac(sha256, key, m);
    const v = toBig(c);
    if (v >= 1n && v < N) return c;
  }
  throw new SpilmanError('derivation_failed', 'no valid scalar after retry');
}


const u = utf8ToBytes;

/** `channel_id|context|amount|<kind>|index`, the nonce and blinding-factor messages. */
function outputMessage(channelId: string, ctx: OutputContext, amount: number, kind: 'nonce' | 'blinding', index: number) {
  return u(`${channelId}|${ctx}|${amount}|${kind}|${index}`);
}

/** `Secret.nonce` for (context, amount, index): 64 lowercase hex characters. */
export function outputNonce(channelSecret: Uint8Array, channelId: string, ctx: OutputContext, amount: number, index: number): string {
  return bytesToHex(hmacScalarBytes(channelSecret, outputMessage(channelId, ctx, amount, 'nonce', index)));
}

/** The Cashu blind-signature blinding factor r for (context, amount, index). */
export function outputBlindingFactor(channelSecret: Uint8Array, channelId: string, ctx: OutputContext, amount: number, index: number): bigint {
  return toBig(hmacScalarBytes(channelSecret, outputMessage(channelId, ctx, amount, 'blinding', index)));
}

/** Stage-1 (funding) key tweak: HMAC(secret, "Cashu_Spilman_stage1_key_tweak_v1" || channel_id || "|" || context). */
export function stage1Scalar(channelSecret: Uint8Array, channelId: string, ctx: Stage1Context): bigint {
  return toBig(hmacScalarBytes(channelSecret, u(`Cashu_Spilman_stage1_key_tweak_v1${channelId}|${ctx}`)));
}

/** P + s·G, compressed hex. */
export function tweakPubkey(pubkeyHex: string, scalar: bigint): string {
  const P = secp256k1.Point.fromHex(pubkeyHex).add(secp256k1.Point.BASE.multiply(scalar));
  if (P.equals(secp256k1.Point.ZERO)) throw new SpilmanError('derivation_failed', 'blinded key at infinity');
  return P.toHex(true);
}

/**
 * The secret key for a tweaked pubkey `P + s·G`, with BIP-340 parity handling
 * (cashu-ts NUT-28 helper): `p + s`, or `-p + s` if `P` is the negation of `p·G`.
 */
export function tweakedSecretKey(secretKeyHex: string, scalar: bigint, tweakedPubkeyHex: string): string {
  const sk = deriveP2BKSecretKey(secretKeyHex, scalar, hexToBytes(tweakedPubkeyHex));
  if (!sk) throw new SpilmanError('wrong_key', 'secret key does not match this blinded pubkey');
  return sk;
}

/** Per-output stage-2 ephemeral secret e (32 bytes). */
export function stage2Ephemeral(channelSecret: Uint8Array, channelId: string, ctx: Stage2Context, amount: number, index: number): Uint8Array {
  return hmacScalarBytes(channelSecret, u(`Cashu_Spilman_P2BK_ephemeral_v1${channelId}|${ctx}|${amount}|${index}`));
}

/**
 * NUT-28 blinding of the recipient's key with ephemeral `e`, slot 0:
 * `P' = P + SHA256("Cashu_P2BK_v1" || x(e·P) || 0x00)·G`. Returns P' and E = e·G.
 * (If both NUT-28 tweak candidates are invalid this throws; see the module notes.)
 */
export function stage2Blind(recipientPubkeyHex: string, e: Uint8Array): { pubkey: string; E: string } {
  const { blinded, Ehex } = deriveP2BKBlindedPubkeys([recipientPubkeyHex], e, true);
  return { pubkey: blinded[0]!, E: Ehex };
}

/** The recipient's side of NUT-28: the secret key for blinded pubkey P' given E. */
export function stage2SecretKey(secretKeyHex: string, E: string, blindedPubkeyHex: string): string {
  const [sk] = deriveP2BKSecretKeys(E, secretKeyHex, blindedPubkeyHex, true);
  if (!sk) throw new SpilmanError('wrong_key', 'secret key does not match this commitment output');
  return sk;
}

export const pubkeyOf = (skHex: string) => bytesToHex(secp256k1.getPublicKey(hexToBytes(skHex), true));
