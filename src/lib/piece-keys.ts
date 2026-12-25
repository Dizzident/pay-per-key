/**
 * Keys for a backup (docs/BACKUPS.md, "Unique pieces"). After erasure coding,
 * each piece is encrypted once more under a key of its own that no host is
 * given, so what a host stores cannot be computed from the other pieces, from
 * the video's public ciphertext, or from another host's copy. Sia does the
 * same with every shard; in the literature it is MR-PDP (Curtmola et al.,
 * ICDCS 2008).
 *
 * Standard parts only: HKDF-SHA-256 for the keys, AES-256-CTR for the pieces
 * (their integrity comes from the piece's hash and Merkle root), AES-256-GCM
 * for the private record. A piece key encrypts one piece, once: a piece made
 * again (a repair, a move) gets the next generation, so its bytes differ, and
 * each backup has a salt of its own.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

const derive = (secret: string, salt: string, info: string) => new Uint8Array(hkdfSync('sha256', Buffer.from(secret, 'hex'), Buffer.from(salt, 'hex'), info, 32));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** A creator's backup secret, from their Nostr key: with that key and the relays alone, every backup can be found and opened. */
export const backupSecret = (nostrSk: string) => hex(derive(nostrSk, '', 'ppk backup secret v1'));
export const newBackupSecret = () => randomBytes(32).toString('hex');
export const newSalt = () => randomBytes(16).toString('hex');

export const pieceKey = (secret: string, salt: string, index: number, generation: number) => hex(derive(secret, salt, `ppk backup piece ${index} generation ${generation}`));

/** Encrypt or decrypt a piece (counter mode: the same operation). */
export function maskPiece(key: string, piece: Uint8Array): Uint8Array {
  const c = createCipheriv('aes-256-ctr', Buffer.from(key, 'hex'), Buffer.alloc(16));
  return new Uint8Array(Buffer.concat([c.update(piece), c.final()]));
}

/** The name a private record goes by on the relays: tells them nothing of which video it is for. */
export const recordName = (secret: string, manifestSha256: string) => hex(derive(secret, manifestSha256, 'ppk backup record name'));

/** A record, readable with the secret only. */
export function sealRecord(secret: string, name: string, record: unknown): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', derive(secret, name, 'ppk backup record'), iv);
  return Buffer.concat([iv, c.update(gzipSync(JSON.stringify(record))), c.final(), c.getAuthTag()]).toString('base64');
}
export function openRecord(secret: string, name: string, sealed: string): unknown {
  const b = Buffer.from(sealed, 'base64');
  const d = createDecipheriv('aes-256-gcm', derive(secret, name, 'ppk backup record'), b.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(b.subarray(-16));
  return JSON.parse(gunzipSync(Buffer.concat([d.update(b.subarray(12, -16)), d.final()]), { maxOutputLength: 64 << 20 }).toString());
}

/**
 * The size to pad to so that a piece's size says little of which video it is
 * of (Padmé, Nikitin et al., PETS 2019): at most 12% more, less the larger.
 */
export function padme(length: number): number {
  if (length < 2) return length;
  const e = Math.floor(Math.log2(length));
  const step = 2 ** Math.max(0, e - (Math.floor(Math.log2(Math.max(1, e))) + 1));
  return Math.ceil(length / step) * step;
}
