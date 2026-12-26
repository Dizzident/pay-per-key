/**
 * An Oblivious HTTP relay (RFC 9458 §6.2): it sees the viewer's address and
 * passes opaque, encrypted requests to gateways and their encrypted answers
 * back. It cannot read either, and it adds nothing that identifies the
 * client: the gateway gets only the encapsulated bytes and a content type.
 *
 *   POST /relay?gateway=<gateway URL>   message/ohttp-req → message/ohttp-res
 *   GET  /keys?gateway=<gateway URL>    the gateway's application/ohttp-keys,
 *                                       cached and the same for every client:
 *                                       what clients check their pinned keys
 *                                       against (key consistency), never a key
 *                                       they use on trust
 *   GET  /stats                         that it is up; with `openStats`, totals: requests, bytes, CPU
 *
 * It must be run by someone other than the gateways' operators: a relay that
 * is also the gateway sees the address and the request together.
 *
 * It keeps no logs. It does learn which gateway each address uses (with one
 * gateway per key server, which creator's key server), how many requests,
 * their padded sizes and their timing.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { GATEWAY_PATH, directFetch } from './ohttp.ts';

export interface RelayStats {
  requests: number;
  keyRequests: number;
  refused: number;
  /** Encapsulated bytes from clients, and back to them. */
  bytesIn: number;
  bytesOut: number;
  /** CPU this process has used since start, ms. */
  cpuUserMs: number;
  cpuSystemMs: number;
}

export interface RelayOptions {
  port?: number;
  host?: string;
  /** Gateways it will forward to (default: any http(s) URL whose path is GATEWAY_PATH). */
  allowGateway?: (url: URL) => boolean;
  /** Show everyone the exact counts in /stats (a benchmark, a test): read often, they say when somebody uses this relay. */
  openStats?: boolean;
  /** How long a gateway's key configuration is cached (default 10 minutes). */
  keysTtlMs?: number;
  /** The local address to connect to gateways from (a relay run beside a search node: the node's own, so gateways can tell which relay brought a request). */
  localAddress?: string;
  /** BENCHMARK ONLY: wait this long before forwarding each request (the relay-to-gateway network hop). */
  hopDelayMs?: number;
  /** TEST ONLY: everything the relay handled for one request: the gateway, and the bytes either way. */
  inspect?: (e: { gateway: string; request: Uint8Array; response: Uint8Array; clientHeaders: IncomingMessage['headers']; remoteAddress?: string; arrived: number }) => void;
}

const MAX_REQUEST = 1024 * 1024;
const agents = { http: new HttpAgent({ keepAlive: true }), https: new HttpsAgent({ keepAlive: true }) };

/** POST the encapsulated bytes to the gateway, with nothing else (node:http, streamed back: less CPU than fetch). */
function forward(gateway: string, body: Uint8Array, via = agents): Promise<IncomingMessage> {
  const u = new URL(gateway);
  const tls = u.protocol === 'https:';
  return new Promise((resolve, reject) => {
    const r = (tls ? httpsRequest : httpRequest)(u, { method: 'POST', agent: tls ? via.https : via.http, headers: { 'Content-Type': 'message/ohttp-req', 'Content-Length': String(body.length) }, timeout: 30_000 }, resolve);
    r.on('timeout', () => r.destroy(new Error('gateway timed out')));
    r.on('error', reject);
    r.end(body);
  });
}
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  // One preflight per gateway URL for two hours (browsers cap it there), not one per request.
  'Access-Control-Max-Age': '7200',
};

/** A body of at most `max` bytes, else undefined. */
async function atMost(res: Response, max: number): Promise<Uint8Array | undefined> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const b of res.body as unknown as AsyncIterable<Uint8Array>) {
    if ((size += b.length) > max) return undefined; // (leaving the loop ends the transfer)
    parts.push(b);
  }
  return new Uint8Array(Buffer.concat(parts));
}

