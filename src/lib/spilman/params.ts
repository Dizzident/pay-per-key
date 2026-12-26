/**
 * Channel parameters, the channel secret and the `channel_id`
 * (NUT-XX "Channel parameters, `channel_id` and the channel secret").
 */
import { MAX_NAME, noEndSlashes } from '../end-slashes.ts';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';

export class SpilmanError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SpilmanError';
  }
}

/** The draft's two commitment modes (see rerandomize.ts for the second). */
export type CommitmentMode = 'ordinary' | 'rerandomized';

/**
 * The channel parameters, with the draft's field names (this is also their
 * JSON form). `commitment_mode` is present only for rerandomized channels:
 * the draft requires JSON encoders to omit it for ordinary mode.
 */
export interface ChannelParams {
  /** Alice's 33-byte compressed SEC1 key, hex. May be ephemeral, for this channel only. */
  sender_pubkey: string;
  /** Charlie's 33-byte compressed SEC1 key, hex. */
  receiver_pubkey: string;
  mint: string;
  unit: string;
  /** Most that can be paid to Charlie. */
  capacity: number;
  /** Nominal value of the funding token; at least the minimum for `capacity` (see amounts.ts). */
  funding_token_amount: number;
  /** Lowercase hex, version byte included (V1 `00…`, 8 bytes; V2 `01…`, 33 bytes). */
  keyset_id: string;
  input_fee_ppk: number;
  /** 0 means no limit. */
  maximum_amount_for_one_output: number;
  /** Unix seconds. */
  setup_timestamp: number;
  /** Unix seconds; the funding proofs' NUT-11 `locktime`. */
  expiry_timestamp: number;
  /** `"rerandomized"` for mint-rerandomized commitments (NUT-03 PR #463); absent for ordinary. */
  commitment_mode?: 'rerandomized';
}

export const commitmentModeOf = (p: Pick<ChannelParams, 'commitment_mode'>): CommitmentMode => (p.commitment_mode === 'rerandomized' ? 'rerandomized' : 'ordinary');

const PUBKEY_RE = /^0[23][0-9a-f]{64}$/;

export function isValidPubkey(hex: string): boolean {
  if (!PUBKEY_RE.test(hex)) return false;
  try {
    secp256k1.Point.fromHex(hex).assertValidity();
    return true;
  } catch {
    return false;
  }
}

/** Keyset-ID versions this draft covers: V1 (`00`, 8 bytes) and V2 (`01`, 33 bytes). */
export function keysetVersion(id: string): 1 | 2 | undefined {
  if (/^00[0-9a-f]{14}$/.test(id)) return 1;
  if (/^01[0-9a-f]{64}$/.test(id)) return 2;
  return undefined;
}

/** NUT-00 mint URL normalisation as the draft requires it: trailing `/` removed, nothing else. */
export const normalizeMint = (url: string) => noEndSlashes(url);

const isU64 = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/**
 * Validate channel parameters received as JSON (or built locally). Hex is
 * normalised to lowercase. `commitment_mode`: absent or `"ordinary"` gives an
 * ordinary channel (the field omitted), `"rerandomized"` a rerandomized one;
 * anything else (unknown strings, null, non-strings) is rejected, as the
 * draft requires.
 */
export function parseChannelParams(x: unknown): ChannelParams {
  const bad = (msg: string): never => {
    throw new SpilmanError('bad_params', msg);
  };
  if (typeof x !== 'object' || x === null || Array.isArray(x)) bad('channel parameters must be an object');
  const o = x as Record<string, unknown>;
  let rerandomized = false;
  if ('commitment_mode' in o) {
    const m = o.commitment_mode;
    if (m === 'rerandomized') rerandomized = true;
    else if (m !== 'ordinary') bad('commitment_mode must be omitted, "ordinary" or "rerandomized"');
  }
  const str = (k: string) => (typeof o[k] === 'string' && (o[k] as string).length > 0 && (o[k] as string).length <= MAX_NAME ? (o[k] as string) : bad(`${k} must be a string of 1 to ${MAX_NAME} characters`));
  const num = (k: string) => (isU64(o[k]) ? (o[k] as number) : bad(`${k} must be a non-negative safe integer`));
  const pub = (k: string) => {
    const v = str(k).toLowerCase();
    return isValidPubkey(v) ? v : bad(`${k} must be a 33-byte compressed secp256k1 point`);
  };
  const keyset_id = str('keyset_id').toLowerCase();
  if (!keysetVersion(keyset_id)) bad('keyset_id must be a V1 or V2 hex keyset id');
  const p: ChannelParams = {
    sender_pubkey: pub('sender_pubkey'),
    receiver_pubkey: pub('receiver_pubkey'),
    mint: str('mint'),
    unit: str('unit'),
    capacity: num('capacity'),
    funding_token_amount: num('funding_token_amount'),
    keyset_id,
    input_fee_ppk: num('input_fee_ppk'),
    maximum_amount_for_one_output: num('maximum_amount_for_one_output'),
    setup_timestamp: num('setup_timestamp'),
    expiry_timestamp: num('expiry_timestamp'),
    ...(rerandomized && { commitment_mode: 'rerandomized' as const }),
  };
  if (p.sender_pubkey === p.receiver_pubkey) bad('sender and receiver keys must differ');
  return p;
}

