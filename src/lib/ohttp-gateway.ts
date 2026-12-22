/**
 * The gateway side of Oblivious HTTP (RFC 9458), for Node servers.
 *
 * `attachOhttpGateway(server)` adds a gateway to an existing key server,
 * seeder or Blossom mirror: GET /.well-known/ohttp-gateway serves its key
 * configuration (application/ohttp-keys, RFC 9540), and POST to the same path
 * takes an encapsulated request, forwards it to the server itself over
 * loopback, and encrypts the answer. The server's own handlers see an
 * ordinary request from 127.0.0.1, with the client's headers but never its
 * address.
 *
 * `startOhttpGateway` is the standalone form, for a target that cannot run one
 * (the mint): it forwards to the target origins it is given, nowhere else.
 * Run it as the target's operator: whoever runs a gateway reads the requests.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { BHttpDecoder, BHttpEncoder } from 'bhttp-ts';
import { KeyConfig, MediaType, OHTTPServer, isOHTTPError, padmeWithFloor, type KeyConfigWithPrivate } from 'ohttp-ts';
import { GATEWAY_PATH, OHTTP_MAX_MESSAGE, OHTTP_SUITE, directFetch } from './ohttp.ts';

/** Largest encapsulated request taken (viewer requests are small: a token, a channel payment). */
const MAX_REQUEST = 1024 * 1024;
/** Never passed to the target, whatever the client put in the inner request. */
const STRIP_IN = ['cookie', 'forwarded', 'via', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'expect'];
/** Not passed back to the client. */
const STRIP_OUT = ['set-cookie', 'connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length'];

export interface GatewayStats {
  requests: number;
  refused: number;
  bytesIn: number;
  bytesOut: number;
}

export interface GatewayOptions {
  /**
   * Where the gateway's private key is kept (a 32-byte seed, mode 0600), so
   * clients' cached configurations stay valid across restarts. Without it a
   * new key is made at each start.
   */
  keyFile?: string;
  /** Key identifier in the configuration (0–255). */
  keyId?: number;
  /** TEST ONLY: called with each outer request as the gateway received it (from the relay), and each inner request it decrypted. */
  inspect?: (outer: { headers: IncomingMessage['headers']; remoteAddress?: string }, inner: Request) => void;
}

async function gatewayKey(o: GatewayOptions): Promise<KeyConfigWithPrivate> {
  let seed: Uint8Array | undefined;
  if (o.keyFile) {
    seed = await readFile(o.keyFile).then((b) => new Uint8Array(b), () => undefined);
    if (!seed || seed.length !== 32) {
      seed = new Uint8Array(randomBytes(32));
      await writeFile(o.keyFile, seed, { mode: 0o600 });
    }
  }
  // DeriveKeyPair (RFC 9180 §7.1.3) from 32 random bytes: the seed is the private key, so it is kept like one.
  return seed ? KeyConfig.derive(OHTTP_SUITE, seed, o.keyId ?? 1) : KeyConfig.generate(OHTTP_SUITE, o.keyId ?? 1);
}

const readBody = (req: IncomingMessage, max: number) =>
  new Promise<Uint8Array | undefined>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        resolve(undefined);
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });

/**
 * A request handler for GATEWAY_PATH. `route(innerUrl)` says where an inner
 * request may go (a URL to fetch) or undefined to refuse it (403, encrypted).
 */
