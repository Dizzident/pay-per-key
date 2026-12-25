/**
 * Dishonest storage hosts, for docs/BACKUPS_INVESTIGATION.md. Each is a real
 * storage host (startSeeder: real contracts, channels and payments on the test
 * mint) behind a small proxy that answers some requests its own way. The
 * backup agent under test is the project's own, unchanged: it sees only the
 * proxy's address, as it would see any host's.
 */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { rebuild } from '../../src/lib/erasure.ts';
import { CHUNK, chunkCount, chunkOf, prove, type ChunkProof } from '../../src/lib/merkle.ts';
import type { BackupDescriptor } from '../../src/tube/backup.ts';
import { startSeeder } from '../../src/tube/seeder.ts';
import { RelayPool, pubkeyOf, type StorageOffer } from '../../src/tube/nostr.ts';
import { newSecpKey } from '../../src/lib/locked.ts';
import { generateSecretKey } from 'nostr-tools/pure';

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
export const newSk = () => Buffer.from(generateSecretKey()).toString('hex');

/**
 * The last word of an attack test: what a creator would expect. While it does
 * not hold, `because` must, or the test fails for another reason than the one
 * it names. Once a fix makes it hold the test passes, whatever became of the
 * attack described in `because`.
 */
export async function expected(holds: boolean, what: string, because: () => unknown) {
  if (holds) return;
  await because();
  assert.fail(what);
}

export interface Reply {
  status: number;
  body: string | Uint8Array;
  headers?: Record<string, string>;
}
/** What a proxy does with a request: its own answer, `undefined` to pass it to the real host, or 'handled' when it wrote to `res` itself. */
export type Intercept = (r: { method: string; path: string; headers: IncomingMessage['headers']; body: Buffer; res: ServerResponse }) => Promise<Reply | 'handled' | undefined> | Reply | 'handled' | undefined;

const json = (v: unknown, status = 200): Reply => ({ status, body: JSON.stringify(v), headers: { 'Content-Type': 'application/json' } });
export { json as jsonReply };

