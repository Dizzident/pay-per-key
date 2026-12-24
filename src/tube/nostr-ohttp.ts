/**
 * Nostr through Oblivious HTTP (docs/TUBE.md, "Network privacy"): the
 * viewer's reads, and its writes, reach a Nostr relay through the OHTTP
 * relay and a gateway beside the Nostr relay, which runs them over WebSocket
 * (src/tube/nostr-gateway.ts). The Nostr relay sees the gateway's address,
 * never the viewer's; the OHTTP relay sees the viewer's address, and sizes
 * and times that are the same for every request, never the filters.
 *
 * Inner requests (Binary HTTP inside OHTTP) name the Nostr relay by its URL
 * with an http(s) scheme (ws://relay:7001 is http://relay:7001/):
 *
 *   POST {"req": [filter, …]}            → {"events": [event, …], "eose": bool, "more": bool, "error"?: string}
 *   POST {"event": event, "hold": ms}    → {"ok": bool, "message": string}
 *   POST {"req": […], "event": …, "hold": ms} → both (a post riding on a poll)
 *   GET, Accept: application/nostr+json  → the relay's NIP-11 document
 *
 * One size each way (review-dec findings 3 and 8): every request is padded to
 * NOSTR_REQUEST_BYTES (the gateway's pinned request size; it refuses any
 * other) and every answer to NOSTR_ANSWER_BYTES, so a post looks like a read
 * and a video with 40 comments like one with none.
 *
 * Posts are held (finding 4): the gateway sends a post to the relay a random
 * time after it came, chosen here (holdRange: one to eight poll intervals),
 * so the moment a note appears on the relay does not point at the request
 * that brought it. And a post goes with the next poll of a subscription when
 * there is one, so posting adds no request of its own.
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
 * takes longer to copy the video), at about 4.3 KiB/s of padded answers.
 */
export const NOSTR_POLL_MS = 15_000;
/** How long the gateway waits for the relay's end of stored events (as RelayPool.query does by default). */
export const NOSTR_EOSE_MS = 4000;
/**
 * Every request to a Nostr gateway, a read, a post or NIP-11, is exactly this
 * many bytes of Binary HTTP (8247 encapsulated), so the OHTTP relay cannot
 * tell a post from a read by its size. It fits a full comment: up to 2000
 * characters (the comment form's limit) in any script, at most 6000 bytes of
 * UTF-8, with the event's tags and signature (postTooLarge checks before
 * mining). Bigger filters are split over several requests (fitRequests).
 */
export const NOSTR_REQUEST_BYTES = 8192;
/**
 * Every answer from a Nostr gateway is exactly this many bytes of Binary HTTP
 * (65568 encapsulated), however many events matched: events that do not fit
 * are left out (newest kept) and the answer says `more`; the next page
 * (`until`) is asked for only where the viewer asks, or where the answer is the
 * same for everyone (the home listing).
 */
export const NOSTR_ANSWER_BYTES = 65536;
/** Room for an answer's JSON: the rest is Binary HTTP framing, the status and the content type. */
export const ANSWER_ROOM = NOSTR_ANSWER_BYTES - 256;
/** The longest a gateway holds a post. */
export const MAX_HOLD_MS = 10 * 60_000;
/**
 * How long a post is held at the gateway before it goes to the relay: a
 * random time, uniform between one and eight poll intervals (15 s to 2 min).
 * Every device with a video's page open asks once a poll interval, in
 * requests of the same size, so any of them could have sent a post that
 * appears; the window is long enough that each has asked several times in it.
 */
export const holdRange = (pollMs = NOSTR_POLL_MS): [number, number] => [pollMs, 8 * pollMs];
/** Most filters in one request. */
export const MAX_FILTERS = 16;
export const NOSTR_MEDIA = 'application/json';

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
const bytes = (s: string) => encoder.encode(s).byteLength;

/**
 * Room for a request's JSON body to this relay: the one request size less
 * the rest of the Binary HTTP message (framing, method, URL, content type:
 * about 51 bytes and the URL; 45 to spare).
 */
export function requestRoom(url: string): number {
  const u = new URL(relayHttpUrl(url));
  return NOSTR_REQUEST_BYTES - 96 - bytes(u.host) - bytes(u.pathname + u.search);
}

/**
 * Why this event would not fit one request to these relays once signed and
 * mined (the largest id, signature, time and nonce tag it could get), or
 * undefined if it fits. For the comment form, before mining.
 */
export function postTooLarge(t: { kind: number; tags: string[][]; content: string }, relays: string[]): string | undefined {
  const worst = { id: '0'.repeat(64), pubkey: '0'.repeat(64), created_at: 9_999_999_999, kind: t.kind, tags: [...t.tags, ['nonce', '9'.repeat(20), '255']], content: t.content, sig: '0'.repeat(128) };
  const n = bytes(JSON.stringify({ event: worst, hold: MAX_HOLD_MS }));
  const room = Math.min(...relays.map(requestRoom));
  return n > room ? `too long by ${n - room} bytes: every request to a relay is one size (${NOSTR_REQUEST_BYTES} bytes), so nobody can tell a post from a read` : undefined;
}

