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
 *
 * `ohttpGateway({ serve })` answers inner requests itself instead of
 * forwarding them over HTTP: for a target that speaks another protocol (a
 * Nostr relay, which speaks only WebSocket: src/tube/nostr-gateway.ts).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { readRecord } from './file-store.ts';
import { writeWhole } from './write-whole.ts';
import { BHttpDecoder, BHttpEncoder } from 'bhttp-ts';
import { KeyConfig, MediaType, OHTTPServer, isOHTTPError, padmeWithFloor, type Padding } from 'ohttp-ts';
import { readAtMost } from './read-limit.ts';
import { GATEWAY_PATH, OHTTP_MAX_MESSAGE, OHTTP_SUITE, directFetch, pinOf, type PinnedKey } from './ohttp.ts';

/** Largest encapsulated request taken (viewer requests are small: a token, a channel payment). */
const MAX_REQUEST = 1024 * 1024;
/** Never passed to the target, whatever the client put in the inner request. */
const STRIP_IN = ['x-ppk-via', 'cookie', 'forwarded', 'via', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'expect'];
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
   * Where the gateway's private keys are kept (JSON: each key's seed, id and
   * expiry; mode 0600), so the keys pinned in signed records stay valid across
   * restarts. Without it a new key is made at each start.
   */
  keyFile?: string;
  /**
   * Tell the server which relay each request came through: an `X-PPK-Via`
   * header with the relay's address (the gateway's TCP peer, which the
   * server's operator sees anyway) and this secret, so the server can tell
   * it from a header a client wrote (any such header is removed first). For
   * search nodes, which pay the relays that bring them paid requests.
   */
  via?: string;
  /** TEST ONLY: called with each outer request as the gateway received it (from the relay), and each inner request it decrypted. */
  inspect?: (outer: { headers: IncomingMessage['headers']; remoteAddress?: string }, inner: Request) => void;
  /**
   * How answers are padded (Binary HTTP padding, RFC 9292 §3.8): a function
   * from the unpadded size to the padded one. Default: Padmé with a 1 KiB
   * floor (at most 12% more).
   */
  padding?: Padding;
  /** An answer's own padding, where some answers are padded otherwise (a Nostr gateway's polls); else `padding`. */
  paddingOf?: (answer: Response) => Padding | undefined;
  /**
   * Every request must be padded to exactly this many bytes of Binary HTTP
   * (any other size is refused, 400): for a gateway whose requests must all
   * look alike to the relay (a Nostr gateway, where a post must not stand out
   * from a read). Served with the keys (OHTTP-Request-Size) and put in its
   * pins, so clients pad to it.
   */
  requestSize?: number;
  /** Answers, read whole and encrypted whole, take at most this much memory together, while they are made and until they are sent (bytes, default 256 MiB); small ones are not counted. When it is used up, a request waits up to 5 s, and then gets 503. */
  maxHeld?: number;
}

/**
 * How long a gateway remembers the requests it took, to refuse one sent again
 * (RFC 9458 §6.5): longer than any client waits for an answer. A relay that
 * forwards a request twice could else pass on the second answer, the server's
 * own refusal of a token it had just taken, and have an honest server blamed
 * (review 2026-12-24 round 5). Later than that, or after a restart, the
 * answer to a replay reaches nobody who waits for it.
 */
const REPLAY_MS = 15 * 60_000;

/** How long a gateway key is valid, and how long before its end a successor is made (so pins can be republished in time). */
export const KEY_LIFETIME_DAYS = 90;
export const KEY_RENEW_DAYS = 30;

interface StoredKey {
  id: number;
  /** 32 random bytes, hex: the private key is derived from them (RFC 9180 §7.1.3 DeriveKeyPair). */
  seed: string;
  /** Unix seconds. */
  expires: number;
}

const nowSec = () => Math.floor(Date.now() / 1000);

/**
 * The gateway's keys from its key file: unexpired ones, plus a new one when
 * none is valid for more than KEY_RENEW_DAYS (written back). A file from
 * before keys expired (32 raw bytes) becomes key 1, valid KEY_LIFETIME_DAYS.
 */
