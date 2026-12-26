/**
 * One secret per creator (GAPS D5), and a way back when it is lost or stolen.
 *
 * The Nostr key is the creator. It comes from 12 BIP-39 words (NIP-06), and
 * the two other keys a creator needs are derived from it, one-way, with
 * HKDF-SHA256 and a label per purpose:
 *  - the lock key (secp256k1) that viewers lock prepaid ecash and channels
 *    to. NIP-61 says ecash MUST NOT be locked to the main Nostr key, and it
 *    lives on the always-online key server, so it must be a different key;
 *    deriving it means there is still only one thing to back up, and the key
 *    server holding it learns nothing about the Nostr key. It is normalised
 *    to an even-y point, so its 02-prefixed form is the x-only key NIP-61
 *    clients expect. It is announced in NIP-61 kind:10019.
 *  - the Ed25519 key that signs manifests (the manifest format predates the
 *    Nostr layer; the video event pins the manifest's hash anyway).
 * Rotating the Nostr key rotates both.
 *
 * Recovery is a second, cold key: the NIP-D8 draft's migration key
 * (identity.ts), generated at creation, committed in a kind:260 event, and
 * kept offline (its own 12 words). It can do exactly one thing: name a
 * successor key in a kind:261.
 */
import { createPrivateKey } from 'node:crypto';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { generateSeedWords, privateKeyFromSeedWords, validateWords } from 'nostr-tools/nip06';
import { bytesToHex, hexToBytes } from '../lib/iso.ts';
import type { CreatorKeys } from '../lib/crypto.ts';

const N = secp256k1.Point.CURVE().n;
const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const label = (purpose: string) => new TextEncoder().encode(`pay-per-key/${purpose}/v1`);
const derive = (nostrSk: string, purpose: string) => hkdf(sha256, hexToBytes(nostrSk), new TextEncoder().encode('pay-per-key'), label(purpose), 32);

/** The secp256k1 lock key for a Nostr key: derived one-way, and with an even-y public key (02…). */
export function deriveLockKey(nostrSk: string): string {
  let d = (BigInt(`0x${bytesToHex(derive(nostrSk, 'lock-key'))}`) % (N - 1n)) + 1n;
  if (secp256k1.getPublicKey(hexToBytes(d.toString(16).padStart(64, '0')), true)[0] === 3) d = N - d;
  return d.toString(16).padStart(64, '0');
}

/** The Ed25519 manifest-signing key for a Nostr key, in the format the packager takes. */
export function deriveManifestKeys(nostrSk: string): CreatorKeys {
  const seed = derive(nostrSk, 'manifest-key');
  const x = b64url(ed25519.getPublicKey(seed));
  const pem = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: b64url(seed), x }, format: 'jwk' }).export({ format: 'pem', type: 'pkcs8' }).toString();
  return { publicKey: x, privateKeyPem: pem };
}

/** A Nostr key from 12 words (NIP-06, account 0). */
export function nostrKeyFromWords(words: string): string {
  const w = words.trim().toLowerCase().split(/\s+/).join(' ');
  if (!validateWords(w)) throw new Error('not a valid 12-word backup (checksum failed)');
  return bytesToHex(privateKeyFromSeedWords(w));
}

/** Fresh words and the keys they give: a creator's whole secret. */
export function newCreatorSecret(): { words: string; nostrSk: string; lockSk: string; manifestKeys: CreatorKeys } {
  const words = generateSeedWords();
  const nostrSk = nostrKeyFromWords(words);
  return { words, nostrSk, lockSk: deriveLockKey(nostrSk), manifestKeys: deriveManifestKeys(nostrSk) };
}

/** A fresh cold recovery (migration) key, as words to write down and the key they give. */
export const newRecoveryKey = () => recoveryKeyFrom(generateSeedWords());
export function recoveryKeyFrom(words: string): { words: string; sk: string; pubkey: string } {
  const sk = nostrKeyFromWords(words);
  return { words, sk, pubkey: bytesToHex(secp256k1.getPublicKey(hexToBytes(sk), true).slice(1)) };
}
