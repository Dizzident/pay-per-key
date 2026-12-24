/**
 * An OHTTP gateway for Nostr relays (the client side: src/tube/nostr-ohttp.ts).
 * Relays speak only WebSocket, so the gateway translates: it takes a REQ (or
 * an EVENT) inside an OHTTP request, runs it against the relay over a
 * WebSocket of its own, collects events until the relay's end of stored
 * events (at most NOSTR_EOSE_MS), and returns them in one answer, padded to a
 * size class. The relay sees the gateway's address and a fresh connection per
 * request with no headers of the viewer's; the gateway sees the filters and
 * the OHTTP relay's address, never the viewer's.
 *
 * Who runs it: **the Nostr relay's operator** (beside its relay, as key
 * servers and mirrors run their own gateways), or, for a relay that runs
 * none, a separate party the site vouches for (as the mint's gateway is).
 * Whoever runs it reads the filters, which the relay reads anyway, so the
 * relay's operator learns nothing new. Never:
 *   - the OHTTP relay's operator: it would see the address and the filters
 *     together, as the Nostr relay did before;
 *   - a search node the viewer uses (docs/DISTRIBUTED_SEARCH.md): it would
 *     see what is searched and then what is watched (the comments and offers
 *     of a result), the "node + Nostr relay" join in one party;
 *   - the site, for relays it does not run: it has the viewer's address from
 *     the page load, and could join it to the reads by timing.
 *
 * It is not an open proxy: it connects only to the relays it is started for.
 */
import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { listenGateway, ohttpGateway, type GatewayOptions, type StandaloneGateway } from '../lib/ohttp-gateway.ts';
import { directFetch } from '../lib/ohttp.ts';
import { MAX_FILTERS, NOSTR_EOSE_MS, NOSTR_MEDIA, RESPONSE_FLOOR, relayHttpUrl, relayKey, relayWsUrl, sizeClass } from './nostr-ohttp.ts';

export interface NostrGatewayOptions {
  /** The relays it serves (ws:// or wss:// URLs, as viewers name them): inner requests naming any other are refused (403). */
  relays: string[];
  /**
   * Where the gateway reaches a relay, where that is not the URL viewers use:
   * beside its relay, over loopback (wss://relay.example → ws://127.0.0.1:7777).
   */
  connectTo?: Record<string, string>;
  /** How long to wait for the relay's end of stored events, or its OK (default NOSTR_EOSE_MS). */
  eoseMs?: number;
  /** Most events, and bytes of events, in one answer. */
  maxEvents?: number;
  maxBytes?: number;
}

/** Answers padded to RESPONSE_FLOOR, then powers of two. */
export const nostrPadding = (n: number) => sizeClass(n, RESPONSE_FLOOR);

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': NOSTR_MEDIA } });

const isFilter = (f: unknown) => !!f && typeof f === 'object' && !Array.isArray(f);

/** One REQ on a fresh connection: the events, and whether the relay said it had sent all it stores. */
type Limits = { eoseMs: number; maxEvents: number; maxBytes: number };

function runReq(ws: string, filters: unknown[], o: Limits): Promise<{ events: unknown[]; eose: boolean; error?: string }> {
  return new Promise((resolve) => {
    const sub = randomBytes(8).toString('hex'); // the gateway's, never the client's: nothing to carry between requests
    const events = new Map<string, unknown>();
    let bytes = 0;
    let done = false;
    const sock = new WebSocket(ws, { handshakeTimeout: o.eoseMs, perMessageDeflate: false, maxPayload: o.maxBytes });
    const finish = (eose: boolean, error?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        if (sock.readyState === sock.OPEN) sock.send(JSON.stringify(['CLOSE', sub]));
      } catch {}
      sock.close();
      setTimeout(() => sock.terminate(), 1000).unref();
      resolve({ events: [...events.values()], eose, ...(error ? { error } : {}) });
    };
    const timer = setTimeout(() => finish(false, 'timed out'), o.eoseMs);
    sock.on('open', () => sock.send(JSON.stringify(['REQ', sub, ...filters])));
    sock.on('message', (raw: Buffer) => {
      let m: unknown;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!Array.isArray(m) || m[1] !== sub) return;
      if (m[0] === 'EVENT') {
        const ev = m[2] as { id?: unknown } | undefined;
        if (typeof ev?.id !== 'string' || events.has(ev.id)) return;
        bytes += raw.length;
        if (bytes > o.maxBytes || events.size >= o.maxEvents) return finish(false, 'more events than one answer carries');
        events.set(ev.id, ev);
      } else if (m[0] === 'EOSE') finish(true);
      else if (m[0] === 'CLOSED') finish(false, `closed by the relay: ${String(m[2] ?? '')}`.slice(0, 300));
    });
    sock.on('error', () => finish(false, 'relay unreachable'));
    sock.on('close', () => finish(false, 'the relay closed the connection'));
  });
}

