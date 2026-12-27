import { createServer, type IncomingMessage, type Server } from 'node:http';
import { FromDisk, endWith } from '../lib/from-disk.ts';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { verifyEvent } from 'nostr-tools/pure';
import { attachOhttpGateway } from '../lib/ohttp-gateway.ts';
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
  /** Serve an Oblivious HTTP gateway (RFC 9458) so viewers fetch through a relay without showing their address. Default true. */
  ohttp?: boolean;
  log?: (msg: string) => void;
}

interface Meta {
  type: string;
  size: number;
  uploaded: number;
  uploaders: string[];
}

const EXT: Record<string, string> = { 'image/jpeg': '.jpg', 'application/json': '.json', 'video/mp2t': '.ts', 'application/x-mpegurl': '.m3u8', 'application/vnd.apple.mpegurl': '.m3u8' };
/** BUD-02: a descriptor's url always has an extension; `.bin` when the type is unknown. */
const extFor = (type: string) => EXT[type.toLowerCase()] ?? '.bin';
/** Methods per endpoint (BUD-01 feature discovery). */
const METHODS = { blob: 'GET, HEAD, OPTIONS', upload: 'PUT, OPTIONS' } as const;

/**
 * A minimal Blossom media server: BUD-01 (GET/HEAD by sha256 with optional
 * extension, Range requests, OPTIONS feature discovery, 405 with Allow) and
 * BUD-02 upload (201 when new, 200 when known, X-SHA-256 checked) with BUD-11
 * authorization (kind 24242, expiration, `t upload`, `x` and `server`
 * scoping). Blobs are addressed by their sha256, so any Blossom server can
 * mirror any other and clients can verify what they receive. The demo could
 * use any Blossom implementation instead. GETs need no authorization: a
 * viewer is never asked to identify itself to fetch ciphertext.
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
  // Uploads on their way in: on the disk, not in memory. (What a stop left there goes.)
  const incoming = join(opts.dir, 'incoming');
  await rm(incoming, { recursive: true, force: true });
  await mkdir(incoming, { recursive: true });
  let base = '';

  /** The body, into a file of its own; undefined if it is larger than `max` (what is too much is read and dropped, so that the refusal can be sent). */
  async function takeIn(req: IncomingMessage, max: number): Promise<{ file: string; size: number; sha: string } | undefined> {
    const file = join(incoming, randomBytes(12).toString('hex'));
    const hash = createHash('sha256'); // (as it comes: all at once, a large one holds up everyone else)
    const to = await open(file, 'w');
    let size = 0;
    try {
      for await (const part of req as AsyncIterable<Buffer>) {
        if ((size += part.length) > 2 * max) break;
        if (size > max) continue;
        hash.update(part);
        await to.writeFile(part);
      }
      await to.close();
      if (size <= max) return { file, size, sha: hash.digest('hex') };
    } catch (e) {
      await to.close().catch(() => undefined);
      await rm(file, { force: true });
      throw e;
    }
    await rm(file, { force: true });
    return undefined;
  }

  /** May this upload come in? Asked before its body is taken; `sha`: the hash its sender names, if it does. */
  function checkAuth(header: string | undefined, sha: string | undefined): string | NostrEvent {
    if (!header?.startsWith('Nostr ')) return 'missing Nostr authorization';
    let ev: NostrEvent;
    try {
      // BUD-11 says base64url without padding; plain base64 is accepted too (Node decodes both).
      ev = JSON.parse(Buffer.from(header.slice(6).trim(), 'base64').toString('utf8')) as NostrEvent;
    } catch {
      return 'malformed authorization';
    }
    if (ev.kind !== KIND.blossomAuth || !verifyEvent(ev)) return 'invalid authorization event';
    if (ev.created_at > now() + 60) return 'authorization from the future';
    if (Number(tagValue(ev, 'expiration') ?? 0) <= now()) return 'authorization expired';
    if (tagValue(ev, 't') !== 'upload') return 'authorization is not for upload';
    const xs = tagValues(ev, 'x');
    if (sha !== undefined && xs.length && !xs.includes(sha)) return 'authorization is for a different blob';
    const servers = tagValues(ev, 'server');
    if (servers.length && !servers.includes(new URL(base).hostname.toLowerCase())) return 'authorization is for other servers';
    return ev;
  }

  const server = createServer(async (req, res) => {
    const headers: Record<string, string> = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, *',
      'Access-Control-Allow-Methods': 'GET, HEAD, PUT, OPTIONS',
      'Access-Control-Expose-Headers': 'X-Reason, Allow, Content-Length, Content-Range, Accept-Ranges',
    };
    const onDisk = (sha: string) => stat(join(opts.dir, sha)).then(() => true, () => false);
    const fail = (status: number, reason: string) => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(status, { ...headers, 'X-Reason': reason, 'Content-Type': 'text/plain' });
      res.end(reason);
    };
    try {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const m = /^\/([0-9a-f]{64})(\.[a-z0-9]+)?$/.exec(path);
      const endpoint = path === '/upload' ? METHODS.upload : m ? METHODS.blob : undefined;
      if (endpoint) {
        const allow = { Allow: endpoint, 'Access-Control-Allow-Methods': endpoint, 'Access-Control-Max-Age': '86400' };
        if (req.method === 'OPTIONS') return res.writeHead(204, { ...headers, ...allow }).end();
        if (!endpoint.split(', ').includes(req.method ?? '')) {
          res.writeHead(405, { ...headers, ...allow, 'X-Reason': 'method not supported here' });
          return res.end();
        }
      } else if (req.method === 'OPTIONS') return res.writeHead(204, headers).end();

      if (req.method === 'PUT' && path === '/upload') {
        const claimed = req.headers['x-sha-256'];
        // (For which blob is asked once it is here: a hash in the header that is not the body's is a 409, whatever was signed.)
        const early = checkAuth(req.headers.authorization, undefined);
        if (typeof early === 'string') {
          // (Its body is dropped as it comes, for a while, so that the refusal reaches a client still sending.)
          setTimeout(() => req.destroy(), 30_000).unref();
          return req.resume(), fail(401, early);
        }
        const came = await takeIn(req, opts.maxBytes ?? 200 * 1024 * 1024);
        if (!came) return fail(413, 'too large');
        const { file, sha } = came;
        let meta: Meta;
        let prev: Meta | undefined;
        try {
          if (typeof claimed === 'string' && claimed.toLowerCase() !== sha) return fail(409, 'X-SHA-256 does not match the body');
          const auth = checkAuth(req.headers.authorization, sha);
          if (typeof auth === 'string') return fail(401, auth);
          const metaFile = join(opts.dir, `${sha}.json`);
          prev = await readFile(metaFile, 'utf8').then((t) => JSON.parse(t) as Meta, () => undefined);
          const type = String(req.headers['content-type'] ?? 'application/octet-stream').split(';')[0]!;
          meta = prev ? { ...prev, uploaders: [...new Set([...prev.uploaders, auth.pubkey])] } : { type, size: came.size, uploaded: now(), uploaders: [auth.pubkey] };
          if (!prev || !(await onDisk(sha))) await rename(file, join(opts.dir, sha));
          await writeFile(metaFile, JSON.stringify(meta));
        } finally {
          await rm(file, { force: true });
        }
        const desc: BlobDescriptor = { url: `${base}/${sha}${extFor(meta.type)}`, sha256: sha, size: meta.size, type: meta.type, uploaded: meta.uploaded };
        res.writeHead(prev ? 200 : 201, { ...headers, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(desc));
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && m) {
        const sha = m[1]!;
        const meta = await readFile(join(opts.dir, `${sha}.json`), 'utf8').then((t) => JSON.parse(t) as Meta, () => undefined);
        // (Its description may be here and the file gone, after a disk fault: then it is not here.)
        if (!meta || !(await onDisk(sha))) return fail(404, 'blob not found');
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
        const common = { ...headers, 'Content-Type': meta.type || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=31536000, immutable' };
        // RFC 9110 byte ranges (one range): what video players ask for.
        const range = typeof req.headers.range === 'string' ? /^bytes=(\d*)-(\d*)$/.exec(req.headers.range.trim()) : null;
        if (req.method === 'GET' && req.headers.range !== undefined) {
          const start = range?.[1] ? Number(range[1]) : range?.[2] ? Math.max(0, meta.size - Number(range[2])) : NaN;
          const end = range?.[1] && range[2] ? Math.min(Number(range[2]), meta.size - 1) : meta.size - 1;
          if (!range || !(start >= 0 && start <= end && start < meta.size)) {
            res.writeHead(416, { ...common, 'Content-Range': `bytes */${meta.size}`, 'X-Reason': 'range not satisfiable' });
            return res.end();
          }
          stats.served++;
          const part = await FromDisk.open(join(opts.dir, sha), start, end + 1);
          if (!part) return fail(404, 'blob not found');
          return await endWith(res, 206, { ...common, 'Content-Range': `bytes ${start}-${end}/${meta.size}` }, part);
        }
        if (req.method === 'HEAD') return res.writeHead(200, { ...common, 'Content-Length': String(meta.size) }).end();
        const whole = await FromDisk.open(join(opts.dir, sha)); // (before the headers go: a failure is still a 500)
        if (!whole) return fail(404, 'blob not found');
        stats.served++;
        return await endWith(res, 200, common, whole);
      }
      if (path === '/') {
        res.writeHead(200, { ...headers, 'Content-Type': 'text/plain' });
        return res.end(`${opts.name}: Blossom server (BUD-01, BUD-02, BUD-11)\n`);
      }
      return fail(404, 'not found');
    } catch (e) {
      return fail(500, (e as Error).message);
    }
  });

  await new Promise<void>((r) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', r));
  base = `http://${opts.host ?? '127.0.0.1'}:${(server.address() as { port: number }).port}`;
  // Its key sits beside the blobs (the name never matches a blob path, so it is not served).
  if (opts.ohttp !== false) await attachOhttpGateway(server, { keyFile: join(opts.dir, 'ohttp-gateway.key') });
  return { server, url: base, stats, close: () => new Promise<void>((r) => server.close(() => r())) };
}