export async function ohttpGateway(o: GatewayOptions & { route: (url: URL) => string | undefined }) {
  const keyConfig = await gatewayKey(o);
  const gateway = new OHTTPServer([keyConfig], { maxMessageSize: OHTTP_MAX_MESSAGE });
  const keys = KeyConfig.serializeMultiple([keyConfig]);
  const stats: GatewayStats = { requests: 0, refused: 0, bytesIn: 0, bytesOut: 0 };
  const encoder = new BHttpEncoder();
  const decoder = new BHttpDecoder();

  /** True if it handled the request (the path is the gateway's). */
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path !== GATEWAY_PATH) return false;
    if (req.method === 'GET' || req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': MediaType.KEYS, 'Content-Length': String(keys.length), 'Cache-Control': 'public, max-age=3600' });
      res.end(req.method === 'HEAD' ? undefined : keys);
      return true;
    }
    const plain = (status: number) => {
      stats.refused++;
      res.writeHead(status, { 'Content-Type': 'text/plain' }).end();
      return true;
    };
    if (req.method !== 'POST' || req.headers['content-type'] !== MediaType.REQUEST) return plain(415);
    const body = await readBody(req, MAX_REQUEST);
    if (!body) return plain(413);
    let inner;
    try {
      inner = await gateway.decapsulate(body);
    } catch (e) {
      if (isOHTTPError(e)) return plain(400); // unknown key or undecryptable: the client refetches the configuration
      throw e;
    }
    stats.requests++;
    stats.bytesIn += body.length;
    const reply = async (r: Response) => {
      const encoded = await encoder.encodeResponse(r, { maxMessageSize: OHTTP_MAX_MESSAGE, padding: padmeWithFloor(1024) });
      const out = await inner.context.encryptResponse(encoded);
      stats.bytesOut += out.length;
      res.writeHead(200, { 'Content-Type': MediaType.RESPONSE, 'Content-Length': String(out.length), 'Cache-Control': 'no-store' });
      res.end(out);
      return true;
    };
    let request: Request;
    try {
      request = decoder.decodeRequest(inner.request);
    } catch {
      return reply(new Response(null, { status: 400 }));
    }
    o.inspect?.({ headers: req.headers, remoteAddress: req.socket.remoteAddress }, request);
    const target = o.route(new URL(request.url));
    if (!target) return reply(new Response('this gateway does not serve that origin', { status: 403 }));
    const headers = new Headers(request.headers);
    for (const h of STRIP_IN) headers.delete(h);
    let answer: Response;
    try {
      answer = await directFetch(target, {
        method: request.method,
        headers,
        body: request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer(),
        redirect: 'manual',
      });
    } catch {
      return reply(new Response('target unreachable', { status: 502 }));
    }
    const back = new Headers(answer.headers);
    for (const h of STRIP_OUT) back.delete(h);
    return reply(new Response(request.method === 'HEAD' ? null : await answer.arrayBuffer(), { status: answer.status, statusText: answer.statusText, headers: back }));
  }

  return { handle, keys, stats };
}

/**
 * Add an OHTTP gateway to a running HTTP server (key server, seeder, Blossom
 * mirror). Inner requests may only name the server's own origin (or
 * `origins`, the names it is reached by), and are forwarded to it over
 * loopback. Call after the server is listening.
 */
export async function attachOhttpGateway(server: Server, o: GatewayOptions & { origins?: string[] } = {}) {
  const addr = server.address() as { port: number; address: string } | null;
  if (!addr || typeof addr === 'string') throw new Error('attachOhttpGateway: the server must be listening on a TCP port');
  const host = addr.address === '::' || addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address;
  const self = `http://${host.includes(':') ? `[${host}]` : host}:${addr.port}`;
  const origins = new Set([self, ...(o.origins ?? [])].map((u) => new URL(u).origin));
  const gw = await ohttpGateway({ ...o, route: (url) => (origins.has(url.origin) ? new URL(url.pathname + url.search, self).href : undefined) });
  const handlers = server.listeners('request') as ((req: IncomingMessage, res: ServerResponse) => void)[];
  server.removeAllListeners('request');
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    if (new URL(req.url ?? '/', 'http://x').pathname !== GATEWAY_PATH) {
      for (const h of handlers) h.call(server, req, res);
      return;
    }
    gw.handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  return gw;
}

/**
 * A standalone gateway for targets that do not run their own (e.g. a Cashu
 * mint): forwards only to `targets` (origins). Its operator reads every
 * request, so it must be the target's operator, never the relay's.
 */
export async function startOhttpGateway(o: GatewayOptions & { targets: string[]; port?: number; host?: string }): Promise<{ server: Server; url: string; gateway: string; stats: GatewayStats; close: () => Promise<void> }> {
  const targets = new Set(o.targets.map((t) => new URL(t).origin));
  const gw = await ohttpGateway({ ...o, route: (url) => (targets.has(url.origin) ? url.href : undefined) });
  const server = createServer((req, res) => {
    gw.handle(req, res).then(
      (handled) => {
        if (!handled) res.writeHead(404, { 'Content-Type': 'text/plain' }).end('OHTTP gateway: POST message/ohttp-req to ' + GATEWAY_PATH);
      },
      () => {
        if (!res.headersSent) res.writeHead(500).end();
      },
    );
  });
  await new Promise<void>((r) => server.listen(o.port ?? 0, o.host ?? '127.0.0.1', r));
  const url = `http://${o.host ?? '127.0.0.1'}:${(server.address() as { port: number }).port}`;
  return { server, url, gateway: url + GATEWAY_PATH, stats: gw.stats, close: () => new Promise<void>((r) => server.close(() => r())) };
}
