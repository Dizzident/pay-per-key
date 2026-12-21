/**
 * Proof that a host still holds a file, without the checker keeping a copy:
 * the file is cut into chunks, the checker keeps only the Merkle root, and a
 * challenge asks for a few random chunks with their paths to the root. A host
 * that kept only a fraction f of the chunks passes c random samples with
 * probability f^c.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

export const CHUNK = 4096;

const leaf = (chunk: Uint8Array) => sha256(new Uint8Array([0, ...chunk]));
function node(l: Uint8Array, r: Uint8Array) {
  const b = new Uint8Array(65);
  b[0] = 1;
  b.set(l, 1);
  b.set(r, 33);
  return sha256(b);
}

export const chunkCount = (size: number, chunkSize = CHUNK) => Math.max(1, Math.ceil(size / chunkSize));
export const chunkOf = (data: Uint8Array, i: number, chunkSize = CHUNK) => data.subarray(i * chunkSize, Math.min(data.length, (i + 1) * chunkSize));

/** Every level of the tree, leaves first. An odd node is carried up unchanged. */
function levels(data: Uint8Array, chunkSize: number): Uint8Array[][] {
  const out: Uint8Array[][] = [Array.from({ length: chunkCount(data.length, chunkSize) }, (_, i) => leaf(chunkOf(data, i, chunkSize)))];
  while (out.at(-1)!.length > 1) {
    const prev = out.at(-1)!;
    const next: Uint8Array[] = [];
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? node(prev[i]!, prev[i + 1]!) : prev[i]!);
    out.push(next);
  }
  return out;
}

export function merkleRoot(data: Uint8Array, chunkSize = CHUNK): string {
  return bytesToHex(levels(data, chunkSize).at(-1)![0]!);
}

export interface ChunkProof {
  index: number;
  /** base64 chunk bytes */
  chunk: string;
  /** sibling hashes, leaf level first (hex); levels where the node had no sibling are skipped */
  path: string[];
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));

/** Host: answer a challenge for these chunk indices. */
export function prove(data: Uint8Array, indices: number[], chunkSize = CHUNK): ChunkProof[] {
  const lv = levels(data, chunkSize);
  return indices.map((index) => {
    const path: string[] = [];
    let i = index;
    for (let l = 0; l < lv.length - 1; l++) {
      const sib = i ^ 1;
      if (sib < lv[l]!.length) path.push(bytesToHex(lv[l]![sib]!));
      i >>= 1;
    }
    return { index, chunk: b64(chunkOf(data, index, chunkSize)), path };
  });
}

/** Checker: does this proof show chunk `p.index` of a file with this root, size and chunk size? */
export function verifyProof(root: string, size: number, p: ChunkProof, chunkSize = CHUNK): boolean {
  try {
    const count = chunkCount(size, chunkSize);
    if (!Number.isInteger(p.index) || p.index < 0 || p.index >= count) return false;
    const chunk = unb64(p.chunk);
    if (chunk.length !== Math.min(chunkSize, size - p.index * chunkSize)) return false;
    let h = leaf(chunk);
    let i = p.index;
    let width = count;
    let used = 0;
    while (width > 1) {
      const sib = i ^ 1;
      if (sib < width) {
        const s = p.path[used++];
        if (!s) return false;
        h = i & 1 ? node(hexToBytes(s), h) : node(h, hexToBytes(s));
      }
      i >>= 1;
      width = Math.ceil(width / 2);
    }
    return used === p.path.length && bytesToHex(h) === root;
  } catch {
    return false;
  }
}

/** `c` distinct random chunk indices (or all of them, if there are fewer). */
export function randomIndices(size: number, c: number, chunkSize = CHUNK): number[] {
  const count = chunkCount(size, chunkSize);
  if (c >= count) return Array.from({ length: count }, (_, i) => i);
  const picked = new Set<number>();
  const r = new Uint32Array(1);
  while (picked.size < c) {
    crypto.getRandomValues(r);
    picked.add(r[0]! % count);
  }
  return [...picked];
}