/**
 * Filters spread over as few requests as fit one request size each: by
 * filter first, then a filter's longest list (authors, ids, a tag) in halves.
 * How many requests depends on the filters alone (the page asked for), not on
 * anything this device remembers.
 */
export function fitRequests(filters: Filter[], room: number): Filter[][] {
  if (filters.length <= MAX_FILTERS && bytes(JSON.stringify({ req: filters })) <= room) return [filters];
  if (filters.length > 1) {
    const mid = Math.ceil(filters.length / 2);
    return [...fitRequests(filters.slice(0, mid), room), ...fitRequests(filters.slice(mid), room)];
  }
  const f = filters[0] as Record<string, unknown>;
  const key = Object.keys(f)
    .filter((k) => Array.isArray(f[k]) && (f[k] as unknown[]).length > 1)
    .sort((a, b) => JSON.stringify(f[b]).length - JSON.stringify(f[a]).length)[0];
  if (!key) throw new Error(`a filter larger than one request (${NOSTR_REQUEST_BYTES} bytes)`);
  const list = f[key] as unknown[];
  const mid = Math.ceil(list.length / 2);
  return [...fitRequests([{ ...f, [key]: list.slice(0, mid) } as Filter], room), ...fitRequests([{ ...f, [key]: list.slice(mid) } as Filter], room)];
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
  /** TESTS: how long the gateway holds a post, [shortest, longest] ms (default holdRange(pollMs)). */
  hold?: [number, number];
}

/** A post waiting for the next poll of its relay. */
type Post = { ev: NostrEvent; hold: number; done: (r: { ok: boolean; message: string }) => void };

type Answer = Record<string, unknown>;
const postResult = (out: Answer) => ({ ok: out.ok === true, message: String(out.message ?? '').slice(0, 300) });

/**
 * A RelayPool whose relays are reached through OHTTP gateways: the same
 * query, subscribe and publish, with no WebSocket from the viewer to any
 * relay reached that way. Subscriptions poll; posts are held at the gateway
 * and go with the next poll when one is running.
 */
export class ObliviousRelayPool extends RelayPool {
  /** Relays reached over WebSocket (route 'websocket'), one plain pool each. */
  private readonly viaSocket = new Map<string, RelayPool>();
  private readonly polls = new Set<() => void>();
  /** Posts waiting to go with the next poll, by relay. */
  private readonly riding = new Map<string, Post[]>();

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

  /** A post's hold: uniform in the range, from the platform's CSPRNG (nobody can guess it from the time it appears). */
  private holdMs(): number {
    const [lo, hi] = this.o.hold ?? holdRange(this.o.pollMs ?? NOSTR_POLL_MS);
    const r = crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32;
    return Math.max(0, Math.min(MAX_HOLD_MS, Math.round(lo + r * (hi - lo))));
  }

