/**
 * Delivery tickets (docs/RETAINERS.md). With each key it buys, a viewer gets
 * one ticket from the creator's key server, signed blind: the server cannot
 * recognise it later. Each is made out to one seeder the creator retains,
 * chosen by the viewer and hidden from the server, and to the creator who
 * paid that seeder: it is worth nothing at any other, and counts against
 * nobody else's capacity there. The viewer hands it to that seeder, which serves one segment for
 * it. So a ticket stands for one key sold, and a seeder that wants to look
 * busy has to buy keys.
 *
 * Blind BLS signatures (Boldyreva 2003) over BLS12-381, from @noble/curves:
 * anyone can check a ticket against the video's public ticket key, which the
 * creator publishes in a signed event. The key is one per video, the same
 * for every viewer: a viewer checks its ticket against it, so a server that
 * signed with a key of the viewer's own (to know it again) is found out.
 */
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

const S = bls.shortSignatures;
const Fr = bls.fields.Fr;
const G1 = bls.G1.Point;
const utf8 = (s: string) => new TextEncoder().encode(s);
const point = (at: TicketFor, nonce: string) => S.hash(hexToBytes(at.creator + at.seller + nonce), 'PPK-TICKET-V3_BLS12381G1_XMD:SHA-256_SSWU_RO_');
/** A point someone sent: on the curve and in the right subgroup, or an error. */
const received = (hex: string) => {
  const p = G1.fromHex(hex);
  p.assertValidity();
  if (p.is0()) throw new Error('not a ticket');
  return p;
};

/** Whom a ticket is made out to, by their Nostr public keys: the seeder that serves for it, and the creator that paid it. */
export interface TicketFor {
  creator: string;
  seller: string;
}
/** A ticket: 32 random bytes, and the signature on the two public keys and them, hex. */
export interface Ticket {
  nonce: string;
  sig: string;
}
/** Bytes of one ticket in a published file: nonce, then signature. */
export const TICKET_BYTES = 80;

/** A video's ticket key, from the creator's own secret. */
export const ticketSecret = (creatorSk: string, contentId: string) => bls.utils.randomSecretKey(hkdf(sha256, hexToBytes(creatorSk), utf8('ppk-tickets-v1'), utf8(contentId), 48));
export const ticketPublic = (sk: Uint8Array) => S.getPublicKey(sk).toHex(true);

/** The viewer's side: what to send with a purchase, and how to open the answer. `made`: to keep, and to go on with later. */
export function requestTicket(at: TicketFor, made = { nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(32))), blind: bytesToHex(bls.utils.randomSecretKey()) }): { blinded: string; made: { nonce: string; blind: string }; open: (answer: string, publicKey: string) => Ticket | undefined } {
  const { nonce } = made;
  const r = Fr.fromBytes(hexToBytes(made.blind));
  return {
    made,
    blinded: point(at, nonce).multiply(r).toHex(true),
    open(answer, publicKey) {
      try {
        const t = { nonce, sig: received(answer).multiply(Fr.inv(r)).toHex(true) };
        return checkTicket(t, publicKey, at) ? t : undefined;
      } catch {
        return undefined;
      }
    },
  };
}

/** The key server's side. */
export const signBlinded = (blinded: string, sk: Uint8Array) => received(blinded).multiply(Fr.fromBytes(sk)).toHex(true);

export function checkTicket(t: Ticket, publicKey: string, at: TicketFor): boolean {
  try {
    if (typeof t.nonce !== 'string' || typeof t.sig !== 'string' || !/^[0-9a-f]{64}$/.test(t.nonce) || !/^[0-9a-f]{96}$/.test(t.sig)) return false;
    const pk = bls.G2.Point.fromHex(publicKey);
    pk.assertValidity();
    return !pk.is0() && S.verify(received(t.sig), point(at, t.nonce), pk);
  } catch {
    return false;
  }
}
/** The same for the creator, who has the secret: about four times as fast. */
export function checkOwnTicket(t: Ticket, sk: Uint8Array, at: TicketFor): boolean {
  return typeof t.nonce === 'string' && typeof t.sig === 'string' && /^[0-9a-f]{64}$/.test(t.nonce) && point(at, t.nonce).multiply(Fr.fromBytes(sk)).toHex(true) === t.sig;
}
/** A ticket the creator makes for itself, to test a seeder as a viewer would. */
export const ownTicket = (sk: Uint8Array, at: TicketFor, nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(32)))): Ticket => {
  return { nonce, sig: point(at, nonce).multiply(Fr.fromBytes(sk)).toHex(true) };
};

/** Names a creator's ticket key in a header, so that a seeder checks a ticket against that key only: the same for every viewer of a video. */
export const ticketKeyId = (publicKey: string, creator: string) => bytesToHex(sha256(utf8(creator + publicKey))).slice(0, 32);
export const ticketHeader = (t: Ticket, publicKey: string, creator: string) => `${t.nonce}.${t.sig}.${ticketKeyId(publicKey, creator)}`;
export function parseTicket(header: string): (Ticket & { key: string }) | undefined {
  const m = /^([0-9a-f]{64})\.([0-9a-f]{96})\.([0-9a-f]{32})$/.exec(header);
  return m ? { nonce: m[1]!, sig: m[2]!, key: m[3]! } : undefined;
}

/** Tickets as published: sorted by nonce, so that one listed twice shows. */
export function packTickets(ts: Ticket[]): Uint8Array {
  const out = new Uint8Array(ts.length * TICKET_BYTES);
  [...ts].sort((a, b) => (a.nonce < b.nonce ? -1 : 1)).forEach((t, i) => (out.set(hexToBytes(t.nonce), i * TICKET_BYTES), out.set(hexToBytes(t.sig), i * TICKET_BYTES + 32)));
  return out;
}
/** The tickets in a published file, or undefined if it is not a sorted list without repeats. */
export function unpackTickets(b: Uint8Array): Ticket[] | undefined {
  if (b.length % TICKET_BYTES) return undefined;
  const out = Array.from({ length: b.length / TICKET_BYTES }, (_, i) => ({ nonce: bytesToHex(b.slice(i * TICKET_BYTES, i * TICKET_BYTES + 32)), sig: bytesToHex(b.slice(i * TICKET_BYTES + 32, (i + 1) * TICKET_BYTES)) }));
  return out.every((t, i) => !i || out[i - 1]!.nonce < t.nonce) ? out : undefined;
}