export async function loadGatewayKeys(keyFile: string | undefined, o: { renew?: boolean } = {}): Promise<StoredKey[]> {
  let keys: StoredKey[] = [];
  let dirty = false;
  if (keyFile) {
    // (New ones only where there is no file: the records of creators and sites name the old, and viewers use no others.)
    const raw = await readFile(keyFile).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw new Error(`cannot read ${keyFile}, which was left as it is: ${e.message}`);
    });
    if (raw?.length === 32) {
      keys = [{ id: 1, seed: raw.toString('hex'), expires: nowSec() + KEY_LIFETIME_DAYS * 86_400 }];
      dirty = true;
    } else if (raw) keys = ((await readRecord<{ keys?: StoredKey[] }>(keyFile))?.keys ?? []).filter((k) => Number.isInteger(k.id) && /^[0-9a-f]{64}$/.test(k.seed));
  }
  const live = keys.filter((k) => k.expires > nowSec());
  if (live.length !== keys.length) dirty = true;
  keys = live;
  const latest = Math.max(0, ...keys.map((k) => k.expires));
  if (!keys.length || (o.renew !== false && latest - nowSec() < KEY_RENEW_DAYS * 86_400)) {
    const used = new Set(keys.map((k) => k.id));
    let id = ((keys.at(-1)?.id ?? 0) % 255) + 1;
    while (used.has(id)) id = (id % 255) + 1;
    keys.push({ id, seed: randomBytes(32).toString('hex'), expires: nowSec() + KEY_LIFETIME_DAYS * 86_400 });
    dirty = true;
  }
  if (keyFile && dirty) await writeWhole(keyFile, JSON.stringify({ keys }, null, 2));
  return keys;
}

/**
 * Make a new key now (key rotation). The old ones stay valid until
 * `retireAfterDays` from now at most, so records pinning them can be
 * republished meanwhile; then the gateway drops them.
 */
export async function rotateGatewayKey(keyFile: string, o: { retireAfterDays?: number } = {}): Promise<StoredKey[]> {
  const keys = await loadGatewayKeys(keyFile, { renew: false });
  const until = nowSec() + (o.retireAfterDays ?? 7) * 86_400;
  const used = new Set(keys.map((k) => k.id));
  let id = ((keys.at(-1)?.id ?? 0) % 255) + 1;
  while (used.has(id)) id = (id % 255) + 1;
  const next = [...keys.map((k) => ({ ...k, expires: Math.min(k.expires, until) })), { id, seed: randomBytes(32).toString('hex'), expires: nowSec() + KEY_LIFETIME_DAYS * 86_400 }];
  await writeWhole(keyFile, JSON.stringify({ keys: next }, null, 2));
  return next;
}

const configsOf = (keys: StoredKey[]) => Promise.all(keys.map((k) => KeyConfig.derive(OHTTP_SUITE, Buffer.from(k.seed, 'hex'), k.id)));

/**
 * The public keys of the gateway using this key file, as pins: what the
 * operator puts in the records it signs (a creator's video events for its key
 * server). Makes the file if there is none yet (the server, started later,
 * then uses the same keys).
 */