// ---------------------------------------------------------------- channel secret

const CHANNEL_SECRET_INFO = utf8ToBytes('Cashu_Spilman_channel_secret_v1');

/**
 * `channel_secret = HKDF-SHA256(salt = "", ikm = SHA256(compressed(my_sk * their_pk)), info, 32)`.
 * Alice calls it with (alice_sk, receiver_pubkey), Charlie with (charlie_sk, sender_pubkey).
 */
export function deriveChannelSecret(mySecretKeyHex: string, theirPubkeyHex: string): Uint8Array {
  const shared = secp256k1.getSharedSecret(hexToBytes(mySecretKeyHex), hexToBytes(theirPubkeyHex), true);
  const dh = sha256(shared);
  // An empty salt is the RFC 5869 default (HashLen zeros give the same HMAC key).
  return hkdf(sha256, dh, new Uint8Array(0), CHANNEL_SECRET_INFO, 32);
}

// ---------------------------------------------------------------- TLV and channel_id

/** Lightning BOLT-1 `bigsize`, canonical (minimal) form. */
export function bigsize(n: number | bigint): Uint8Array {
  const v = BigInt(n);
  if (v < 0n || v > 0xffff_ffff_ffff_ffffn) throw new RangeError('bigsize out of range');
  if (v < 0xfdn) return Uint8Array.of(Number(v));
  if (v <= 0xffffn) return beBytes(0xfd, v, 2);
  if (v <= 0xffff_ffffn) return beBytes(0xfe, v, 4);
  return beBytes(0xff, v, 8);
}

function beBytes(prefix: number, v: bigint, len: number): Uint8Array {
  const out = new Uint8Array(1 + len);
  out[0] = prefix;
  for (let i = len; i >= 1; i--, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
}

/** `tu64`: big-endian with every leading zero byte removed (0 is empty). */
export function tu64(n: number | bigint): Uint8Array {
  let v = BigInt(n);
  if (v < 0n || v > 0xffff_ffff_ffff_ffffn) throw new RangeError('tu64 out of range');
  const bytes: number[] = [];
  for (; v > 0n; v >>= 8n) bytes.unshift(Number(v & 0xffn));
  return Uint8Array.from(bytes);
}

const record = (type: number, value: Uint8Array) => concatBytes(bigsize(type), bigsize(value.length), value);

/** The canonical channel-parameter TLV stream: records 0..24, and record 26 (`0x01`) for rerandomized mode only. */
export function encodeChannelParamsTlv(p: ChannelParams, channelSecret: Uint8Array): Uint8Array {
  if (channelSecret.length !== 32) throw new SpilmanError('bad_secret', 'channel secret must be 32 bytes');
  return concatBytes(
    record(0, tu64(1)),
    record(2, utf8ToBytes(normalizeMint(p.mint))),
    record(4, utf8ToBytes(p.unit)),
    record(6, tu64(p.capacity)),
    record(8, tu64(p.funding_token_amount)),
    record(10, hexToBytes(p.keyset_id)),
    record(12, tu64(p.input_fee_ppk)),
    record(14, tu64(p.maximum_amount_for_one_output)),
    record(16, hexToBytes(p.sender_pubkey)),
    record(18, hexToBytes(p.receiver_pubkey)),
    record(20, tu64(p.setup_timestamp)),
    record(22, tu64(p.expiry_timestamp)),
    record(24, channelSecret),
    p.commitment_mode === 'rerandomized' ? record(26, Uint8Array.of(1)) : new Uint8Array(0),
  );
}

const CHANNEL_ID_TAG = sha256(utf8ToBytes('Cashu_Spilman_channel_id'));

/** `channel_id = SHA256(tag || tag || tlv)`, `tag = SHA256("Cashu_Spilman_channel_id")`; lowercase hex. */
export function computeChannelId(p: ChannelParams, channelSecret: Uint8Array): string {
  return bytesToHex(sha256(concatBytes(CHANNEL_ID_TAG, CHANNEL_ID_TAG, encodeChannelParamsTlv(p, channelSecret))));
}
