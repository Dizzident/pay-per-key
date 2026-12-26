/**
 * lib/merkle.ts for a host, whose pieces are large and lie on disk, and who
 * has others to answer meanwhile: the tree is worked out as a piece comes in
 * and kept beside it (its size/128), and a proof reads the chunks asked for
 * and the few hashes that go with them. The chunk itself always comes from
 * the piece: whoever has only the tree can prove nothing.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { CHUNK, chunkCount, type ChunkProof } from './merkle.ts';

const LEAF = new Uint8Array([0]);
const NODE = new Uint8Array([1]);
/** So many hashes are made at a time (some milliseconds), then others have their turn. */
const AT_ONCE = 2048;
const turn = () => new Promise<void>((r) => setImmediate(r));

/** Of bytes as they come: their sha256, and the tree of their chunks. */
export class TreeOf {
  private readonly all = createHash('sha256');
  private leaf = createHash('sha256').update(LEAF);
  private inLeaf = 0;
  private readonly leaves: Buffer[] = [];
  size = 0;
  update(bytes: Uint8Array): void {
    this.all.update(bytes);
    this.size += bytes.length;
    for (let at = 0; at < bytes.length; ) {
      const part = bytes.subarray(at, at + CHUNK - this.inLeaf);
      this.leaf.update(part);
      at += part.length;
      if ((this.inLeaf += part.length) === CHUNK) this.endLeaf();
    }
  }
  private endLeaf() {
    this.leaves.push(this.leaf.digest());
    this.leaf = createHash('sha256').update(LEAF);
    this.inLeaf = 0;
  }
  /** `tree`: every level, the chunks' first, one hash after the other. */
  async end(): Promise<{ sha256: string; root: string; tree: Buffer }> {
    if (this.inLeaf || !this.leaves.length) this.endLeaf();
    const all = [...this.leaves];
    let made = 0;
    for (let [from, width] = [0, all.length]; width > 1; [from, width] = [from + width, Math.ceil(width / 2)])
      for (let i = 0; i < width; i += 2) {
        all.push(i + 1 < width ? createHash('sha256').update(NODE).update(all[from + i]!).update(all[from + i + 1]!).digest() : all[from + i]!);
        if (++made % AT_ONCE === 0) await turn();
      }
    return { sha256: this.all.digest('hex'), root: all.at(-1)!.toString('hex'), tree: Buffer.concat(all) };
  }
}

/** Of a file. */
export async function treeOfFile(path: string) {
  const t = new TreeOf();
  for await (const part of createReadStream(path)) {
    t.update(part as Buffer);
    await turn();
  }
  return t.end();
}

/** How many bytes the tree of a piece of `size` takes. */
export function treeBytes(size: number): number {
  let [n, width] = [0, chunkCount(size)];
  for (; width > 1; width = Math.ceil(width / 2)) n += width;
  return (n + 1) * 32;
}

/** As `prove` of lib/merkle.ts, for a piece of `size` bytes at `path` whose tree is at `treePath`. Chunks it does not have are left out. */
export async function proveFromDisk(path: string, treePath: string, size: number, indices: number[]): Promise<ChunkProof[]> {
  const count = chunkCount(size);
  const piece = await open(path, 'r');
  try {
    const tree = await open(treePath, 'r');
    try {
      const out: ChunkProof[] = [];
      for (const index of indices) {
        if (!Number.isInteger(index) || index < 0 || index >= count) continue;
        const chunk = Buffer.alloc(Math.min(CHUNK, size - index * CHUNK));
        const { bytesRead } = await piece.read(chunk, 0, chunk.length, index * CHUNK);
        const proof: string[] = [];
        for (let [i, from, width] = [index, 0, count]; width > 1; [i, from, width] = [i >> 1, from + width, Math.ceil(width / 2)]) {
          const beside = i ^ 1;
          if (beside >= width) continue;
          const hash = Buffer.alloc(32);
          await tree.read(hash, 0, 32, (from + beside) * 32);
          proof.push(hash.toString('hex'));
        }
        out.push({ index, chunk: chunk.subarray(0, bytesRead).toString('base64'), path: proof });
      }
      return out;
    } finally {
      await tree.close();
    }
  } finally {
    await piece.close();
  }
}
