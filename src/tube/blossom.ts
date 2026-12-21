import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { verifyEvent } from 'nostr-tools/pure';
import { KIND, now, tagValue, tagValues, type BlobDescriptor, type NostrEvent } from './nostr.ts';

export interface BlossomOptions {
  name: string;
  /** Where blobs are stored (one file per sha256, plus a .json sidecar). */
  dir: string;
  port?: number;
  host?: string;
  maxBytes?: number;
  /**
   * Blobs uploaded by these pubkeys are kept but no longer served (HTTP 451):
   * a stand-in for a host that takes a creator's content down.
   */
  takenDown?: string[];
  /** Serve at most this many blob GETs per second; beyond it answer 503 busy (a host with limited capacity). */
  perSecond?: number;
  /**
   * Extra capacity reserved for replication: GETs carrying `X-PPK-Replicate`
   * (seeders copying a video) are counted here instead, so the first copies
   * get out even while viewers keep the main capacity busy. Anyone can send
   * the header; abusing it only competes with seeders, inside this quota.
   */
  replicationPerSecond?: number;
  log?: (msg: string) => void;
}

interface Meta {
  type: string;
  size: number;
  uploaded: number;
  uploaders: string[];
}

const EXT: Record<string, string> = { 'image/jpeg': '.jpg', 'application/json': '.json', 'video/mp2t': '.ts' };

/**
 * A minimal Blossom media server (BUD-01 get/head, BUD-02 upload with signed
 * authorization). Blobs are addressed by their sha256, so any Blossom server
 * can mirror any other and clients can verify what they receive. The demo
 * could use any Blossom implementation instead.
 */
export async function startBlossom(opts: BlossomOptions): Promise<{ server: Server; url: string; stats: { served: number; busy: number; replicated: number }; close: () => Promise<void> }> {
  const log = opts.log ?? (() => {});
  const stats = { served: 0, busy: 0, replicated: 0 };
  const lane = (limit?: number) => {
    let windowStart = 0;
    let inWindow = 0;
    return () => {
      if (limit === undefined) return false;
      const t = Math.floor(Date.now() / 1000);
      if (t !== windowStart) {
        windowStart = t;
        inWindow = 0;
      }
      return ++inWindow > limit;
    };
  };
  const overCapacity = lane(opts.perSecond);
  const overReplication = lane(opts.replicationPerSecond ?? opts.perSecond);
  const takenDown = new Set(opts.takenDown ?? []);
  await mkdir(opts.dir, { recursive: true });
  let base = '';

  const readBody = (req: IncomingMessage, max: number) =>
    new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > max) {
          reject(new Error('too large'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });

  function checkAuth(header: string | undefined, sha: string): string | NostrEvent {
    if (!header?.startsWith('Nostr ')) return 'missing Nostr authorization';
    let ev: NostrEvent;
    try {
      ev = JSON.parse(Buffer.from(header.slice(6), 'base64').toString('utf8')) as NostrEvent;
    } catch {
      return 'malformed authorization';
    }
    if (ev.kind !== KIND.blossomAuth || !verifyEvent(ev)) return 'invalid authorization event';
    if (ev.created_at > now() + 60) return 'authorization from the future';
    if (Number(tagValue(ev, 'expiration') ?? 0) <= now()) return 'authorization expired';
    if (tagValue(ev, 't') !== 'upload') return 'authorization is not for upload';
    const xs = tagValues(ev, 'x');
    if (xs.length && !xs.includes(sha)) return 'authorization is for a different blob';
    return ev;
  }

  const server = createServer(async (req, res) => {
    const headers: Record<string, string> = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-SHA-256, *',
      'Access-Control-Allow-Methods': 'GET, HEAD, PUT, OPTIONS',
      'Access-Control-Expose-Headers': 'X-Reason',
    };
    const fail = (status: number, reason: string) => {
      res.writeHead(status, { ...headers, 'X-Reason': reason, 'Content-Type': 'text/plain' });
      res.end(reason);
    };
    try {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (req.method === 'OPTIONS') return res.writeHead(204, { ...headers, Allow: 'GET, HEAD, PUT, OPTIONS' }).end();

      if (req.method === 'PUT' && path === '/upload') {
        const body = await readBody(req, opts.maxBytes ?? 200 * 1024 * 1024);
        const sha = createHash('sha256').update(body).digest('hex');
        const auth = checkAuth(req.headers.authorization, sha);
        if (typeof auth === 'string') return fail(401, auth);
        const metaFile = join(opts.dir, `${sha}.json`);
        const prev = await readFile(metaFile, 'utf8').then((t) => JSON.parse(t) as Meta, () => undefined);
        const type = String(req.headers['content-type'] ?? 'application/octet-stream').split(';')[0]!;
        const meta: Meta = prev
          ? { ...prev, uploaders: [...new Set([...prev.uploaders, auth.pubkey])] }
          : { type, size: body.length, uploaded: now(), uploaders: [auth.pubkey] };
        if (!prev) await writeFile(join(opts.dir, sha), body);
        await writeFile(metaFile, JSON.stringify(meta));
        const desc: BlobDescriptor = { url: `${base}/${sha}${EXT[meta.type] ?? ''}`, sha256: sha, size: meta.size, type: meta.type, uploaded: meta.uploaded };
        res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(desc));
      }

      const m = /^\/([0-9a-f]{64})(\.[a-z0-9]+)?$/.exec(path);
      if ((req.method === 'GET' || req.method === 'HEAD') && m) {
        const sha = m[1]!;
        const meta = await readFile(join(opts.dir, `${sha}.json`), 'utf8').then((t) => JSON.parse(t) as Meta, () => undefined);
        if (!meta) return fail(404, 'blob not found');
        if (meta.uploaders.every((u) => takenDown.has(u))) {
          log(`${opts.name}: refused ${sha.slice(0, 8)} (uploader taken down)`);
          return fail(451, 'removed by this host');
        }
        const replicating = req.headers['x-ppk-replicate'] !== undefined;
        if (req.method === 'GET' && (replicating ? overReplication() : overCapacity())) {
          stats.busy++;
          return fail(503, 'busy: over capacity');
        }
        if (req.method === 'GET' && replicating) stats.replicated++;
        res.writeHead(200, { ...headers, 'Content-Type': meta.type, 'Content-Length': String(meta.size), 'Cache-Control': 'public, max-age=31536000, immutable' });
        if (req.method === 'HEAD') return res.end();
        stats.served++;
        return res.end(await readFile(join(opts.dir, sha)));
      }
      if (path === '/') {
        res.writeHead(200, { ...headers, 'Content-Type': 'text/plain' });
        return res.end(`${opts.name}: Blossom server (BUD-01, BUD-02)\n`);
      }
      return fail(404, 'not found');
    } catch (e) {
      return fail(500, (e as Error).message);
    }
  });

  await new Promise<void>((r) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', r));
  base = `http://${opts.host ?? '127.0.0.1'}:${(server.address() as { port: number }).port}`;
  return { server, url: base, stats, close: () => new Promise<void>((r) => server.close(() => r())) };
}
