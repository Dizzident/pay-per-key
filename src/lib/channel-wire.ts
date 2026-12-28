/**
 * The HTTP wire format of payment channels between a payer (viewer, site,
 * seeder) and a receiver (key server, seeder), on top of the NUT-XX Spilman
 * messages (src/lib/spilman). Isomorphic: used by the browser too.
 *
 *   GET  /channel/info          -> ChannelOffer
 *   POST /channel/open          ChannelOpen {params, funding, start?} -> {channel_id}
 *   X-PPK-Channel: <JSON>       ChannelPaymentHeader (a PaymentUpdate, plus a request code when paying from credit)
 *   GET  /channel/<id>          -> ChannelStatus
 *   POST /channel/<id>/close    CloseRequest                          -> CloseReply
 */
import { schnorr } from '@noble/curves/secp256k1.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import type { CloseNotice, CommitmentMode, PaymentUpdate } from './spilman/index.ts';

/** What a receiver publishes about the channels it accepts: the public information the draft says Alice needs. */
export interface ChannelOffer {
  receiver_pubkey: string;
  mint: string;
  unit: string;
  /** The receiver's own keyset; `input_fee_ppk` is its fee. */
  keyset_id: string;
  /**
   * Every keyset the receiver accepts a channel in (all the mint's active
   * ones in its unit). A payer uses its own wallet's keyset and refuses an
   * offer without it: a channel in a keyset few wallets use would mark its
   * change when spent. Absent: `keyset_id` only (an older receiver).
   */
  keyset_ids?: string[];
  /**
   * The receiver's clock (Unix seconds) when it made the offer. The payer
   * takes it as the channel's `setup_timestamp` (and counts the expiry from
   * it), so its own clock, which may be off by a telling amount, is never
   * shown. Absent: an older receiver; the payer refuses to open a channel.
   */
  now?: number;
  input_fee_ppk: number;
  maximum_amount_for_one_output: number;
  /** Shortest and longest channel lifetime accepted, in seconds. */
  min_lifetime: number;
  max_lifetime: number;
  /**
   * While `max_lifetime` is 0 (no time to close more that end soon): the shortest and longest that are accepted all the
   * same. For those who pay for months, such as storage: a viewer's channel is short, and none is made longer for this.
   */
  long_lifetimes?: [number, number];
  max_capacity: number;
  /**
   * The commitment modes accepted (NUT-XX `commitment_mode`), preferred
   * first. Absent: ordinary only (an older receiver). `rerandomized` is
   * offered only when the mint advertises NUT-03 PR #463.
   */
  commitment_modes?: CommitmentMode[];
}

/**
 * With the opening, for a video or stream with a minimum to start (lib/min-buy.ts): what is started, and the channel's
 * first payment, which covers the minimum. So no channel is held open there for nothing. Not part of the draft.
 */
export interface OpeningPayment {
  content: string;
  index: number;
  payment: PaymentUpdate;
}

/**
 * The X-PPK-Channel header: a NUT-XX balance update. When the balance was
 * already signed ("signing ahead"), `code` binds this request to it.
 */
export interface ChannelPaymentHeader extends PaymentUpdate {
  code?: string;
}

export const encodePaymentHeader = (h: ChannelPaymentHeader) => JSON.stringify(h);

export function parsePaymentHeader(raw: string): ChannelPaymentHeader | undefined {
  try {
    const h = JSON.parse(raw) as ChannelPaymentHeader;
    if (typeof h !== 'object' || h === null) return undefined;
    if (typeof h.channel_id !== 'string' || !/^[0-9a-f]{64}$/.test(h.channel_id)) return undefined;
    if (!Number.isSafeInteger(h.balance) || h.balance < 0) return undefined;
    if (typeof h.signature !== 'string' || !/^[0-9a-f]{128}$/.test(h.signature)) return undefined;
    if (h.code !== undefined && (typeof h.code !== 'string' || !/^[0-9a-f]{32}$/.test(h.code))) return undefined;
    return { channel_id: h.channel_id, balance: h.balance, signature: h.signature, ...(h.code && { code: h.code }) };
  } catch {
    return undefined;
  }
}

/**
 * A short code binding one request (URL path) to the balance it is paid
 * from. Only the two parties can compute it (it is keyed with the channel
 * secret), so a copied header cannot spend the payer's credit elsewhere.
 * One HMAC instead of a Schnorr check. Not part of the draft.
 */
export function requestCode(channelSecret: Uint8Array, channelId: string, path: string, balance: number): string {
  return bytesToHex(hmac(sha256, channelSecret, utf8ToBytes(`ppk-key-request|${channelId}|${path}|${balance}`))).slice(0, 32);
}

export interface ChannelStatus {
  balance: number;
  consumed: number;
  capacity: number;
  expiry: number;
  closed: CloseReply | null;
}

/**
 * Ask the receiver to close now. `sig` (over closeMessage, by the sender's
 * channel key) shows the payer is asking; `final` offers to settle at a lower
 * balance than signed (unused prepaid credit, or 0 for an unused channel).
 */
export interface CloseRequest {
  sig: string;
  final?: PaymentUpdate;
  /**
   * With a give-away only (`final` is the whole capacity): the channel's own secret key, made for it alone. If the
   * channel was closed at less just before, its change is locked to that key, and the payer has gone: the receiver takes
   * it in with this, as the payer meant. It opens nothing that is not being given.
   */
  key?: string;
}

/**
 * The receiver's answer: the NUT-XX close notice (the mint's signatures on
 * the payer's outputs). `executed: false` means no close went to the mint
 * (nothing was paid): the payer takes its funding back after expiry.
 * Signatures may be missing after a close recovered from the mint; the payer
 * then restores its outputs itself (NUT-09).
 */
export interface CloseReply extends CloseNotice {
  executed: boolean;
}

export const closeMessage = (channelId: string) => bytesToHex(sha256(utf8ToBytes(`ppk-channel-close/${channelId}`)));

export function signCloseRequest(channelId: string, senderSecretKey: string): string {
  return bytesToHex(schnorr.sign(hexToBytes(closeMessage(channelId)), hexToBytes(senderSecretKey)));
}

export function verifyCloseRequest(channelId: string, sig: string, senderPubkey: string): boolean {
  try {
    return schnorr.verify(hexToBytes(sig), hexToBytes(closeMessage(channelId)), hexToBytes(senderPubkey).slice(1));
  } catch {
    return false;
  }
}