  /** One request through the gateway: the JSON answer. Refused here if it would not fit the one request size. */
  private async exchange(url: string, body: Answer, timeoutMs = NOSTR_EOSE_MS + 6000): Promise<Answer> {
    const text = JSON.stringify(body);
    if (bytes(text) > requestRoom(url)) throw new Error(`larger than one request (${NOSTR_REQUEST_BYTES} bytes): not sent`);
    const res = await this.o.fetch(relayHttpUrl(url), {
      method: 'POST',
      headers: { 'Content-Type': NOSTR_MEDIA },
      body: text,
      credentials: 'omit',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      void res.body?.cancel();
      throw new Error(`the gateway answered ${res.status}`);
    }
    const out = (await res.json()) as unknown;
    if (!out || typeof out !== 'object') throw new Error('the gateway answered something else');
    return out as Answer;
  }

  /**
   * One relay's stored events for these filters, through its gateway, in as
   * few requests as fit (all at once); only events that check and match are
   * kept. A post rides on the first request if it fits there, else goes in
   * one of its own at the same moment. Throws if no request was answered.
   */
  private async ask(url: string, filters: Filter[], post?: Post): Promise<{ events: NostrEvent[]; more: boolean; error?: string }> {
    let groups: Filter[][];
    try {
      groups = fitRequests(filters, requestRoom(url));
    } catch (e) {
      post?.done({ ok: false, message: (e as Error).message });
      throw e;
    }
    const carried = post ? { event: post.ev, hold: post.hold } : undefined;
    const rides = !!carried && bytes(JSON.stringify({ req: groups[0], ...carried })) <= requestRoom(url);
    const bodies: Answer[] = groups.map((g, i) => ({ req: g, ...(rides && i === 0 ? carried : {}) }));
    if (carried && !rides) bodies.push(carried);
    const answers = await Promise.allSettled(bodies.map((b) => this.exchange(url, b)));
    if (post) {
      const a = answers[rides ? 0 : bodies.length - 1]!;
      post.done(a.status === 'fulfilled' ? postResult(a.value) : { ok: false, message: (a.reason as Error).message });
    }
    const events = new Map<string, NostrEvent>();
    const errors: string[] = [];
    let more = false;
    let answered = 0;
    answers.forEach((a, i) => {
      if (!('req' in bodies[i]!)) return;
      if (a.status === 'rejected') return void errors.push((a.reason as Error).message);
      if (!Array.isArray(a.value.events)) return void errors.push('the gateway answered something else');
      answered++;
      for (const x of a.value.events) {
        const ev = checkedEvent(x);
        // (NIP-50 search is applied after merging, as RelayPool does: relays that ignore it return everything.)
        if (!ev || events.has(ev.id) || !filters.some((f) => matchFilter({ ...f, search: undefined }, ev))) continue;
        events.set(ev.id, ev);
        this.onVerified?.(ev);
      }
      if (a.value.more === true) more = true;
      const error = typeof a.value.error === 'string' ? a.value.error.slice(0, 300) : a.value.eose === true ? undefined : 'timed out';
      if (error) errors.push(error);
    });
    if (!answered) throw new Error(errors[0] ?? 'no answer');
    // (The gateway answered, but could not reach the relay: as unreachable as a WebSocket that failed.)
    this.status.set(url, errors.length && !events.size ? 'failed' : 'via OHTTP');
    return { events: [...events.values()], more, error: errors[0] };
  }

  /**
   * As RelayPool.query. An answer holds what fits one answer size (newest
   * first): `more` says some relay left events out. `pages` asks again for
   * older ones (until) that many times at most: only for reads whose answer is
   * the same for everyone (a listing), as how many pages a read takes shows
   * how many events matched.
   */
  override async query(filters: Filter[], timeoutMs = 4000, opts: { pages?: number } = {}): Promise<QueryResult> {
    const byId = new Map<string, NostrEvent>();
    const seenOn = new Map<string, string[]>();
    const errors = new Map<string, string>();
    let more = false;
    const add = (ev: NostrEvent, url: string) => {
      if (!seenOn.get(ev.id)?.includes(url)) seenOn.set(ev.id, [...(seenOn.get(ev.id) ?? []), url]);
      byId.set(ev.id, ev);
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
          let asked = filters;
          for (let page = 1; ; page++) {
            const got = await this.ask(url, asked);
            for (const ev of got.events) add(ev, url);
            if (got.error) errors.set(url, got.error);
            if (!got.more) break;
            if (page >= (opts.pages ?? 1) || !got.events.length) {
              more = true;
              break;
            }
            const until = Math.min(...got.events.map((e) => e.created_at));
            asked = filters.map((f) => ({ ...f, until }));
          }
        } catch (e) {
          this.status.set(url, 'failed');
          errors.set(url, (e as Error).message);
        }
      }),
    );
    const events = [...byId.values()].filter((ev) => filters.some((f) => matchFilter(f, ev)));
    return { events: newestVersions(events).sort((a, b) => b.created_at - a.created_at), seenOn, errors, ...(more ? { more } : {}) };
  }

  /**
   * As RelayPool.publish, but held: the gateway sends the event to the relay
   * a random time later (holdRange), and answers at once ("held …"); a refusal
   * by the relay after that is not seen here. With a subscription polling,
   * the post goes with its next poll (no request of its own); else alone, now.
   */
  override async publish(ev: NostrEvent, timeoutMs = 4000): Promise<Map<string, { ok: boolean; message: string }>> {
    const out = new Map<string, { ok: boolean; message: string }>();
    await Promise.all(
      this.urls.map(async (url) => {
        const r = await this.routeOf(url);
        if (r.via === 'none') return void out.set(url, { ok: false, message: r.reason });
        if (r.via === 'websocket') return void out.set(url, (await this.socketPool(url).publish(ev, timeoutMs)).get(url) ?? { ok: false, message: 'no answer' });
        const hold = this.holdMs();
        if (this.polls.size) {
          out.set(url, await new Promise((done) => this.riding.set(url, [...(this.riding.get(url) ?? []), { ev, hold, done }])));
          return;
        }
        out.set(url, await this.postAlone(url, { ev, hold, done: () => undefined }, timeoutMs));
      }),
    );
    return out;
  }

  private async postAlone(url: string, p: Post, timeoutMs = 4000): Promise<{ ok: boolean; message: string }> {
    try {
      const got = postResult(await this.exchange(url, { event: p.ev, hold: p.hold }, timeoutMs + 6000));
      this.status.set(url, 'via OHTTP');
      p.done(got);
      return got;
    } catch (e) {
      const got = { ok: false, message: (e as Error).message };
      p.done(got);
      return got;
    }
  }

  /** Posts still waiting when the last poll stops go alone, now (with the page's going, not on their own). */
  private flushRiding() {
    for (const [url, posts] of this.riding) for (const p of posts) void this.postAlone(url, p);
    this.riding.clear();
  }

  /**
   * Polling in place of a live subscription: the same filters now, then every
   * NOSTR_POLL_MS until stopped; each event is passed on once. (Relays reached
   * over WebSocket get a live subscription.) A poll still unanswered when the
   * next is due is not doubled: that one is skipped. A post waiting for this
   * relay goes with the poll.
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
            const got = await this.ask(url, filters, this.riding.get(url)?.shift()).catch(() => {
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
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      for (const f of live.values()) f();
      this.polls.delete(stop);
      if (!this.polls.size) this.flushRiding();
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
