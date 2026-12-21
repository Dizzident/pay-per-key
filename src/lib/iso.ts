/** Isomorphic (Node + browser) primitives used by code shared with the web player. */
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';

export { bytesToHex, hexToBytes };

export const sha256Hex = (data: Uint8Array | string): string =>
  bytesToHex(sha256(typeof data === 'string' ? utf8ToBytes(data) : data));

export function base64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** Verify a standard Ed25519 signature (base64url) by a raw public key (base64url, JWK `x`). */
export function verifyEd25519(message: string, signature: string, publicKeyX: string): boolean {
  try {
    return ed25519.verify(base64urlToBytes(signature), utf8ToBytes(message), base64urlToBytes(publicKeyX));
  } catch {
    return false;
  }
}
