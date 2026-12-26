/**
 * Nostr through Oblivious HTTP (docs/TUBE.md, "Network privacy"): the
 * viewer's reads, and its writes, reach a Nostr relay through the OHTTP
 * relay and a gateway beside the Nostr relay, which runs them over WebSocket
 * (src/tube/nostr-gateway.ts). The Nostr relay sees the gateway's address,
 * never the viewer's; the OHTTP relay sees the viewer's address, and sizes
 * and times that are the same for every device doing the same thing, never
 * the filters.
 *
 * Inner requests (Binary HTTP inside OHTTP) name the Nostr relay by its URL
 * with an http(s) scheme (ws://relay:7001 is http://relay:7001/):
 *
 *   POST {"req": [filter, …]}            → {"events": [event, …], "eose": bool, "more": bool, "error"?: string}
 *   POST {"req": […], "poll": true}      → the same, in the smaller answer of a poll
 *   POST {"req": […], "after": [t, id]}  → the same, from after that event (the next page; a poll's too)
 *   POST {"event": event, "hold": ms}    → {"ok": bool, "message": string}
 *   POST {"req": [NOTHING], "poll": true, "event": …, "hold": ms} → both (a post on a poll)
 *   GET, Accept: application/nostr+json  → the relay's NIP-11 document
 *
 * A filter's list of 32-byte hex values (ids, authors, #e, #p) may come
 * packed, {"hex32": base64url of the values}, where it would not fit one
 * request written out; the gateway unpacks it (packFilters).
 *
 * One size each way (review-dec findings 3 and 8): every request is padded to
 * NOSTR_REQUEST_BYTES (the gateway's pinned request size; it refuses any
 * other); every answer to a read to NOSTR_ANSWER_BYTES, every answer to a
 * poll to NOSTR_POLL_ANSWER_BYTES, so a post looks like a read and a video
 * with 40 comments like one with none.
 *
 * Posts are held (finding 4): the gateway sends a post to the relay a random
 * time after it came, chosen here (holdRange: one to eight poll intervals),
 * so the moment a note appears on the relay does not point at the request
 * that brought it. And a post never has a request of its own: it goes on
 * its relay's next poll slot, which then asks NOTHING beside it, so the
 * gateway never sees the poster's key beside what a page reads (review-dec3
 * finding 2), and the slot looks like any other. Only on its own page's
 * poll: if the viewer moves on first, it is not sent (review-dec4 finding 2;
 * on the next page's slots, the gateway would line it up with that page's
 * reads), and the app keeps it with its page.
 *
 * Every answer comes a fixed time after its request (the gateway's
 * NOSTR_ANSWER_MS: review-dec4 finding 3), so how long a read took does not
 * tell how much matched.
 *
 * The page's poll (review-dec2 finding 2): from a page's start until the next
 * page, the pool asks one of its relays every NOSTR_POLL_MS, in turn
 * (round-robin), whatever the page: a subscription's filters if one is open,
 * else nothing (an id no event has). So every page polls the same way, with
 * or without a comment box, and a post rides on it. A slot may instead read
 * on where an answer left events out (review-dec3 findings 1 and 9); it is
 * one request of the same size either way.
 *
 * The gateway is not trusted: every event is checked here (its id, its
 * signature, and that it matches a filter asked), so it can withhold events,
 * as any relay can, but cannot forge or inject them.
 */
import { noEndSlashes } from '../lib/end-slashes.ts';
import { verifiedSymbol, verifyEvent } from 'nostr-tools/pure';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { RelayPool, authorsOf, lookupOf, matchFilter, newestVersions, type Filter, type NostrEvent, type QueryOptions, type QueryResult } from './nostr.ts';

/**
 * How often the page's poll asks (a seed-offer subscription while a video's
 * page is open; nothing, on other pages). The same for everyone, from the
 * moment the page starts: no per-viewer jitter or phase that would tell one
 * viewer's polls apart. 15 s: a seeder that starts selling a busy video is
 * seen within 15 s per relay asked in turn (it takes longer to copy the video).
 */
export const NOSTR_POLL_MS = 15_000;
/**
 * How long a gateway waits for the relay's OK to a held post, once its hold
 * is up (as RelayPool.query waits by default); with 6 s more, how long the
 * pool waits for any answer. (A read is answered at the gateway's fixed
 * answer time, NOSTR_ANSWER_MS, with what the relay sent by then.)
 */
export const NOSTR_EOSE_MS = 4000;
/**
 * Every request to a Nostr gateway, a read, a post or NIP-11, is exactly this
 * many bytes of Binary HTTP (8247 encapsulated), so the OHTTP relay cannot
 * tell a post from a read by its size. It fits a full comment: up to 2000
 * characters (the comment form's limit) in any script, at most 6000 bytes of
 * UTF-8, with the event's tags and signature (postTooLarge checks before
 * mining). Bigger filters are packed, then split over several requests
 * (fitRequests).
 */
export const NOSTR_REQUEST_BYTES = 8192;
/**
 * Every answer to a read is exactly this many bytes of Binary HTTP (65568
 * encapsulated), however many events matched: events that do not fit are
 * left out (newest kept) and the answer says `more`; the next page (from
 * after the last event: `until` and `after`) is asked for only where the
 * viewer asks, where the answer is the same for everyone (a listing), in a
 * subscription's first round (always FIRST_ROUND_READS reads), or on a poll
 * slot (one request either way).
 */
export const NOSTR_ANSWER_BYTES = 65536;
/** Room for an answer's JSON: the rest is Binary HTTP framing, the status and the content type. */
export const ANSWER_ROOM = NOSTR_ANSWER_BYTES - 256;
/**
 * Every answer to a poll is exactly this many bytes of Binary HTTP (8224
 * encapsulated): the newest events that fit. Polls are most of what reading
 * costs (one every NOSTR_POLL_MS for as long as a page is open); a
 * subscription's first round is a full read, so its polls need bring only
 * what is new, and where that is more than one answer holds, the next slot
 * reads on. A relay's NIP-11 document comes in this size too when it
 * fits (the same for everyone: it depends on the relay alone).
 */
export const NOSTR_POLL_ANSWER_BYTES = 8192;
export const POLL_ROOM = NOSTR_POLL_ANSWER_BYTES - 256;
/**
 * How many reads a subscription's first round sends to each relay: exactly
 * this many, whatever the filters match (review-dec3 finding 1). A page
 * beyond the first goes as the one before is answered; when there is no more
 * to read, a read of NOTHING goes in its place, so how many requests a video
 * page sends does not tell how many offers its video has (anyone can post
 * offers: a flood on one video would name its viewers). What the first round
 * leaves is read on that relay's later poll slots, a page a slot.
 */
export const FIRST_ROUND_READS = 2;
/** What the page's poll asks when no subscription is open: an id no event has. */
export const NOTHING: Filter = { ids: ['0'.repeat(64)], limit: 1 };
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
    return `${u.protocol}//${u.host}${noEndSlashes(u.pathname)}${u.search}`;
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
 * mined (the largest id, signature, time and nonce tag it could get), beside
 * a poll that asks nothing else (what a post rides on), or undefined if it
 * fits. For the comment form,
 * before mining.
 */
