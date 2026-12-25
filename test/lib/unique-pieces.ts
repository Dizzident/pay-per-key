/**
 * PROTOTYPE for docs/BACKUPS_INVESTIGATION.md, not part of the app: pieces
 * that nobody can make from anything but the piece itself.
 *
 * After erasure coding, each piece is encrypted once more under a key of its
 * own that no host is given. What a host stores then cannot be computed from
 * the other pieces, from the video's public ciphertext, or from another
 * host's copy. Sia does the same with every shard (renterd, object/slab.go);
 * the idea is in the literature as MR-PDP (Curtmola et al., ICDCS 2008).
 *
 * Standard parts only: HKDF-SHA-256 for the keys, AES-256-CTR for the bytes.
 * Each key encrypts one piece once, so the counter starts at zero. Integrity
 * comes from the Merkle root and the piece's hash, as before.
 */
import { createCipheriv, hkdfSync } from 'node:crypto';
import { decode, encode, rebuild } from '../../src/lib/erasure.ts';
import { CHUNK, merkleRoot } from '../../src/lib/merkle.ts';
import { BackupAgent, bundle, fetchPiece, unbundle, type AgentOptions, type BackupDescriptor } from '../../src/tube/backup.ts';
import type { StorageOffer } from '../../src/tube/nostr.ts';
import { sha256 } from './cheating-hosts.ts';

/** `generation` goes up each time a piece is made again (a repair), so the new host's bytes differ from the old one's. */
export interface PieceKey {
  index: number;
  generation: number;
  key: Uint8Array;
}

export function pieceKey(creatorSecret: Uint8Array, manifestSha256: string, index: number, generation: number): PieceKey {
  return { index, generation, key: new Uint8Array(hkdfSync('sha256', creatorSecret, Buffer.from(manifestSha256, 'hex'), `ppk backup piece ${index} generation ${generation}`, 32)) };
}

/** Encrypt or decrypt a piece (counter mode: the same operation). */
export function mask(k: PieceKey, piece: Uint8Array): Uint8Array {
  const c = createCipheriv('aes-256-ctr', k.key, Buffer.alloc(16));
  return new Uint8Array(Buffer.concat([c.update(piece), c.final()]));
}

export type UniqueDescriptor = BackupDescriptor & { generations: number[] };

/** As BackupAgent.create, with masked pieces; the agent that then checks and pays is the project's own, unchanged. */
export async function createUnique(o: AgentOptions & { blobs: Uint8Array[]; manifestSha256: string; title: string; k: number; n: number; offers: StorageOffer[]; creatorSecret: Uint8Array }) {
  const { data, refs } = bundle(o.blobs);
  const enc = encode(data, o.k, o.n);
  const pieces = enc.shards.map((s, i) => mask(pieceKey(o.creatorSecret, o.manifestSha256, i, 0), s));
  const descriptor: UniqueDescriptor = {
    v: 1, manifestSha256: o.manifestSha256, title: o.title, k: o.k, n: o.n, size: data.length, shardSize: enc.shardSize, chunkSize: CHUNK, blobs: refs, generations: pieces.map(() => 0),
    pieces: pieces.map((p, index) => ({ index, sha256: sha256(p), root: merkleRoot(p), size: p.length, hosts: [o.offers[index]!.url] })),
  };
  const placements = await Promise.all(pieces.map((p, i) => upload(o.offers[i]!, descriptor, i, p)));
  let saved = JSON.stringify({ descriptor, placements, banned: [], spent: 0, checks: 0, failedChecks: 0, repairs: 0 });
  const store = { load: async () => saved, save: async (d: string) => void (saved = d) };
  return { descriptor, agent: (await BackupAgent.load({ ...o, store }))! };
}

async function upload(offer: StorageOffer, d: BackupDescriptor, index: number, piece: Uint8Array) {
  const res = await fetch(`${offer.url}/storage/${d.pieces[index]!.sha256}`, { method: 'PUT', body: piece as unknown as BodyInit });
  if (!res.ok) throw new Error(`upload: ${res.status} ${await res.text()}`);
  const { price, periodSec } = (await res.json()) as { price: number; periodSec: number };
  return { index, host: offer.url, hostKey: offer.host, price, periodSec, lastCheck: Date.now(), unreachable: 0, state: 'ok', periodsPaid: 0 };
}

/** Rebuild from any k pieces, with their keys: derived from the creator's secret, or released (to anyone) by whoever holds them. */
export async function restoreUnique(d: UniqueDescriptor, keyOf: (index: number, generation: number) => PieceKey | undefined): Promise<Map<string, Uint8Array>> {
  const shards = await openPieces(d, keyOf);
  return unbundle(decode(shards, d.k, d.n, d.size), d.blobs);
}

async function openPieces(d: UniqueDescriptor, keyOf: (index: number, generation: number) => PieceKey | undefined) {
  const shards: (Uint8Array | undefined)[] = Array(d.n).fill(undefined);
  let got = 0;
  for (const p of d.pieces) {
    if (got >= d.k) break;
    const key = keyOf(p.index, d.generations[p.index]!);
    const b = key && (await fetchPiece(p.hosts[0]!, p.sha256));
    if (!b) continue;
    shards[p.index] = mask(key, b);
    got++;
  }
  if (got < d.k) throw new Error(`only ${got} of the ${d.k} pieces needed could be fetched and opened`);
  return shards;
}

/** Make piece `index` again from k others, under a new key, and give it to a new host. */
export async function repairUnique(d: UniqueDescriptor, creatorSecret: Uint8Array, index: number, to: StorageOffer) {
  const keyOf = (i: number, g: number) => (i === index ? undefined : pieceKey(creatorSecret, d.manifestSha256, i, g));
  const plain = rebuild(await openPieces(d, keyOf), d.k, d.n, index);
  const generation = ++d.generations[index]!;
  const piece = mask(pieceKey(creatorSecret, d.manifestSha256, index, generation), plain);
  d.pieces[index] = { index, sha256: sha256(piece), root: merkleRoot(piece), size: piece.length, hosts: [to.url] };
  await upload(to, d, index, piece);
}