export async function startOhttpRelay(o: RelayOptions = {}): Promise<{ server: Server; url: string; stats: () => RelayStats; close: () => Promise<void> }> {
  const counts = { requests: 0, keyRequests: 0, refused: 0, bytesIn: 0, bytesOut: 0 };
  const own = o.localAddress ? { http: new HttpAgent({ keepAlive: true, localAddress: o.localAddress }), https: new HttpsAgent({ keepAlive: true, localAddress: o.localAddress }) } : agents;
  const cpu0 = process.cpuUsage();
  const keys = new Map<string, { at: number; status: number; body: Uint8Array }>();
  const allowed = (raw: string | null): string | undefined => {
    if (!raw) return undefined;
    try {
      const u = new URL(raw);
      if (!/^https?:$/.test(u.protocol) || u.pathname !== GATEWAY_PATH || u.search || u.username || u.password) return undefined;
      return (o.allowGateway ?? (() => true))(u) ? u.href : undefined;
    } catch {
      return undefined;
    }
  };
  const stats = (): RelayStats => {
    const c = process.cpuUsage(cpu0);
    return { ...counts, cpuUserMs: c.user / 1000, cpuSystemMs: c.system / 1000 };
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const arrived = performance.now();
    const fail = (status: number, why: string) => {
      counts.refused++;
      res.writeHead(status, { ...CORS, 'Content-Type': 'text/plain' }).end(why);
    };
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'OPTIONS') return void res.writeHead(204, CORS).end();
      if (url.pathname === '/stats') return void res.writeHead(200, { ...CORS, 'Content-Type': 'application/json' }).end(JSON.stringify(o.openStats ? stats() : { ok: true }));
      const gateway = allowed(url.searchParams.get('gateway'));
      if (url.pathname === '/keys' && req.method === 'GET') {
        if (!gateway) return fail(400, 'not a gateway this relay serves');
        counts.keyRequests++;
        let k = keys.get(gateway);
        if (!k || Date.now() - k.at > (o.keysTtlMs ?? 600_000)) {
          // Asked without anything from the client: the gateway sees only the relay.
          const r = await directFetch(gateway, { redirect: 'error', signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
          const body = r?.ok && r.headers.get('content-type') === 'application/ohttp-keys' ? await atMost(r, 65_536) : undefined;
          if (r && !body) void r.body?.cancel();
          keys.delete(gateway);
          if (keys.size >= 5000) keys.delete(keys.keys().next().value!); // (anyone may ask for any address)
          k = { at: Date.now(), status: body ? 200 : 404, body: body ?? new Uint8Array() };
          // A missing gateway is remembered briefly, a working one for the TTL.
          if (body) keys.set(gateway, k);
          else keys.set(gateway, { ...k, at: Date.now() - (o.keysTtlMs ?? 600_000) + 30_000 });
        }
        res.writeHead(k.status, { ...CORS, 'Content-Type': k.status === 200 ? 'application/ohttp-keys' : 'text/plain', 'Cache-Control': 'no-store' });
        return void res.end(k.body);
      }
      if (url.pathname !== '/relay' || req.method !== 'POST') return fail(404, 'POST /relay?gateway=… or GET /keys?gateway=…');
      if (!gateway) return fail(400, 'not a gateway this relay serves');
      if (req.headers['content-type'] !== 'message/ohttp-req') return fail(415, 'message/ohttp-req only');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req as AsyncIterable<Buffer>) {
        size += c.length;
        if (size > MAX_REQUEST) return fail(413, 'too large');
        chunks.push(c);
      }
      const body = new Uint8Array(Buffer.concat(chunks));
      counts.requests++;
      counts.bytesIn += body.length;
      if (o.hopDelayMs) await new Promise((r) => setTimeout(r, o.hopDelayMs));
      // Only the bytes and the content type go on: no client headers, no address, no forwarding headers.
      const r = await forward(gateway, body, own).catch(() => undefined);
      if (!r) return fail(502, 'gateway unreachable');
      if (r.statusCode !== 200 || r.headers['content-type'] !== 'message/ohttp-res') {
        r.resume();
        // The status only (a gateway's 400 tells the client to refetch its key); no body, no headers.
        return void res.writeHead(r.statusCode === 200 ? 502 : (r.statusCode ?? 502), CORS).end();
      }
      res.writeHead(200, { ...CORS, 'Content-Type': 'message/ohttp-res', 'Cache-Control': 'no-store', ...(r.headers['content-length'] ? { 'Content-Length': r.headers['content-length'] } : {}) });
      if (o.inspect) {
        const parts: Buffer[] = [];
        for await (const c of r as AsyncIterable<Buffer>) parts.push(c);
        const out = new Uint8Array(Buffer.concat(parts));
        counts.bytesOut += out.length;
        o.inspect({ gateway, request: body, response: out, clientHeaders: req.headers, remoteAddress: req.socket.remoteAddress, arrived });
        return void res.end(out);
      }
      // Streamed: the relay holds no more of a large answer than the socket buffers.
      r.on('data', (c: Buffer) => (counts.bytesOut += c.length));
      r.on('error', () => res.destroy());
      r.pipe(res);
    } catch (e) {
      if (!res.headersSent) fail(500, (e as Error).message);
      else res.destroy();
    }
  });
  await new Promise<void>((r) => server.listen(o.port ?? 0, o.host ?? '127.0.0.1', r));
  const url = `http://${o.host ?? '127.0.0.1'}:${(server.address() as { port: number }).port}`;
  return { server, url, stats, close: () => new Promise<void>((r) => server.close(() => r())) };
}