export function postTooLarge(t: { kind: number; tags: string[][]; content: string }, relays: string[]): string | undefined {
  const worst = { id: '0'.repeat(64), pubkey: '0'.repeat(64), created_at: 9_999_999_999, kind: t.kind, tags: [...t.tags, ['nonce', '9'.repeat(20), '255']], content: t.content, sig: '0'.repeat(128) };
  const n = bytes(JSON.stringify({ req: [NOTHING], poll: true, event: worst, hold: MAX_HOLD_MS }));
  const room = Math.min(...relays.map(requestRoom));
  return n > room ? `too long by ${n - room} bytes: every request to a relay is one size (${NOSTR_REQUEST_BYTES} bytes), so nobody can tell a post from a read` : undefined;
}

/** Filter lists of 32-byte values written in hex, which a request may carry packed. */
const PACKABLE = ['ids', 'authors', '#e', '#p'];
const HEX32 = /^[0-9a-f]{64}$/;
const b64url = (b: Uint8Array) => btoa(Array.from(b, (c) => String.fromCharCode(c)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

/**
 * The filters with their lists of 32-byte hex values (ids, authors, #e, #p)
 * packed: {"hex32": base64url of the values}, 43 characters a value where
 * written out each takes 67. One request then holds about 180 authors in
 * place of 118: the authors of a page's comments, however busy (review-dec2
 * finding 16). Only the gateway reads them (unpackFilter); used only where
 * the filters would not fit one request written out.
 */
export function packFilters(filters: Filter[]): Filter[] {
  return filters.map((f) => {
    const out: Record<string, unknown> = { ...f };
    for (const k of PACKABLE) {
      const v = out[k];
      if (Array.isArray(v) && v.length > 1 && v.every((x) => typeof x === 'string' && HEX32.test(x))) out[k] = { hex32: b64url(hexToBytes(v.join(''))) };
    }
    return out as Filter;
  });
}

/** A filter as packFilters left it, written out again; undefined if a packed list is malformed. */
export function unpackFilter(f: Record<string, unknown>): Record<string, unknown> | undefined {
  const out = { ...f };
  for (const k of PACKABLE) {
    const v = out[k];
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const s = (v as { hex32?: unknown }).hex32;
    if (typeof s !== 'string' || !/^[A-Za-z0-9_-]+$/.test(s)) return undefined;
    let b: Uint8Array;
    try {
      b = unb64url(s);
    } catch {
      return undefined;
    }
    if (!b.length || b.length % 32) return undefined;
    out[k] = Array.from({ length: b.length / 32 }, (_, i) => bytesToHex(b.subarray(i * 32, i * 32 + 32)));
  }
  return out;
}

/**
 * Filters spread over as few requests as fit one request size each: written
 * out if they fit, else packed (packFilters), else by filter, then a filter's
 * longest list (authors, ids, a tag) in halves. How many requests depends on
 * the filters alone (the page asked for), not on anything this device
 * remembers. The groups are as sent (packed where that was needed).
 */
export function fitRequests(filters: Filter[], room: number): Filter[][] {
  const fits = (g: Filter[]) => bytes(JSON.stringify({ req: g })) <= room;
  if (filters.length <= MAX_FILTERS) {
    if (fits(filters)) return [filters];
    const packed = packFilters(filters);
    if (fits(packed)) return [packed];
  }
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

/**
 * The authors a page looks up (profiles): each once, in the page's order,
 * at most PAGE_AUTHORS (what one request holds, packed), sorted. So a page's
 * lookup is one request however many people commented on it (review-dec2
 * finding 16); past that, the first ones (the newest comments') are asked for.
 */
export const PAGE_AUTHORS = 176;
export const pageAuthors = (pubkeys: string[]) => [...new Set(pubkeys)].slice(0, PAGE_AUTHORS).sort();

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
 * How a relay is reached: through the OHTTP relay (`reason`: how its key
 * came, if not pinned); over WebSocket (it then sees the address: only where
 * the viewer chose OHTTP "Preferred" and the relay has no gateway); or not
 * at all, and why.
 */
export type RelayRoute = { via: 'ohttp'; reason?: string } | { via: 'websocket'; reason: string } | { via: 'none'; reason: string };

export interface ObliviousOptions {
  /** Sends one request through the OHTTP relay, encrypted to the gateway that serves the relay's URL (OhttpClient.fetch). */
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /**
   * While `fetch` is encrypting and sending a request, or reading and
   * decrypting an answer, a promise that resolves once it is not
   * (OhttpClient.idle): checks wait for it (CHECK_SLICE_MS).
   */
  idle?: () => Promise<void> | undefined;
  /**
   * Checks events off this thread (checkedEvent for each, in order; the
   * app's is a Web Worker, web/tube/check-client.ts). Without it, or if it
   * rejects, they are checked here, in slices, when the pool is quiet; but
   * not for ever, and a slice then can delay a request by a few ms.
   * `waited`: of a read the page waits for (QueryOptions).
   */
  check?: (events: unknown[], waited: boolean) => Promise<(NostrEvent | undefined)[]>;
  /** How each relay is reached (default: through the OHTTP relay). */
  route?: (relay: string) => Promise<RelayRoute>;
  /** Told how each relay is reached, each time it is used. */
  onRoute?: (relay: string, route: RelayRoute) => void;
  /** TESTS: poll interval (default NOSTR_POLL_MS). */
  pollMs?: number;
  /** TESTS: how long the gateway holds a post, [shortest, longest] ms (default holdRange(pollMs)). */
  hold?: [number, number];
  /** TESTS: told of each request as it is sent (what it is, and for a poll its place in the page's schedule). */
  onSent?: (sent: PoolSent) => void;
}

/**
 * A request the pool sent, as onSent tells it. A poll's `slot` is its place
 * in the schedule of its anchor (the page's start, or its last read or
 * subscription: `anchoredAt`, performance.now()), and `planned` its planned
 * time from the anchor, slot × pollMs, and `page` what it read on (a scan
 * from the newest, or what a first round left), if it did; `sentAt` is when
 * it went. `body` is
 * the request's JSON (empty for a NIP-11 read; one read again on a poll
 * slot has that slot's place too).
 */
export type PoolSent = { url: string; body: string; sentAt: number } & (
  | { kind: 'poll'; slot: number; planned: number; anchoredAt: number; page?: 'top' | 'deep' }
  | { kind: 'read' }
  | ({ kind: 'info' } & Partial<Slot>)
  | { kind: 'alone' }
);

/** A poll's place in its anchor's schedule. */
type Slot = { slot: number; planned: number; anchoredAt: number };

/** A post waiting for its relay's next poll slot. */
type Post = { ev: NostrEvent; hold: number; done: (r: { ok: boolean; message: string }) => void };

type Answer = Record<string, unknown>;
/**
 * Where the next page starts: of the answers that left events out, the
 * newest last event (in the gateway's order: newest first, then by id), so no
 * request's page skips any. Undefined if none left any out.
 */
function cursorOf(answers: PromiseSettledResult<Answer>[]): [number, string] | undefined {
  let best: [number, string] | undefined;
  for (const a of answers) {
    if (a.status !== 'fulfilled' || a.value.more !== true || !Array.isArray(a.value.events)) continue;
    const last = a.value.events[a.value.events.length - 1] as { created_at?: unknown; id?: unknown } | undefined;
    if (!last || !Number.isSafeInteger(last.created_at) || typeof last.id !== 'string' || !/^[0-9a-f]{64}$/.test(last.id)) continue;
    const c: [number, string] = [last.created_at as number, last.id];
    if (!best || c[0] > best[0] || (c[0] === best[0] && c[1] < best[1])) best = c;
  }
  return best;
}

/** What these answers say before any of their events is checked: whether any was answered, `more`, their events as they came. */
function unchecked(answers: PromiseSettledResult<Answer>[]): { answered: boolean; more: boolean; events: unknown[] } {
  const ok = answers.flatMap((a) => (a.status === 'fulfilled' && Array.isArray(a.value.events) ? [a.value] : []));
  return { answered: ok.length > 0, more: ok.some((a) => a.more === true), events: ok.flatMap((a) => a.events as unknown[]) };
}

/**
 * Whether some of these answers brought nothing because its relay was not
 * done in time (or none came): there may be more where it was asked, so it
 * is no end of a list (review 2026-12-24 round 5).
 */
const unfinished = (answers: PromiseSettledResult<Answer>[]) => answers.some((a) => a.status === 'rejected' || (a.value.eose !== true && !(Array.isArray(a.value.events) && a.value.events.length)));

/**
 * The gateway's clock in these answers: a scan's frontier goes no further.
 * Events dated ahead, free to post, would else put it in the future, and
 * nothing newer than now would ever be read past a dozen of them (round 5).
 */
function nowOf(answers: PromiseSettledResult<Answer>[]): number {
  const all = answers.flatMap((a) => (a.status === 'fulfilled' && Number.isSafeInteger(a.value.now) ? [a.value.now as number] : []));
  return all.length ? Math.max(...all) : Infinity;
}

/**
 * The newest second among these events, as they came, that match these
 * filters (newestOf, before any check): where the next polls start. A relay
 * can put anything here, as it can sign anything from a fresh key.
 */
function newestUnchecked(events: unknown[], filters: Filter[]): number | undefined {
  let t: number | undefined;
  for (const x of events) {
    const e = (x && typeof x === 'object' ? x : {}) as Partial<NostrEvent>;
    if (typeof e.id !== 'string' || typeof e.pubkey !== 'string' || typeof e.content !== 'string' || !Number.isSafeInteger(e.kind) || !Number.isSafeInteger(e.created_at)) continue;
    if (!Array.isArray(e.tags) || !e.tags.every((g) => Array.isArray(g) && g.every((v) => typeof v === 'string'))) continue;
    if ((t === undefined || e.created_at! > t) && filters.some((f) => matchFilter(f, e as NostrEvent))) t = e.created_at!;
  }
  return t;
}

/**
 * Each relay's first answer to a query, as it came, for its onAuthors lookup
 * (QueryOptions): called once, when every relay's is in (or the relay was not
 * read, or failed), with the authors in them all; `in` resolves, for every
 * relay, once that lookup has been answered (or failed). So nothing is
 * checked until then, and the lookup leaves the same time after the answers
 * whatever they hold (review-dec4 cross-check: checked first, it left later
 * the more there were to check).
 */
function firstAnswers(urls: string[], onAuthors: NonNullable<QueryOptions['onAuthors']>) {
  const waiting = new Set(urls);
  const events: unknown[] = [];
  let release!: () => void;
  const done = new Promise<void>((r) => (release = r));
  const all = () => void lookupOf(onAuthors, authorsOf(events)).then(release);
  if (!waiting.size) all();
  return {
    done,
    in(url: string, got: unknown[]): Promise<void> {
      if (waiting.delete(url)) {
        events.push(...got);
        if (!waiting.size) all();
      }
      return done;
    },
  };
}

/**
 * A post's answer when its page closed, or the viewer moved on to another,
 * before its relay's next poll slot: it is not sent, and the app keeps it
 * with its own page (review-dec4 finding 2). Every such answer starts "not
 * sent:" (notSent).
 */
const NOT_SENT = 'not sent: the page closed before its next poll of this relay';
const NOT_SENT_MOVED = 'not sent: you left the page before its next poll of this relay';
/** Whether a post's answer says it never left this device (so its draft is kept). */
export const notSent = (message: string) => message.startsWith('not sent:');
/** How many times a page reads a relay's NIP-11 document again, on its poll slots, after its first read failed (review-dec4 finding 8). */
export const INFO_RETRIES = 1;

/** A timer that does not keep Node running (a page's poll ends with its page). */
const unref = <T>(t: T): T => ((t as { unref?: () => void }).unref?.(), t);

/** How many checked events a pool keeps, so as not to check them again. */
const VERIFIED_KEPT = 5000;
/**
 * Checking (signatures, the bulk of what a page's reads cost here) goes in
 * slices of at most CHECK_SLICE_MS, each only while none of the pool's reads
 * is on its way (from its route's lookup to its answer, read), no poll is
 * being started or due within CHECK_GUARD_MS, and nothing is being
 * encrypted or decrypted (ObliviousRelayPool quiet). So nothing is checked
 * between an answer and a request it brings (a next page, a lookup), nor
 * while a poll is due: no request leaves later for a page with more to check
 * (review-dec4 follow-up: a first round's second read reached the OHTTP
 * relay a median 30 ms after the first one's answer for a flooded video,
 * 2 ms for a quiet one).
 */
const CHECK_SLICE_MS = 5;
const CHECK_GUARD_MS = 25;
/**
 * How long one of the pool's requests holds up the checks: well past the
 * gateway's fixed answer time and a slow line's. A relay that hangs would
 * else hold back what the others answered until it times out, 10 s for each
 * read (review 2026-12-24 round 5). READ_WAIT_MS: the most one read's checks
 * wait in all, whatever keeps the pool from being quiet.
 */
const HOLD_CHECKS_MS = 2000;
const READ_WAIT_MS = 5000;
/** How often a scan asks again for a page its relay did not answer in time, before it starts over from the newest. */
const PAGE_TRIES = 3;
const postResult = (out: Answer) => ({ ok: out.ok === true, message: String(out.message ?? '').slice(0, 300) });

/** An open subscription: its filters, and what it has passed on. */
/** Where a page starts: after this event (created_at, id) in the gateway's order. */
type Cursor = [number, string];
/**
 * An open subscription: its filters, and by relay where its paging goes on,
 * on that relay's poll slots. `top`: a scan from the newest down to
 * `frontier`, the newest second the last whole scan (or the first round)
 * covered, through new events too many for one poll's answer; `scanTop`, the
 * newest second this scan started from. `deep`: what its first round left.
 */
type Sub = {
  filters: Filter[];
  deliver: (ev: NostrEvent, relay: string) => void;
  live: Map<string, () => void>;
  top: Map<string, Cursor>;
  frontier: Map<string, number>;
  scanTop: Map<string, number>;
  deep: Map<string, Cursor>;
  /** By relay: how often the scan's page under way was not answered in time. */
  tries: Map<string, number>;
};
/** A scan's newest second, no later than the gateway's clock (nowOf). */
const capped = (t: number | undefined, answers: PromiseSettledResult<Answer>[]) => (t === undefined ? undefined : Math.min(t, nowOf(answers)));
/** The newest second among these events that match these filters, if any. */
const newestOf = (events: NostrEvent[], filters: Filter[]) => events.filter((e) => filters.some((f) => matchFilter(f, e))).reduce<number | undefined>((t, e) => (t === undefined || e.created_at > t ? e.created_at : t), undefined);

/**
 * A RelayPool whose relays are reached through OHTTP gateways: the same
 * query, subscribe and publish, with no WebSocket from the viewer to any
 * relay reached that way.
 *
 * The page's poll: from the page's start (newPage, or the first read) the
 * pool asks one relay every pollMs, the relays in turn, until the next page
 * or close: the open subscriptions' filters, or NOTHING. Its rhythm starts
 * again with each read and each subscription (moments the page's requests
 * show anyway), so nothing of an earlier page's carries on. Posts are held
 * at the gateway, and go on their relay's next poll slot, beside NOTHING:
 * never in a request of their own, never beside a read, never on another
 * page's poll.
 */
export class ObliviousRelayPool extends RelayPool {
  /** Relays reached over WebSocket (route 'websocket'), one plain pool each. */
  private readonly viaSocket = new Map<string, RelayPool>();
  private readonly subs = new Set<Sub>();
  /** Posts waiting for their relay's next poll slot, by relay (never kept from one page to the next). */
  private readonly riding = new Map<string, Post[]>();
  /** Events checked here, by id (the oldest dropped past VERIFIED_KEPT). */
  private readonly verified = new Map<string, NostrEvent>();
  private timer?: ReturnType<typeof setTimeout>;
  /** Anchors asked for: only the latest sets the rhythm. */
  private anchors = 0;
  /** The rhythm's anchor (performance.now()) and the slot of the poll planned next. */
  private start = 0;
  private slot = 0;
  private ticking = false;
  /** The pool's reads on their way (from their route's lookup to their answer, read), polls being started, and checks waiting for none. */
  private outstanding = 0;
  private waiting: (() => void)[] = [];
  /** When the next poll is due (performance.now()), if one is planned. */
  private dueAt = Infinity;
  /** The relay the next poll asks (round-robin, from the first at each page). */
  private turn = 0;
  /** Whether this page has read the relays' NIP-11 documents. */
  private infoRead = false;
  /** Relays whose NIP-11 read failed: their next poll slot reads it, INFO_RETRIES times a page at most. */
  private readonly infoMissing = new Set<string>();
  private readonly infoRetried = new Map<string, number>();
  /** Relays whose last paging slot read what a first round left: their next looks for new events (this page's). */
  private readonly deepTurn = new Set<string>();
  /** Pages begun (newPage): a poll slot belongs to the page it was planned in. */
  private page = 0;
  private pageId: object = {};
  private closed = false;

  constructor(
    urls: string[],
    private readonly o: ObliviousOptions,
  ) {
    super(urls);
  }

  private get pollMs() {
    return this.o.pollMs ?? NOSTR_POLL_MS;
  }

  private async routeOf(url: string): Promise<RelayRoute> {
    // (On its way: what follows a route's lookup is a request, and nothing is checked before it is sent.)
    const free = this.hold();
    try {
      const r = this.o.route ? await this.o.route(url).catch((e: Error) => ({ via: 'none' as const, reason: e.message })) : ({ via: 'ohttp' } as const);
      this.o.onRoute?.(url, r);
      if (r.via === 'none') this.status.set(url, 'not contacted');
      return r;
    } finally {
      free();
    }
  }

  /** Something on its way that checks wait for, until the returned function is called, or HOLD_CHECKS_MS. */
  private hold(): () => void {
    this.outstanding++;
    let held = true;
    const free = () => {
      if (!held) return;
      held = false;
      clearTimeout(timer);
      this.landed();
    };
    const timer = setTimeout(free, HOLD_CHECKS_MS);
    return free;
  }

  /** One of the pool's requests (or route lookups) is done: if none is left on its way, checking may go on. */
  private landed() {
    if (--this.outstanding > 0) return;
    for (const go of this.waiting.splice(0)) go();
  }

  /**
   * Until checking may go on (CHECK_SLICE_MS): none of the pool's reads on
   * its way (from its route's lookup to its answer, read: an answer brings
   * the next page, a lookup), no poll or NIP-11 read being started, nothing
   * being encrypted or decrypted (`idle`), no poll due within
   * CHECK_GUARD_MS. What an answer brings is started in the same turn of the
   * event loop, so it is under way before this looks. Past `until`
   * (performance.now()) it waits no longer, but for a poll that is due.
   */
  private async quiet(until: number): Promise<void> {
    const atMost = async (p: Promise<void>) => {
      let timer: ReturnType<typeof setTimeout>;
      await Promise.race([p, new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, until - performance.now()))))]);
      clearTimeout(timer!);
    };
    for (;;) {
      await new Promise((r) => setTimeout(r, 0));
      if (this.closed) return;
      const late = performance.now() >= until;
      if (this.outstanding > 0 && !late) {
        await atMost(new Promise<void>((r) => this.waiting.push(r)));
        continue;
      }
      const busy = late ? undefined : this.o.idle?.();
      if (busy) {
        await atMost(busy);
        continue;
      }
      const due = this.dueAt - performance.now();
      if (due < CHECK_GUARD_MS && due > -1000) {
        await new Promise((r) => setTimeout(r, Math.max(1, Math.ceil(due) + 1)));
        continue;
      }
      return;
    }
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
    const [lo, hi] = this.o.hold ?? holdRange(this.pollMs);
    const r = crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32;
    return Math.max(0, Math.min(MAX_HOLD_MS, Math.round(lo + r * (hi - lo))));
  }

  /** One request through the gateway: the JSON answer. Refused here if it would not fit the one request size. */
  private async exchange(url: string, body: Answer, sent: { kind: 'read' | 'alone' } | ({ kind: 'poll'; page?: 'top' | 'deep' } & Slot), timeoutMs = NOSTR_EOSE_MS + 6000): Promise<Answer> {
    const text = JSON.stringify(body);
    if (bytes(text) > requestRoom(url)) throw new Error(`larger than one request (${NOSTR_REQUEST_BYTES} bytes): not sent`);
    // (A read's answer brings more requests: on its way until read. A poll's brings none: its slot counts it until sent.)
    const counted = sent.kind !== 'poll';
    const free = counted ? this.hold() : undefined;
    try {
      this.o.onSent?.({ ...sent, url, body: text, sentAt: performance.now() });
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
    } finally {
      free?.();
    }
  }

  /**
   * An event as checked here (checkedEvent): one already checked is taken
   * from this pool's own copy, by id, whatever the gateway sent with that id
   * (so a poll's events, mostly the same each time, are not checked again).
   */
  private checked(x: unknown): NostrEvent | undefined {
    const id = x && typeof x === 'object' ? (x as { id?: unknown }).id : undefined;
    const known = typeof id === 'string' ? this.verified.get(id) : undefined;
    return known ?? this.keep(checkedEvent(x));
  }

  /** Events checked off this thread (ObliviousOptions.check), as `checked` would have them; undefined if they cannot be. */
  private async checkedAway(events: unknown[], waited: boolean): Promise<(NostrEvent | undefined)[] | undefined> {
    if (!this.o.check) return undefined;
    const known = events.map((x) => {
      const id = (x as { id?: unknown } | null)?.id;
      return typeof id === 'string' ? this.verified.get(id) : undefined;
    });
    const rest = events.filter((_, i) => !known[i]);
    if (!rest.length) return known;
    const got = await this.o.check(rest, waited).catch(() => undefined);
    if (got?.length !== rest.length) return undefined;
    let k = 0;
    return known.map((ev) => {
      if (ev) return ev;
      const good = got[k++];
      // (nostr-tools' own mark of a checked event, which does not come back from another thread: without it, whoever
      // checks it again here, as NetworkPrivacy.learn does, would do all the work on this thread after all.)
      if (good) good[verifiedSymbol] = true;
      return this.keep(good);
    });
  }

  /** Kept, if it checked, so as not to be checked again. */
  private keep(ev: NostrEvent | undefined): NostrEvent | undefined {
    if (ev) {
      if (this.verified.size >= VERIFIED_KEPT) this.verified.delete(this.verified.keys().next().value!);
      this.verified.set(ev.id, ev);
    }
    return ev;
  }

  /**
   * One relay's stored events for these filters, through its gateway, in as
   * few requests as fit (all at once): the answers as they came. `slot`: a
   * poll, in that place of the page's schedule, with the smaller answer.
   * `after`: from after that event (the next page). `post`: a post, beside
   * NOTHING on a poll (tick): a post never goes beside a read, which would
   * tie its key to what the page reads (review-dec3 finding 2).
   */
  private async request(url: string, filters: Filter[], o: { slot?: Slot; after?: Cursor; post?: Post; page?: 'top' | 'deep' } = {}): Promise<PromiseSettledResult<Answer>[]> {
    const poll = !!o.slot;
    const mark = { ...(poll ? { poll } : {}), ...(o.after ? { after: o.after } : {}) };
    const groups = fitRequests(filters, requestRoom(url) - (bytes(JSON.stringify({ req: [], ...mark })) - bytes(JSON.stringify({ req: [] }))));
    const post = o.post;
    const bodies: Answer[] = groups.map((g, i) => ({ req: g, ...mark, ...(post && i === 0 ? { event: post.ev, hold: post.hold } : {}) }));
    const answers = await Promise.allSettled(bodies.map((b) => this.exchange(url, b, o.slot ? { kind: 'poll', ...o.slot, ...(o.page ? { page: o.page } : {}) } : { kind: 'read' })));
    if (post) {
      const a = answers[0]!;
      post.done(a.status === 'fulfilled' ? postResult(a.value) : { ok: false, message: (a.reason as Error).message });
    }
    return answers;
  }

  /**
   * The events in these answers that check and match a filter asked, `more`
   * and the first error. Throws if none was answered. Checked in slices, each
   * when the pool is quiet (no request on its way, no poll due), so a page's
   * 100-odd signatures, which take a while on a phone, never hold up a
   * request (review-dec4 follow-up).
   */
  private async read(url: string, answers: PromiseSettledResult<Answer>[], filters: Filter[], waited = false): Promise<{ events: NostrEvent[]; more: boolean; error?: string }> {
    const events = new Map<string, NostrEvent>();
    const errors: string[] = [];
    let more = false;
    let answered = 0;
    let slice = 0;
    const until = performance.now() + READ_WAIT_MS;
    for (const a of answers) {
      if (a.status === 'rejected') {
        errors.push((a.reason as Error).message);
        continue;
      }
      if (!Array.isArray(a.value.events)) {
        errors.push('the gateway answered something else');
        continue;
      }
      answered++;
      const away = await this.checkedAway(a.value.events, waited);
      for (const [i, x] of a.value.events.entries()) {
        if (performance.now() >= slice) {
          await this.quiet(until);
          slice = performance.now() + CHECK_SLICE_MS;
        }
        const ev = away ? away[i] : this.checked(x);
        // (NIP-50 search is applied after merging, as RelayPool does: relays that ignore it return everything.)
        if (!ev || events.has(ev.id) || !filters.some((f) => matchFilter({ ...f, search: undefined }, ev))) continue;
        events.set(ev.id, ev);
        this.onVerified?.(ev);
      }
      if (a.value.more === true) more = true;
      const error = typeof a.value.error === 'string' ? a.value.error.slice(0, 300) : a.value.eose === true ? undefined : 'timed out';
      if (error) errors.push(error);
    }
    if (!answered) throw new Error(errors[0] ?? 'no answer');
    // (The gateway answered, but could not reach the relay: as unreachable as a WebSocket that failed.)
    this.status.set(url, errors.length && !events.size ? 'failed' : 'via OHTTP');
    return { events: [...events.values()], more, error: errors[0] };
  }

  /** Reads of NOTHING, `n` requests at once: what a first round sends when it has no more to read. */
  private async nothing(url: string, n: number): Promise<PromiseSettledResult<Answer>[]> {
    return (await Promise.all(Array.from({ length: n }, () => this.request(url, [NOTHING])))).flat();
  }

  /**
   * One relay read a page at a time, at most `max` pages: the events, and
   * whether some were left out. Each next page starts exactly after the last
   * event of the one before (until its second, and `after` it in the
   * gateway's order), so paging gets past any number of events of one second
   * (whose times their signers choose). It is asked for as soon as an answer
   * comes, from the answer as it came (a gateway that lies about it can only
   * withhold, as it can anyway); the pages are checked once the last has
   * come, so no check holds up the next page's request (review-dec4
   * follow-up). `first`: has the first answer's events as they came, before
   * any is checked; checking waits for what it returns.
   */
  private async paged(url: string, filters: Filter[], max: number, first?: (events: unknown[]) => Promise<void>, waited = false): Promise<{ events: NostrEvent[]; more: boolean; error?: string }> {
    const pages: PromiseSettledResult<Answer>[][] = [];
    let lookup: Promise<void> | undefined;
    let next: Promise<PromiseSettledResult<Answer>[]> | undefined = this.request(url, filters);
    for (let page = 1; next; page++) {
      // (A later page whose request could not be made: what came before, and more to read.)
      const answers: PromiseSettledResult<Answer>[] | undefined = await next.catch((e: Error) => {
        if (page === 1) throw e;
        return undefined;
      });
      if (!answers) break;
      const after: Cursor | undefined = page < max ? cursorOf(answers) : undefined;
      next = after
        ? this.request(
            url,
            filters.map((f) => ({ ...f, until: after[0] })),
            { after },
          )
        : undefined;
      if (page === 1 && first) lookup = first(unchecked(answers).events);
      pages.push(answers);
    }
    await lookup;
    const byId = new Map<string, NostrEvent>();
    let error: string | undefined;
    for (const [i, answers] of pages.entries()) {
      // (A later page that was not answered: what came before, and more to read.)
      const got = await this.read(url, answers, filters, waited).catch((e: Error) => {
        if (!i) throw e;
        return { events: [] as NostrEvent[], more: true, error: e.message };
      });
      for (const e of got.events) if (!byId.has(e.id)) byId.set(e.id, e);
      error = got.error ?? error;
      if (!got.more) return { events: [...byId.values()], more: false, error };
    }
    return { events: [...byId.values()], more: true, error };
  }

  /**
   * (Re)start the page's poll: one every pollMs from when the relays' routes
   * are settled (a gateway key's first check, once a session), which is when
   * the requests that start it go out. Until then, the rhythm before goes on.
   */
  private anchor() {
    if (this.closed) return;
    const at = ++this.anchors;
    void Promise.all(this.urls.map((u) => this.routeOf(u).catch(() => undefined))).then(() => {
      if (this.closed || at !== this.anchors) return;
      clearTimeout(this.timer);
      this.dueAt = Infinity;
      this.start = performance.now();
      this.slot = 0;
      this.plan();
    });
  }

  /**
   * The next poll, at a time fixed from the anchor: start + slot × pollMs,
   * the first such time not yet past. (A timer that fires late does not move
   * the rest, as setInterval's would; one too late for its slot, on a busy
   * device, skips to the next rather than catching up in a burst. Nor does
   * one go early: a timer set from a stale clock waits out the rest.)
   */
  private plan() {
    const start = this.start;
    const page = this.page;
    this.slot = Math.max(this.slot + 1, Math.floor((performance.now() - start) / this.pollMs) + 1);
    const slot = this.slot;
    const planned = slot * this.pollMs;
    this.dueAt = start + planned;
    const fire = () => {
      if (this.closed || page !== this.page) return;
      const left = start + planned - performance.now();
      if (left > 0) return void (this.timer = unref(setTimeout(fire, Math.ceil(left))));
      this.plan();
      void this.tick({ slot, planned, anchoredAt: start }, page);
    };
    this.timer = unref(setTimeout(fire, Math.max(0, Math.ceil(start + planned - performance.now()))));
  }

  /**
   * The relays' NIP-11 documents (their proof-of-work asks), once a page,
   * with its first requests, through the gateways: the page's fetch keeps
   * them (OhttpClient), so a post's ask (pow-client.ts relayPow) is answered
   * without a request of its own, off the poll's rhythm (review-dec2 finding 3).
   */
  private readInfo() {
    if (this.infoRead || this.closed) return;
    this.infoRead = true;
    for (const url of this.urls)
      void this.routeOf(url)
        .then((r) => (r.via === 'ohttp' ? this.info(url) : undefined))
        .catch(() => undefined);
  }

  /**
   * One relay's NIP-11 document, read through its gateway and kept by the
   * page's fetch. If the read fails, that relay's next poll slot reads it
   * again, once (INFO_RETRIES; a relay may serve none), and meanwhile a
   * post's ask has the last one read (OhttpClient), or waits for that read
   * rather than ask on its own, off the poll's rhythm.
   */
  private async info(url: string, slot?: Slot): Promise<void> {
    if (this.closed) return;
    const page = this.page;
    // (Being started until fetch has it: nothing follows its answer but this page's flags.)
    const free = this.hold();
    let answer: Promise<Response>;
    try {
      this.o.onSent?.({ kind: 'info', ...slot, url, body: '', sentAt: performance.now() });
      answer = this.o.fetch(relayHttpUrl(url), { headers: { Accept: 'application/nostr+json' }, cache: 'reload', credentials: 'omit', signal: AbortSignal.timeout(NOSTR_EOSE_MS + 6000) });
    } finally {
      free();
    }
    try {
      const res = await answer;
      await res.arrayBuffer();
      if (!res.ok) throw new Error(`the gateway answered ${res.status}`);
      if (page === this.page) this.infoMissing.delete(url);
    } catch {
      if (page === this.page) this.infoMissing.add(url); // (an earlier page's read is that page's)
    }
  }

  /**
   * A new page: the poll's rhythm and turn start again, and the relays'
   * NIP-11 documents are read with the page's first requests. (The app calls
   * it as it routes; a page that reads nothing polls all the same.) Nothing
   * of the page before carries on (review-dec4 findings 2 and 9): its poll
   * stops now, its posts still waiting are not sent (on this page's poll
   * slots, the gateway would see them beside this page's reads; the app
   * keeps them with their own page), and what its slots were doing (reading
   * on, reading NIP-11 again) is forgotten.
   */
  override newPage() {
    if (this.closed) return;
    this.page++;
    this.pageId = {};
    clearTimeout(this.timer);
    this.timer = undefined;
    this.dueAt = Infinity;
    for (const posts of this.riding.values()) for (const p of posts) p.done({ ok: false, message: NOT_SENT_MOVED });
    this.riding.clear();
    this.deepTurn.clear();
    this.infoMissing.clear();
    this.infoRetried.clear();
    this.turn = 0;
    this.infoRead = false;
    this.anchor();
    this.readInfo();
  }

  /** This page, for publish: taken when the viewer acts, before anything is awaited. */
  override pageToken(): object {
    return this.pageId;
  }

  /** The next relay reached through OHTTP, in turn. */
  private async nextRelay(): Promise<string | undefined> {
    const n = this.urls.length;
    for (let i = 0; i < n; i++) {
      const at = (this.turn + i) % n;
      const url = this.urls[at]!;
      if ((await this.routeOf(url)).via !== 'ohttp') continue;
      this.turn = (at + 1) % n;
      return url;
    }
    return undefined;
  }

  /**
   * One poll: one relay (in turn), one request in the smaller answer, the
   * same size and on the same schedule whatever it asks. What it asks, first
   * that applies:
   * 1. a post waiting for this relay, beside NOTHING (review-dec3 finding 2);
   * 2. the relay's NIP-11 document, if the page's read of it failed
   *    (INFO_RETRIES times a page at most: then the relay is polled without);
   * 3. every other slot, the next page of what a first round left;
   * 4. the next page of a scan from the newest, down to the newest second
   *    the last whole scan covered (review-dec3 finding 9);
   * 5. the open subscriptions' filters, or NOTHING: the newest, a scan's
   *    first page. If it leaves out events not older than that second, the
   *    scan goes on at step 4.
   * Skipped if the last is still unanswered, or the page has changed since.
   */
  private async tick(slot: Slot, page: number) {
    if (this.ticking || this.closed) return;
    this.ticking = true;
    // What the slot read is checked once it is answered and the slot is free (so the next is due on time: review-dec4
    // follow-up); where the next slots read is set from the answer as it came.
    let relay: string | undefined;
    // (Being started from now until its request is with fetch: nothing is checked between the slot's time and that.)
    const free = this.hold();
    const sent = <T>(p: Promise<T>): Promise<T> => {
      free();
      return p;
    };
    const slotRead = async (): Promise<(() => Promise<void>) | undefined> => {
      const url = (relay = await this.nextRelay());
      if (!url || this.closed || page !== this.page) return undefined;
      const post = this.riding.get(url)?.shift();
      if (post) {
        const answers = await sent(this.request(url, [NOTHING], { slot, post }));
        return () => this.read(url, answers, [NOTHING]).then(() => undefined);
      }
      const retried = this.infoRetried.get(url) ?? 0;
      if (this.infoMissing.has(url) && retried < INFO_RETRIES) {
        this.infoRetried.set(url, retried + 1);
        await sent(this.info(url, slot));
        return undefined;
      }
      const subs = [...this.subs];
      const deep = this.deepTurn.delete(url) ? undefined : subs.find((s) => s.deep.has(url));
      if (deep) {
        this.deepTurn.add(url);
        return this.pageOn(url, slot, deep, 'deep', sent);
      }
      const top = subs.find((s) => s.top.has(url));
      if (top) return this.pageOn(url, slot, top, 'top', sent);
      const all = [...new Map(subs.flatMap((s) => s.filters).map((f) => [JSON.stringify(f), f])).values()];
      const filters = all.length ? all : [NOTHING];
      const answers = await sent(this.request(url, filters, { slot }));
      const raw = unchecked(answers);
      if (raw.answered) {
        const after = cursorOf(answers);
        for (const s of subs) {
          const frontier = s.frontier.get(url);
          if (frontier === undefined) continue; // (its first round is still under way: it brings these)
          const newest = capped(newestUnchecked(raw.events, s.filters), answers);
          // Left out events not older than the frontier: they may be new, so the next slot reads on, to the frontier.
          if (raw.more && after && after[0] >= frontier) {
            s.top.set(url, after);
            s.scanTop.set(url, Math.max(frontier, newest ?? frontier));
          } else if (newest !== undefined && !unfinished(answers)) s.frontier.set(url, Math.max(frontier, newest));
        }
      }
      return async () => {
        const got = await this.read(url, answers, filters);
        for (const ev of got.events) for (const s of subs) s.deliver(ev, url);
      };
    };
    let check: (() => Promise<void>) | undefined;
    try {
      check = await slotRead();
    } catch {
      /* (a filter too large for one request: nothing sent) */
    } finally {
      this.ticking = false;
      void sent(Promise.resolve());
    }
    if (check) await check().catch(() => void (relay && this.status.set(relay, 'failed')));
  }

  /**
   * A poll slot that reads on, for one subscription from its cursor on this
   * relay: `top`, a scan from the newest, until it is past the frontier (the
   * newest second the last whole scan covered: so events new since, of any
   * time after it, are all read, however they arrived); `deep`, through what
   * its first round left, to the end. (The gateway sees the cursor, as it
   * sees any page's: it can tell this slot follows one of its own answers.)
   * Where it reads next is set from the answer as it came; the check of what
   * it read is returned, to run once the slot is free.
   */
  private async pageOn(url: string, slot: Slot, sub: Sub, which: 'top' | 'deep', sent: <T>(p: Promise<T>) => Promise<T>): Promise<() => Promise<void>> {
    const at = sub[which].get(url)!;
    const answers = await sent(
      this.request(
        url,
        sub.filters.map((f) => ({ ...f, until: at[0] })),
        { slot, after: at, page: which },
      ),
    );
    const raw = unchecked(answers);
    if (unfinished(answers)) {
      // The same page next time. A scan's, PAGE_TRIES times: then it starts over from the newest, its frontier where it
      // was, or a page the relay is always slow to answer would keep new events from being looked for.
      const tries = (sub.tries.get(url) ?? 0) + 1;
      if (which === 'top' && tries >= PAGE_TRIES) sub.top.delete(url);
      if (which === 'top') sub.tries.set(url, tries >= PAGE_TRIES ? 0 : tries);
    } else if (raw.answered) {
      if (which === 'top') sub.tries.delete(url);
      const next = cursorOf(answers);
      const frontier = sub.frontier.get(url) ?? 0;
      if (raw.more && next && (which === 'deep' || next[0] >= frontier)) sub[which].set(url, next);
      else {
        sub[which].delete(url);
        if (which === 'top') sub.frontier.set(url, Math.max(frontier, sub.scanTop.get(url) ?? frontier));
      }
    }
    return async () => {
      const got = await this.read(url, answers, sub.filters);
      for (const ev of got.events) for (const s of this.subs) s.deliver(ev, url);
    };
  }

  /**
   * A subscription's first round on one relay: exactly FIRST_ROUND_READS
   * reads, each next one sent as the one before is answered, a read of
   * NOTHING once there is no more (review-dec3 finding 1). What is left
   * after them is read on this relay's later poll slots (`deep`).
   */
  private async firstRound(url: string, sub: Sub): Promise<void> {
    const reads: { answers: PromiseSettledResult<Answer>[]; real: boolean }[] = [];
    const from = (at?: Cursor) => (at ? this.request(url, sub.filters.map((f) => ({ ...f, until: at[0] })), { after: at }) : this.request(url, sub.filters));
    let next: Promise<PromiseSettledResult<Answer>[]> = from();
    let real = true;
    /** Where the read under way starts. */
    let at: Cursor | undefined;
    for (let page = 1; page <= FIRST_ROUND_READS; page++) {
      const answers: PromiseSettledResult<Answer>[] = await next;
      reads.push({ answers, real });
      // (A read its relay did not answer in time is asked again, by the next read or the poll slots: round 5.)
      const again: boolean = real && unfinished(answers);
      const after: Cursor | undefined = !real ? undefined : again ? at : cursorOf(answers);
      real = again || !!after;
      at = after;
      if (page < FIRST_ROUND_READS) next = real ? from(after) : this.nothing(url, Math.max(1, answers.length));
      else if (after && this.subs.has(sub)) sub.deep.set(url, after);
    }
    // Checked once the round's last read is answered: no check holds up its next read (review-dec4 follow-up).
    let failed: unknown;
    let read = 0;
    for (const r of reads) {
      if (!r.real) continue;
      const got = await this.read(url, r.answers, sub.filters).catch((e: Error) => void (failed = e));
      if (!got) continue;
      read++;
      // Polls look for what is newer than the newest second the first page brought.
      if (!sub.frontier.has(url) && !unfinished(r.answers)) sub.frontier.set(url, capped(newestOf(got.events, sub.filters), r.answers) ?? 0);
      for (const ev of got.events) sub.deliver(ev, url);
    }
    // (No page read whole: polls then scan from the newest down, all there is if need be.)
    if (!sub.frontier.has(url)) sub.frontier.set(url, 0);
    if (!read) throw failed;
  }

  /**
   * As RelayPool.query. An answer holds what fits one answer size (newest
   * first): `more` says some relay left events out. `pages` asks again for
   * older ones (from after the last) that many times at most: only for reads whose answer is
   * the same for everyone (a listing), as how many pages a read takes shows
   * how many events matched. The page's poll starts again from here.
   */
  override async query(filters: Filter[], timeoutMs = 4000, opts: QueryOptions = {}): Promise<QueryResult> {
    this.anchor();
    const byId = new Map<string, NostrEvent>();
    const seenOn = new Map<string, string[]>();
    const errors = new Map<string, string>();
    let more = false;
    const add = (ev: NostrEvent, url: string) => {
      if (!seenOn.get(ev.id)?.includes(url)) seenOn.set(ev.id, [...(seenOn.get(ev.id) ?? []), url]);
      byId.set(ev.id, ev);
    };
    const first = opts.onAuthors && firstAnswers(this.urls, opts.onAuthors);
    await Promise.all(
      this.urls.map(async (url) => {
        try {
          const r = await this.routeOf(url);
          if (r.via === 'none') return void errors.set(url, r.reason);
          if (r.via === 'websocket') {
            const got = await this.socketPool(url).query(filters, timeoutMs);
            for (const ev of got.events) add(ev, url);
            for (const [u, e] of got.errors) errors.set(u, e);
            const st = this.socketPool(url).status.get(url);
            if (st) this.status.set(url, st);
            return void (await first?.in(url, got.events));
          }
          try {
            const got = await this.paged(url, filters, opts.pages ?? 1, first && ((events) => first.in(url, events)), opts.waited);
            for (const ev of got.events) add(ev, url);
            if (got.error) errors.set(url, got.error);
            if (got.more) more = true;
          } catch (e) {
            this.status.set(url, 'failed');
            errors.set(url, (e as Error).message);
          }
        } finally {
          void first?.in(url, []); // (a relay not read, or that failed before its answer: nothing of it to wait for)
        }
      }),
    );
    if (first) await first.done;
    const events = [...byId.values()].filter((ev) => filters.some((f) => matchFilter(f, ev)));
    return { events: newestVersions(events).sort((a, b) => b.created_at - a.created_at), seenOn, errors, ...(more ? { more } : {}) };
  }

  /**
   * As RelayPool.publish, but held: the gateway sends the event to the relay
   * a random time later (holdRange), and answers at once ("held …"); a refusal
   * by the relay after that is not seen here (the gateway refuses at once a
   * post short of the relay's proof-of-work ask). It goes on the relay's next
   * poll slot, beside NOTHING (never beside a read: review-dec3 finding 2),
   * on this page's poll: if the page changes or closes first, it is not sent
   * (notSent; review-dec4 finding 2), never with another page's requests nor
   * in a request of its own. Only before this pool has read anything (no
   * page's poll yet) does it go alone, now. `page`: the page it was made on
   * (pageToken, taken before its proof of work was mined): a post ready only
   * once the viewer has moved on is not sent either (review 2026-12-24 round
   * 5: it went on the next page's poll, which names the next video).
   */
  override async publish(ev: NostrEvent, timeoutMs = 4000, page: object = this.pageId): Promise<Map<string, { ok: boolean; message: string }>> {
    const out = new Map<string, { ok: boolean; message: string }>();
    await Promise.all(
      this.urls.map(async (url) => {
        const r = await this.routeOf(url);
        if (r.via === 'none') return void out.set(url, { ok: false, message: r.reason });
        if (r.via === 'websocket') return void out.set(url, (await this.socketPool(url).publish(ev, timeoutMs)).get(url) ?? { ok: false, message: 'no answer' });
        const hold = this.holdMs();
        // (The page closed while its relay's route was looked up: alone, it would name its poster.)
        if (this.closed) return void out.set(url, { ok: false, message: NOT_SENT });
        if (page !== this.pageId) return void out.set(url, { ok: false, message: NOT_SENT_MOVED });
        if (this.anchors) {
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
      const got = postResult(await this.exchange(url, { event: p.ev, hold: p.hold }, { kind: 'alone' }, timeoutMs + 6000));
      this.status.set(url, 'via OHTTP');
      p.done(got);
      return got;
    } catch (e) {
      const got = { ok: false, message: (e as Error).message };
      p.done(got);
      return got;
    }
  }

  /**
   * Polling in place of a live subscription: a first round now (every relay,
   * exactly FIRST_ROUND_READS reads), then the page's poll asks for these
   * filters too, its rhythm started again from now, and reads on where an
   * answer left events out; each event is passed on once. (Relays reached over WebSocket get a live subscription.) Stopping it
   * leaves the page's poll asking for the rest, or NOTHING.
   */
  override subscribe(filters: Filter[], onEvent: (ev: NostrEvent, relay: string) => void): () => void {
    const seen = new Set<string>();
    const sub: Sub = {
      filters,
      live: new Map(),
      top: new Map(),
      frontier: new Map(),
      scanTop: new Map(),
      deep: new Map(),
      tries: new Map(),
      deliver: (ev, relay) => {
        if (!this.subs.has(sub) || seen.has(ev.id) || !filters.some((f) => matchFilter(f, ev))) return;
        seen.add(ev.id);
        onEvent(ev, relay);
      },
    };
    if (this.closed) return () => undefined;
    this.subs.add(sub);
    this.anchor();
    this.readInfo();
    void Promise.all(
      this.urls.map(async (url) => {
        const r = await this.routeOf(url);
        if (!this.subs.has(sub) || r.via === 'none') return;
        if (r.via === 'websocket') return void sub.live.set(url, this.socketPool(url).subscribe(filters, sub.deliver));
        await this.firstRound(url, sub).catch(() => this.status.set(url, 'failed'));
      }),
    );
    return () => {
      if (!this.subs.delete(sub)) return;
      for (const f of sub.live.values()) f();
    };
  }

  /** Stops the page's poll; posts still waiting are not sent (alone, they would name their poster). */
  override close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.dueAt = Infinity;
    for (const go of this.waiting.splice(0)) go(); // (checks waiting end: the pool is closed)
    for (const s of this.subs) for (const f of s.live.values()) f();
    this.subs.clear();
    for (const posts of this.riding.values()) for (const p of posts) p.done({ ok: false, message: NOT_SENT });
    this.riding.clear();
    for (const p of this.viaSocket.values()) p.close();
    this.viaSocket.clear();
  }
}
