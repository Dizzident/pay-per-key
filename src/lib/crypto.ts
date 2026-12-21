import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { canonicalJson } from './canonical.ts';

export const sha256Hex = (data: Uint8Array | string): string =>
  createHash('sha256').update(data).digest('hex');

/** HLS "AES-128" = AES-128-CBC with PKCS#7 padding, one key + IV per segment. */
export function encryptSegment(plain: Uint8Array, key: Uint8Array, iv: Uint8Array): Buffer {
  const c = createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([c.update(plain), c.final()]);
}

export function decryptSegment(cipher: Uint8Array, key: Uint8Array, iv: Uint8Array): Buffer {
  const d = createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([d.update(cipher), d.final()]);
}

export const newSegmentKey = (): Buffer => randomBytes(16);
export const newIv = (): Buffer => randomBytes(16);

/** Creator identity: an Ed25519 key pair. Public key is exchanged as base64url (JWK `x`). */
export interface CreatorKeys {
  publicKey: string;
  privateKeyPem: string;
}

export function generateCreatorKeys(): CreatorKeys {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ format: 'jwk' }).x as string,
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
}

const publicKeyFromX = (x: string): KeyObject =>
  createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });

export function signEd25519(message: string, privateKeyPem: string): string {
  return sign(null, Buffer.from(message), createPrivateKey(privateKeyPem)).toString('base64url');
}

export function verifyEd25519(message: string, signature: string, publicKeyX: string): boolean {
  try {
    return verify(null, Buffer.from(message), publicKeyFromX(publicKeyX), Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

/** Sign a manifest (Node only; verification lives in the isomorphic manifest.ts). */
export function signManifest(
  manifest: import('./manifest.ts').Manifest,
  creatorPrivateKeyPem: string,
): import('./manifest.ts').SignedManifest {
  return { manifest, signature: signEd25519(canonicalJson(manifest), creatorPrivateKeyPem) };
}