/** One EVENT on a fresh connection: the relay's OK. */
function runEvent(ws: string, ev: { id: string }, o: Limits): Promise<{ ok: boolean; message: string }> {
  return new Promise((resolve) => {
    let done = false;
    const sock = new WebSocket(ws, { handshakeTimeout: o.eoseMs, perMessageDeflate: false, maxPayload: 1024 * 1024 });
    const finish = (ok: boolean, message: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.close();
      setTimeout(() => sock.terminate(), 1000).unref();
      resolve({ ok, message: message.slice(0, 300) });
    };
    const timer = setTimeout(() => finish(false, 'timed out'), o.eoseMs);
    sock.on('open', () => sock.send(JSON.stringify(['EVENT', ev])));
    sock.on('message', (raw: Buffer) => {
      let m: unknown;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (Array.isArray(m) && m[0] === 'OK' && m[1] === ev.id) finish(m[2] === true, String(m[3] ?? ''));
    });
    sock.on('error', () => finish(false, 'relay unreachable'));
    sock.on('close', () => finish(false, 'the relay closed the connection'));
  });
}

/** The handler behind the gateway: inner requests to the relays it serves, run over WebSocket. */
export function nostrServe(o: NostrGatewayOptions): (inner: Request) => Promise<Response | undefined> {
  const local = new Map(Object.entries(o.connectTo ?? {}).map(([k, v]) => [relayKey(k), v]));
  const served = new Map(o.relays.map((r) => [relayKey(r), relayWsUrl(relayHttpUrl(local.get(relayKey(r)) ?? r))]));
  const lim = { eoseMs: o.eoseMs ?? NOSTR_EOSE_MS, maxEvents: o.maxEvents ?? 5000, maxBytes: o.maxBytes ?? 8 * 1024 * 1024 };
  return async (inner) => {
    const ws = served.get(relayKey(inner.url));
    if (!ws) return undefined;
    if (inner.method === 'GET' || inner.method === 'HEAD') {
      // NIP-11 only: the relay's information document (its proof-of-work asks). Nothing of the client's goes on.
      if (!(inner.headers.get('accept') ?? '').includes('application/nostr+json')) return json(406, { error: 'NIP-11 (Accept: application/nostr+json) or POST' });
      const r = await directFetch(relayHttpUrl(ws), { headers: { Accept: 'application/nostr+json' }, redirect: 'error', signal: AbortSignal.timeout(lim.eoseMs) });
      return new Response(inner.method === 'HEAD' ? null : await r.arrayBuffer(), { status: r.status, headers: { 'Content-Type': 'application/nostr+json' } });
    }
    if (inner.method !== 'POST') return json(405, { error: 'GET (NIP-11) or POST' });
    let body: { req?: unknown; event?: unknown };
    try {
      body = (await inner.json()) as typeof body;
    } catch {
      return json(400, { error: 'not JSON' });
    }
    if (Array.isArray(body.req)) {
      if (!body.req.length || body.req.length > MAX_FILTERS || !body.req.every(isFilter)) return json(400, { error: `1 to ${MAX_FILTERS} filters` });
      return json(200, await runReq(ws, body.req, lim));
    }
    const ev = body.event as { id?: unknown } | undefined;
    if (ev && typeof ev === 'object' && typeof ev.id === 'string') return json(200, await runEvent(ws, ev as { id: string }, lim));
    return json(400, { error: 'expected {"req": [filters]} or {"event": event}' });
  };
}

/** The gateway as a request handler (ohttpGateway), for a server that has one already. */
export const nostrGateway = (o: GatewayOptions & NostrGatewayOptions) => ohttpGateway({ ...o, serve: nostrServe(o), padding: o.padding ?? nostrPadding });

/** A standalone Nostr gateway, on its own port: for the operator of the relays it serves. */
export async function startNostrGateway(o: GatewayOptions & NostrGatewayOptions & { port?: number; host?: string }): Promise<StandaloneGateway> {
  return listenGateway(await nostrGateway(o), o);
}
