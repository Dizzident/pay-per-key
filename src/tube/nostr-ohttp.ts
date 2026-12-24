/**
 * Nostr through Oblivious HTTP (docs/TUBE.md, "Network privacy"): the
 * viewer's reads, and its writes, reach a Nostr relay through the OHTTP
 * relay and a gateway beside the Nostr relay, which runs them over WebSocket
 * (src/tube/nostr-gateway.ts). The Nostr relay sees the gateway's address,
 * never the viewer's; the OHTTP relay sees the viewer's address and padded
 * sizes, never the filters.
 *
 * Inner requests (Binary HTTP inside OHTTP) name the Nostr relay by its URL
 * with an http(s) scheme (ws://relay:7001 is http://relay:7001/):
 *
 *   POST {"req": [filter, …]}   → {"events": [event, …], "eose": true|false, "error"?: string}
 *   POST {"event": event}       → {"ok": true|false, "message": string}
 *   GET, Accept: application/nostr+json → the relay's NIP-11 document
 *
 * Request bodies are padded to a size class (a `pad` member of spaces);
 * answers are padded at the gateway (Binary HTTP padding). The gateway's
 * wait for the relay's end of stored events is fixed (NOSTR_EOSE_MS), not the
 * client's to choose, so it is not one more thing that tells clients apart.
 *
 * The gateway is not trusted: every event is checked here (its id, its
 * signature, and that it matches a filter asked), so it can withhold events,
 * as any relay can, but cannot forge or inject them.
 *
 * Live subscriptions become polling: the same filters sent again every
 * NOSTR_POLL_MS, from the moment of subscribing, the same for every viewer.
 */
import { verifyEvent } from 'nostr-tools/pure';
import { RelayPool, matchFilter, newestVersions, type Filter, type NostrEvent, type QueryResult } from './nostr.ts';

/**
 * How often a subscription asks again (a seed-offer subscription while a
 * video's page is open). The same for everyone, from the moment it starts:
 * no per-viewer jitter or phase that would tell one viewer's polls apart.
 * 15 s: a seeder that starts selling a busy video is seen within 15 s (it
 * takes longer to copy the video), at about 0.5 KiB/s of padded answers.
 */
export const NOSTR_POLL_MS = 15_000;
/** How long the gateway waits for the relay's end of stored events (as RelayPool.query does by default). */
export const NOSTR_EOSE_MS = 4000;
/** Smallest padded answer: every per-video read the app makes (seed offers, release terms, a video's first comments) fits, so they look alike. */
export const RESPONSE_FLOOR = 8192;
/** Smallest padded request body. */
export const REQUEST_FLOOR = 768;
/** Most filters in one request. */
export const MAX_FILTERS = 16;
export const NOSTR_MEDIA = 'application/json';

/** The size class of `n` bytes: `floor`, or the next power of two above. Nondecreasing (Binary HTTP padding needs that). */
export const sizeClass = (n: number, floor: number) => (n <= floor ? floor : 2 ** Math.ceil(Math.log2(n)));

/** A relay's WebSocket URL as the HTTP URL inner requests name (ws → http, wss → https). */
export const relayHttpUrl = (ws: string) => ws.replace(/^ws(s?):/i, 'http$1:');
/** And back. */
export const relayWsUrl = (http: string) => http.replace(/^http(s?):/i, 'ws$1:');
/** One spelling per relay, whatever the scheme or a trailing slash: for matching a request to a relay a gateway serves. */
export function relayKey(url: string): string {
  try {
    const u = new URL(relayHttpUrl(url));
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return '';
  }
}

const encoder = new TextEncoder();
/** JSON padded with a `pad` member to its size class. */
export function padded(body: Record<string, unknown>, floor = REQUEST_FLOOR): string {
  const bare = JSON.stringify({ ...body, pad: '' });
  const n = encoder.encode(bare).byteLength;
  return JSON.stringify({ ...body, pad: ' '.repeat(sizeClass(n, floor) - n) });
}