export async function gatewayPins(keyFile: string): Promise<PinnedKey[]> {
  const keys = await loadGatewayKeys(keyFile, { renew: false });
  const configs = await configsOf(keys);
  return configs.map((c, i) => pinOf(c, keys[i]!.expires));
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
 * `serve(inner)`, instead, answers it here (undefined: refused, 403).
 */
export async function ohttpGateway(o: GatewayOptions & ({ route: (url: URL) => string | undefined; serve?: undefined } | { serve: (inner: Request) => Promise<Response | undefined>; route?: undefined })) {
  // The current keys; looked at again each minute (one expires, or the file gained a successor).
  let current!: { keys: StoredKey[]; server: OHTTPServer; body: Uint8Array; expiresHeader: string; pins: PinnedKey[]; at: number };
  let ephemeral: StoredKey[] | undefined; // no key file: one key for the process's life
  const load = async () => {
    const keys = o.keyFile ? await loadGatewayKeys(o.keyFile) : (ephemeral ??= await loadGatewayKeys(undefined));
    const configs = await configsOf(keys);
    current = {
      keys,
      server: new OHTTPServer(configs, { maxMessageSize: OHTTP_MAX_MESSAGE }),
      body: KeyConfig.serializeMultiple(configs),
      // Not standard: lets whoever pins these keys (a creator, a site) say until when.
      expiresHeader: keys.map((k) => `${k.id}=${k.expires}`).join(', '),
      pins: configs.map((c, i) => ({ ...pinOf(c, keys[i]!.expires), ...(o.requestSize ? { requestSize: o.requestSize } : {}) })),
      at: Date.now(),
    };
  };
  await load();
  let reloading: Promise<void> | undefined;
  const fresh = async () => {
    if (Date.now() - current.at > 60_000 || current.keys.some((k) => k.expires <= nowSec())) await (reloading ??= load()
      // (A file that cannot be read for a moment changes nothing: these keys go on, and it is tried again in a while.)
      .catch(() => void (current.at = Date.now() - 50_000))
      .finally(() => (reloading = undefined)));
    return current;
  };
  const stats: GatewayStats = { requests: 0, refused: 0, bytesIn: 0, bytesOut: 0 };
  const encoder = new BHttpEncoder();
  const decoder = new BHttpDecoder();

  /** Requests taken lately (two spans of REPLAY_MS, the older dropped whole), by the hash of the encapsulated request. */
  let taken = new Set<string>();
  let takenBefore = new Set<string>();
  let spanAt = Date.now();
  const replayed = (body: Uint8Array) => {
    const age = Date.now() - spanAt;
    if (age > REPLAY_MS) {
      takenBefore = age > 2 * REPLAY_MS ? new Set() : taken;
      taken = new Set();
      spanAt = Date.now();
    }
    const id = createHash('sha256').update(body).digest('base64url').slice(0, 22);
    if (taken.has(id) || takenBefore.has(id)) return true;
    taken.add(id);
    return false;
  };

  /** Memory taken by answers that their clients have not taken yet (maxHeld). */
  let held = 0;
  const queue: (() => void)[] = [];
  const SMALL = 64 << 10;
  /** While it is made, an answer is there up to three times: as it came, encoded, and encrypted. `made`: only the last is left. */
  const COPIES = 3;
  async function hold(bytes: number): Promise<{ made: () => void; release: () => void } | undefined> {
    if (bytes <= SMALL) return { made: () => undefined, release: () => undefined };
    const fits = () => held === 0 || held + COPIES * bytes <= (o.maxHeld ?? 256 << 20);
    for (const end = Date.now() + 5000; !fits(); ) {
      if (Date.now() >= end) return undefined;
      await new Promise<void>((r) => {
        const t = setTimeout(r, end - Date.now());
        queue.push(() => (clearTimeout(t), r()));
      });
    }
    let mine = COPIES * bytes;
    held += mine;
    const keep = (n: number) => {
      if (n >= mine) return;
      held -= mine - n;
      mine = n;
      for (const next of queue.splice(0)) next();
    };
    return { made: () => keep(bytes), release: () => keep(0) };
  }

  /** True if it handled the request (the path is the gateway's). */
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path !== GATEWAY_PATH) return false;
    if (req.method === 'GET' || req.method === 'HEAD') {
      const { body: keys, expiresHeader } = await fresh();
      res.writeHead(200, { 'Content-Type': MediaType.KEYS, 'Content-Length': String(keys.length), 'Cache-Control': 'public, max-age=3600', 'OHTTP-Key-Expires': expiresHeader, ...(o.requestSize ? { 'OHTTP-Request-Size': String(o.requestSize) } : {}) });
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
      inner = await (await fresh()).server.decapsulate(body);
    } catch (e) {
      if (isOHTTPError(e)) return plain(400); // unknown key or undecryptable: the client refetches the configuration
      throw e;
    }
    // (Outside the encryption: the client takes it for no answer, whichever answer the relay passes on.)
    if (replayed(body)) return plain(409);
    stats.requests++;
    stats.bytesIn += body.length;
    const reply = async (r: Response) => {
      const encoded = await encoder.encodeResponse(r, { maxMessageSize: OHTTP_MAX_MESSAGE, padding: o.paddingOf?.(r) ?? o.padding ?? padmeWithFloor(1024) });
      const out = await inner.context.encryptResponse(encoded);
      stats.bytesOut += out.length;
      res.setTimeout(30_000, () => res.destroy()); // (a client that takes nothing for so long)
      res.writeHead(200, { 'Content-Type': MediaType.RESPONSE, 'Content-Length': String(out.length), 'Cache-Control': 'no-store' });
      res.end(out);
      return true;
    };
    // (A client that did not pad to the one size would show the relay what kind of request it sent.)
    if (o.requestSize && inner.request.length !== o.requestSize) return reply(new Response(`every request to this gateway is padded to ${o.requestSize} bytes (Binary HTTP), as its pins say`, { status: 400 }));
    let request: Request;
    try {
      request = decoder.decodeRequest(inner.request);
    } catch {
      return reply(new Response(null, { status: 400 }));
    }
    o.inspect?.({ headers: req.headers, remoteAddress: req.socket.remoteAddress }, request);
    if (o.serve) {
      const answer = await o.serve(request).catch(() => new Response('target unreachable', { status: 502 }));
      return reply(answer ?? new Response('this gateway does not serve that target', { status: 403 }));
    }
    // (Nor itself: requests packed one in another would be answered by as many gateways, for the price of one.)
    const wanted = new URL(request.url);
    const target = wanted.pathname === GATEWAY_PATH ? undefined : o.route(wanted);
    if (!target) return reply(new Response('this gateway does not serve that origin', { status: 403 }));
    const headers = new Headers(request.headers);
    for (const h of STRIP_IN) headers.delete(h);
    if (o.via) headers.set('x-ppk-via', `${req.socket.remoteAddress ?? ''} ${o.via}`);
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
    // (No more than fits is read: the file asked for may be larger than the memory. Nor all at once for everyone who asks.)
    const length = Number(answer.headers.get('content-length') ?? NaN);
    const place = await hold(request.method === 'HEAD' ? 0 : Number.isFinite(length) ? Math.min(length, OHTTP_MAX_MESSAGE) : OHTTP_MAX_MESSAGE);
    if (!place) {
      void answer.body?.cancel().catch(() => undefined);
      return reply(new Response('busy', { status: 503, headers: { 'Retry-After': '5' } }));
    }
    try {
      const bytes = request.method === 'HEAD' ? null : await readAtMost(answer, OHTTP_MAX_MESSAGE).catch(() => undefined);
      if (bytes === undefined) return await reply(new Response('too large to be sent this way, or cut short', { status: 502 }));
      return await reply(new Response(bytes, { status: answer.status, statusText: answer.statusText, headers: back }));
    } finally {
      // (Not before: a client who has gone does not stop what is being read and encrypted for it.)
      place.made();
      if (res.destroyed || res.closed) place.release();
      else res.once('close', place.release); // (sent, or given up)
    }
  }

  return {
    handle,
    stats,
    /** The keys it serves now, as pins (for the records its operator signs). */
    pins: async () => (await fresh()).pins,
    /** Read the key file again now (after rotateGatewayKey). */
    reload: load,
  };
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
  const gw = await ohttpGateway({ ...o, route: (url) => {
    // Never resolved against `self`: a path that begins with two slashes would then name another host, and the gateway
    // would fetch from anywhere for anyone (review 55, C2).
    if (!origins.has(url.origin) || url.pathname.startsWith('//')) return undefined;
    const to = new URL(self + url.pathname + url.search);
    return to.origin === self ? to.href : undefined;
  } });
  const handlers = server.listeners('request') as ((req: IncomingMessage, res: ServerResponse) => void)[];
  server.removeAllListeners('request');
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    // (`GET //` is no URL: refused here, for every server with a gateway. Nothing else would catch the error.)
    if (!URL.canParse(req.url ?? '/', 'http://x')) return void res.writeHead(400).end('malformed address');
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
export async function startOhttpGateway(o: GatewayOptions & { targets: string[]; port?: number; host?: string }): Promise<StandaloneGateway> {
  const targets = new Set(o.targets.map((t) => new URL(t).origin));
  return listenGateway(await ohttpGateway({ ...o, route: (url) => (targets.has(url.origin) ? url.href : undefined) }), o);
}

export interface StandaloneGateway {
  server: Server;
  url: string;
  gateway: string;
  stats: GatewayStats;
  pins: () => Promise<PinnedKey[]>;
  reload: () => Promise<void>;
  close: () => Promise<void>;
}

/** A gateway (ohttpGateway) on its own HTTP server: GATEWAY_PATH and nothing else. */
export async function listenGateway(gw: Awaited<ReturnType<typeof ohttpGateway>>, o: { port?: number; host?: string }): Promise<StandaloneGateway> {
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
  return { server, url, gateway: url + GATEWAY_PATH, stats: gw.stats, pins: gw.pins, reload: gw.reload, close: () => new Promise<void>((r) => server.close(() => r())) };
}