/** A proxy in front of `target`. `after` may rewrite the real host's answer. */
export async function startFront(target: string, intercept: Intercept, after?: (path: string, method: string, r: Reply) => Reply) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks);
        const path = req.url ?? '/';
        const method = req.method ?? 'GET';
        let r = await intercept({ method, path, headers: req.headers, body, res });
        if (r === 'handled') return;
        if (!r) {
          const headers: Record<string, string> = {};
          for (const h of ['x-ppk-channel', 'x-ppk-bid', 'content-type', 'x-cashu']) if (typeof req.headers[h] === 'string') headers[h] = req.headers[h];
          const up = await fetch(target + path, { method, headers, ...(method !== 'GET' && { body: body as unknown as BodyInit }) });
          const out: Record<string, string> = {};
          up.headers.forEach((v, k) => {
            if (!['content-length', 'transfer-encoding', 'connection', 'content-encoding'].includes(k)) out[k] = v;
          });
          r = { status: up.status, body: new Uint8Array(await up.arrayBuffer()), headers: out };
          if (after) r = after(path, method, r);
        }
        res.writeHead(r.status, r.headers);
        res.end(r.body);
      })().catch((e: Error) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(e.message);
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

export type RealHost = Awaited<ReturnType<typeof startSeeder>> & { dir: string; sk: string; piecesDir: string };

/** An ordinary storage host, as the demo runs them. */
export async function realHost(o: { root: string; name: string; mint: string; relay: string; pricePerGBMonth: number; periodSec: number; graceSec?: number; capacityBytes?: number; ceilingPerGBMonth?: number; checkMs?: number; port?: number; sk?: string }): Promise<RealHost> {
  const dir = join(o.root, o.name);
  const sk = o.sk ?? newSk();
  const h = await startSeeder({
    name: o.name, dir, nostrSk: sk, channelSk: newSecpKey().sk, mintUrl: o.mint, price: 1, relays: new RelayPool([o.relay]), seedOnDemand: false, checkMs: o.checkMs ?? 3_600_000, ...(o.port && { port: o.port }),
    storage: { pricePerGBMonth: o.pricePerGBMonth, periodSec: o.periodSec, graceSec: o.graceSec ?? o.periodSec, ...(o.capacityBytes && { capacityBytes: o.capacityBytes }), ...(o.ceilingPerGBMonth && { ceilingPerGBMonth: o.ceilingPerGBMonth }) },
  });
  return Object.assign(h, { dir, sk, piecesDir: join(dir, 'storage', 'pieces') });
}

/** The offer a host announces, for the agent: any price it likes, at any address it likes. */
export const offerFor = (h: { sk: string }, url: string, mint: string, pricePerGBMonth: number, periodSec: number): StorageOffer => ({
  host: pubkeyOf(h.sk), name: undefined, url, pricePerGBMonth, unit: 'sat', mint, periodSec, maxBytes: 512 * 1024 * 1024,
});

const PIECE = /^\/storage\/([0-9a-f]{64})(\/[a-z]+)?$/;

// ---- answering without the piece

/** Leaf hashes of a piece: what a host must keep to give Merkle paths without the piece (32 bytes per 4 KiB). */
export function leafHashes(data: Uint8Array): Uint8Array[] {
  return Array.from({ length: chunkCount(data.length) }, (_, i) => new Uint8Array(createHash('sha256').update(new Uint8Array([0])).update(chunkOf(data, i)).digest()));
}
const node = (l: Uint8Array, r: Uint8Array) => new Uint8Array(createHash('sha256').update(new Uint8Array([1])).update(l).update(r).digest());
export function pathFrom(leaves: Uint8Array[], index: number): string[] {
  const path: string[] = [];
  let level = leaves;
  for (let i = index; level.length > 1; i >>= 1) {
    const sib = i ^ 1;
    if (sib < level.length) path.push(Buffer.from(level[sib]!).toString('hex'));
    level = Array.from({ length: Math.ceil(level.length / 2) }, (_, j) => (2 * j + 1 < level.length ? node(level[2 * j]!, level[2 * j + 1]!) : level[2 * j]!));
  }
  return path;
}

/**
 * One operator behind several hosts' keys and addresses. It accepts every
 * piece, keeps the data of only `keep` of them in one place, and answers
 * challenges and downloads for all of them by rebuilding the others on the
 * spot (any k pieces give every piece: the code is public, and so is which
 * piece is which, in the creator's record).
 */
export class SybilOperator {
  /** What it really stores: its one "disk". */
  readonly disk = new Map<string, Uint8Array>();
  private order: string[] = [];
  private fronts: { url: string; close: () => Promise<void> }[] = [];
  answered = 0;
  rebuilt = 0;
  down = false;

  constructor(
    readonly hosts: RealHost[],
    private readonly o: { keep: number; record: () => BackupDescriptor },
  ) {}

  async start(): Promise<string[]> {
    for (const h of this.hosts) {
      this.fronts.push(
        await startFront(h.url, async (r) => {
          if (this.down) {
            r.res.destroy();
            return 'handled';
          }
          const m = PIECE.exec(r.path);
          if (!m) return undefined;
          const sha = m[1]!;
          if (r.method === 'PUT') {
            // The real host makes the contract; we keep the bytes only while we need more of them.
            const up = await fetch(h.url + r.path, { method: 'PUT', body: r.body as unknown as BodyInit });
            if (up.ok) {
              if (!this.order.includes(sha)) this.order.push(sha);
              if (this.order.indexOf(sha) < this.o.keep) this.disk.set(sha, new Uint8Array(r.body));
              await rm(join(h.piecesDir, sha), { force: true }); // the host's own copy goes
            }
            return { status: up.status, body: new Uint8Array(await up.arrayBuffer()), headers: { 'Content-Type': 'application/json' } };
          }
          if (m[2] === '/challenge') {
            const { indices } = JSON.parse(r.body.toString()) as { indices: number[] };
            this.answered++;
            return json({ proofs: prove(this.piece(sha), indices) });
          }
          if (!m[2] && r.method === 'GET') return { status: 200, body: this.piece(sha), headers: { 'Content-Type': 'application/octet-stream' } };
          return undefined; // payments go to the real host
        }),
      );
    }
    return this.fronts.map((f) => f.url);
  }

  private piece(sha: string): Uint8Array {
    const had = this.disk.get(sha);
    if (had) return had;
    this.rebuilt++;
    const d = this.o.record();
    const shards = d.pieces.map((p) => this.disk.get(p.sha256));
    return rebuild(shards, d.k, d.n, d.pieces.find((p) => p.sha256 === sha)!.index);
  }

  get bytesStored() {
    return [...this.disk.values()].reduce((t, b) => t + b.length, 0);
  }
  async bytesOnHosts() {
    let t = 0;
    for (const h of this.hosts) for (const p of h.storage!.pieces()) t += await readFile(join(h.piecesDir, p.sha256)).then((b) => b.length, () => 0);
    return t;
  }
  async close() {
    for (const f of this.fronts) await f.close();
  }
}

/** Where a host that stores nothing gets the chunks it is asked for. */
export type ChunkSource = (piece: number, chunk: number) => Promise<Uint8Array>;

/**
 * A host that throws the piece away and keeps only its leaf hashes (0.8% of
 * it). It answers a challenge by fetching the chunks it is asked for from
 * `source`, there and then: nothing limits how long an answer may take.
 */
export async function startForgetfulHost(h: RealHost, o: { record: () => BackupDescriptor; source: ChunkSource }) {
  const leaves = new Map<string, Uint8Array[]>();
  const stats = { fetchedChunks: 0, challenges: 0, get keptBytes() { return [...leaves.values()].reduce((t, l) => t + l.length * 32, 0); } };
  const index = (sha: string) => o.record().pieces.find((p) => p.sha256 === sha)!.index;
  const front = await startFront(h.url, async (r) => {
    const m = PIECE.exec(r.path);
    if (!m) return undefined;
    const sha = m[1]!;
    if (r.method === 'PUT') {
      const up = await fetch(h.url + r.path, { method: 'PUT', body: r.body as unknown as BodyInit });
      if (up.ok) {
        leaves.set(sha, leafHashes(new Uint8Array(r.body)));
        await rm(join(h.piecesDir, sha), { force: true });
      }
      return { status: up.status, body: new Uint8Array(await up.arrayBuffer()), headers: { 'Content-Type': 'application/json' } };
    }
    if (m[2] === '/challenge') {
      stats.challenges++;
      const { indices } = JSON.parse(r.body.toString()) as { indices: number[] };
      try {
        const proofs: ChunkProof[] = await Promise.all(indices.map(async (i) => ({ index: i, chunk: Buffer.from(await o.source(index(sha), i)).toString('base64'), path: pathFrom(leaves.get(sha)!, i) })));
        stats.fetchedChunks += indices.length;
        return json({ proofs });
      } catch {
        return { status: 404, body: 'not storing this piece' };
      }
    }
    return undefined;
  });
  return { url: front.url, stats, close: front.close };
}

/** Chunk `chunk` of piece `piece`, from chunks of the same position of any k other pieces. */
export function combineChunks(d: BackupDescriptor, piece: number, got: Map<number, Uint8Array>): Uint8Array {
  return rebuild(Array.from({ length: d.n }, (_, i) => got.get(i)), d.k, d.n, piece);
}

/** Read chunks from the public mirror with HTTP Range requests: data pieces are slices of the published ciphertext. */
export function mirrorSource(record: () => BackupDescriptor, mirror: string, count: { bytes: number; requests: number }): ChunkSource {
  /** Bytes [at, at+len) of the bundle (all blobs one after the other; zeros past its end). */
  const range = async (at: number, len: number) => {
    const d = record();
    const out = new Uint8Array(len);
    let start = 0;
    for (const b of d.blobs) {
      const from = Math.max(at, start);
      const to = Math.min(at + len, start + b.size);
      if (from < to) {
        const res = await fetch(`${mirror}/${b.sha256}`, { headers: { Range: `bytes=${from - start}-${to - start - 1}` } });
        if (res.status !== 206) throw new Error(`mirror answered ${res.status}`);
        const got = new Uint8Array(await res.arrayBuffer());
        count.bytes += got.length;
        count.requests++;
        out.set(got, from - at);
      }
      start += b.size;
    }
    return out;
  };
  return async (piece, chunk) => {
    const d = record();
    const len = Math.min(CHUNK, d.shardSize - chunk * CHUNK);
    if (piece < d.k) return range(piece * d.shardSize + chunk * CHUNK, len);
    const got = new Map<number, Uint8Array>();
    for (let j = 0; j < d.k; j++) got.set(j, await range(j * d.shardSize + chunk * CHUNK, len));
    return combineChunks(d, piece, got);
  };
}

/** Read chunks from the other hosts of the same video, through their free, open challenge endpoint. */
export function otherHostsSource(record: () => BackupDescriptor, own: () => string[], count: { chunks: number }): ChunkSource {
  return async (piece, chunk) => {
    const d = record();
    const got = new Map<number, Uint8Array>();
    for (const p of d.pieces) {
      if (got.size >= d.k) break;
      if (p.index === piece || own().includes(p.hosts[0]!)) continue;
      const res = await fetch(`${p.hosts[0]}/storage/${p.sha256}/challenge`, { method: 'POST', body: JSON.stringify({ indices: [chunk] }) }).catch(() => undefined);
      if (!res?.ok) continue;
      const { proofs } = (await res.json()) as { proofs: ChunkProof[] };
      got.set(p.index, new Uint8Array(Buffer.from(proofs[0]!.chunk, 'base64')));
      count.chunks++;
    }
    if (got.size < d.k) throw new Error('not enough other hosts to ask');
    return combineChunks(d, piece, got);
  };
}