/** A well-formed event whose id and signature check, as a fresh object with the NIP-01 fields only; else undefined. */
export function checkedEvent(x: unknown): NostrEvent | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const e = x as Record<string, unknown>;
  if (typeof e.id !== 'string' || typeof e.pubkey !== 'string' || typeof e.sig !== 'string' || typeof e.content !== 'string') return undefined;
  if (!Number.isSafeInteger(e.kind) || !Number.isSafeInteger(e.created_at)) return undefined;
  if (!Array.isArray(e.tags) || !e.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'))) return undefined;
  const ev = { id: e.id, pubkey: e.pubkey, created_at: e.created_at as number, kind: e.kind as number, tags: e.tags as string[][], content: e.content, sig: e.sig } as NostrEvent;
  try {
    return verifyEvent(ev) ? ev : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How a relay is reached: through the OHTTP relay; over WebSocket (it then
 * sees the address: only where the viewer chose OHTTP "Preferred" and the
 * relay has no gateway); or not at all, and why.
 */
export type RelayRoute = { via: 'ohttp' } | { via: 'websocket'; reason: string } | { via: 'none'; reason: string };

export interface ObliviousOptions {
  /** Sends one request through the OHTTP relay, encrypted to the gateway that serves the relay's URL (OhttpClient.fetch). */
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** How each relay is reached (default: through the OHTTP relay). */
  route?: (relay: string) => Promise<RelayRoute>;
  /** Told how each relay is reached, each time it is used. */
  onRoute?: (relay: string, route: RelayRoute) => void;
  /** TESTS: poll interval (default NOSTR_POLL_MS). */
  pollMs?: number;
}

/**
 * A RelayPool whose relays are reached through OHTTP gateways: the same
 * query, subscribe and publish, with no WebSocket from the viewer to any
 * relay reached that way. Subscriptions poll.
 */
export class ObliviousRelayPool extends RelayPool {
  /** Relays reached over WebSocket (route 'websocket'), one plain pool each. */
  private readonly viaSocket = new Map<string, RelayPool>();
  private readonly polls = new Set<() => void>();

  constructor(
    urls: string[],
    private readonly o: ObliviousOptions,
  ) {
    super(urls);
  }

  private async routeOf(url: string): Promise<RelayRoute> {
    const r = this.o.route ? await this.o.route(url).catch((e: Error) => ({ via: 'none' as const, reason: e.message })) : ({ via: 'ohttp' } as const);
    this.o.onRoute?.(url, r);
    if (r.via === 'none') this.status.set(url, 'not contacted');
    return r;
  }

  private socketPool(url: string): RelayPool {
    let p = this.viaSocket.get(url);
    if (!p) {
      p = Object.assign(new RelayPool([url]), { onVerified: (ev: NostrEvent) => this.onVerified?.(ev) });
      this.viaSocket.set(url, p);
    }
    return p;
  }

  private async post(url: string, body: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const res = await this.o.fetch(relayHttpUrl(url), {
      method: 'POST',
      headers: { 'Content-Type': NOSTR_MEDIA },
      body: padded(body),
      credentials: 'omit',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      void res.body?.cancel();
      throw new Error(`the gateway answered ${res.status}`);
    }
    const out = (await res.json()) as unknown;
    if (!out || typeof out !== 'object') throw new Error('the gateway answered something else');
    return out as Record<string, unknown>;
  }

  /** One relay's stored events for these filters, through its gateway: only those that check and match. */
  private async ask(url: string, filters: Filter[]): Promise<{ events: NostrEvent[]; error?: string }> {
    // The gateway waits NOSTR_EOSE_MS for the relay; then two relay hops and the answer.
    const out = await this.post(url, { req: filters }, NOSTR_EOSE_MS + 6000);
    if (!Array.isArray(out.events)) throw new Error('the gateway answered something else');
    const events = new Map<string, NostrEvent>();
    for (const x of out.events) {
      const ev = checkedEvent(x);
      // (NIP-50 search is applied after merging, as RelayPool does: relays that ignore it return everything.)
      if (!ev || events.has(ev.id) || !filters.some((f) => matchFilter({ ...f, search: undefined }, ev))) continue;
      events.set(ev.id, ev);
      this.onVerified?.(ev);
    }
    const error = typeof out.error === 'string' ? out.error.slice(0, 300) : out.eose === true ? undefined : 'timed out';
    // (The gateway answered, but could not reach the relay: as unreachable as a WebSocket that failed.)
    this.status.set(url, error && !events.size ? 'failed' : 'via OHTTP');
    return { events: [...events.values()], error };
  }

  override async query(filters: Filter[], timeoutMs = 4000): Promise<QueryResult> {
    const byId = new Map<string, NostrEvent>();
    const seenOn = new Map<string, string[]>();
    const errors = new Map<string, string>();
    const add = (ev: NostrEvent, url: string) => {
      byId.set(ev.id, ev);
      seenOn.set(ev.id, [...(seenOn.get(ev.id) ?? []), url]);
    };
    await Promise.all(
      this.urls.map(async (url) => {
        const r = await this.routeOf(url);
        if (r.via === 'none') return void errors.set(url, r.reason);
        if (r.via === 'websocket') {
          const got = await this.socketPool(url).query(filters, timeoutMs);
          for (const ev of got.events) add(ev, url);
          for (const [u, e] of got.errors) errors.set(u, e);
          const st = this.socketPool(url).status.get(url);
          if (st) this.status.set(url, st);
          return;
        }
        try {
          const got = await this.ask(url, filters);
          for (const ev of got.events) add(ev, url);
          if (got.error) errors.set(url, got.error);
        } catch (e) {
          this.status.set(url, 'failed');
          errors.set(url, (e as Error).message);
        }
      }),
    );
    const events = [...byId.values()].filter((ev) => filters.some((f) => matchFilter(f, ev)));
    return { events: newestVersions(events).sort((a, b) => b.created_at - a.created_at), seenOn, errors };
  }

  override async publish(ev: NostrEvent, timeoutMs = 4000): Promise<Map<string, { ok: boolean; message: string }>> {
    const out = new Map<string, { ok: boolean; message: string }>();
    await Promise.all(
      this.urls.map(async (url) => {
        const r = await this.routeOf(url);
        if (r.via === 'none') return void out.set(url, { ok: false, message: r.reason });
        if (r.via === 'websocket') return void out.set(url, (await this.socketPool(url).publish(ev, timeoutMs)).get(url) ?? { ok: false, message: 'no answer' });
        try {
          const got = await this.post(url, { event: ev }, timeoutMs + 6000);
          this.status.set(url, 'via OHTTP');
          out.set(url, { ok: got.ok === true, message: String(got.message ?? '') });
        } catch (e) {
          out.set(url, { ok: false, message: (e as Error).message });
        }
      }),
    );
    return out;
  }

  /**
   * Polling in place of a live subscription: the same filters now, then every
   * NOSTR_POLL_MS until stopped; each event is passed on once. (Relays reached
   * over WebSocket get a live subscription.) A poll still unanswered when the
   * next is due is not doubled: that one is skipped.
   */
  override subscribe(filters: Filter[], onEvent: (ev: NostrEvent, relay: string) => void): () => void {
    const seen = new Set<string>();
    const live = new Map<string, () => void>();
    let stopped = false;
    let busy = false;
    const poll = async () => {
      if (stopped || busy) return;
      busy = true;
      try {
        await Promise.all(
          this.urls.map(async (url) => {
            const r = await this.routeOf(url);
            if (stopped || r.via === 'none') return;
            if (r.via === 'websocket') {
              if (!live.has(url)) live.set(url, this.socketPool(url).subscribe(filters, (ev, relay) => (seen.has(ev.id) ? undefined : (seen.add(ev.id), onEvent(ev, relay)))));
              return;
            }
            const got = await this.ask(url, filters).catch(() => {
              this.status.set(url, 'failed');
              return undefined;
            });
            if (stopped) return;
            for (const ev of got?.events ?? []) {
              if (seen.has(ev.id)) continue;
              seen.add(ev.id);
              onEvent(ev, url);
            }
          }),
        );
      } finally {
        busy = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), this.o.pollMs ?? NOSTR_POLL_MS);
    const stop = () => {
      stopped = true;
      clearInterval(timer);
      for (const f of live.values()) f();
      this.polls.delete(stop);
    };
    this.polls.add(stop);
    return stop;
  }

  override close() {
    for (const stop of [...this.polls]) stop();
    for (const p of this.viaSocket.values()) p.close();
    this.viaSocket.clear();
  }
}
