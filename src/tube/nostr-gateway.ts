/**
 * An OHTTP gateway for Nostr relays (the client side: src/tube/nostr-ohttp.ts).
 * Relays speak only WebSocket, so the gateway translates: it takes a REQ (or
 * an EVENT) inside an OHTTP request, runs it against the relay over a
 * WebSocket of its own, collects events until the relay's end of stored
 * events (at most until the answer's time), and returns them in one answer of the one
 * answer size (NOSTR_ANSWER_BYTES; a poll's, NOSTR_POLL_ANSWER_BYTES: what
 * does not fit is left out, newest kept, and the answer says `more`).
 * Requests are all one size (NOSTR_REQUEST_BYTES, pinned with its keys; any
 * other is refused). Packed lists of ids and keys are unpacked. The
 * relay sees the gateway's address and a fresh connection per request with
 * no headers of the viewer's; the gateway sees the filters and the OHTTP
 * relay's address, never the viewer's.
 *
 * Every answer leaves a fixed time after its request came (answerMs,
 * NOSTR_ANSWER_MS by default: review-dec4 finding 3), whatever it holds: it
 * is made first (the relay asked, with a limit of what one answer can hold,
 * and its events written into the answer), then held until that time, and
 * only its bytes go after. So the OHTTP relay, which sees when a request
 * passes and when its answer comes back, cannot tell a video with a flood of
 * offers, or many comments, from a quiet one by how long the gateway took. A
 * relay slower than that is answered with what it sent in time (`eose`
 * false), never later.
 *
 * Posts are held: a post comes with the time to hold it, chosen by the
 * viewer's app (nostr-ohttp.ts holdRange), and the gateway answers at once
 * and sends it to the relay when that time is up, on a connection of its own.
 * So the moment it appears on the relay is not the moment the OHTTP relay
 * passed the request that brought it (review-dec finding 4). Held posts are
 * kept in memory: a restart loses them.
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
import { checkPow } from '../lib/pow.ts';
import { isFilter, matchFilter, type Filter, type NostrEvent } from './nostr.ts';
import { ANSWER_ROOM, MAX_FILTERS, MAX_HOLD_MS, NOSTR_ANSWER_BYTES, NOSTR_EOSE_MS, NOSTR_MEDIA, NOSTR_POLL_ANSWER_BYTES, NOSTR_REQUEST_BYTES, POLL_ROOM, checkedEvent, relayHttpUrl, relayKey, relayWsUrl, unpackFilter } from './nostr-ohttp.ts';

export interface NostrGatewayOptions {
  /** The relays it serves (ws:// or wss:// URLs, as viewers name them): inner requests naming any other are refused (403). */
  relays: string[];
  /**
   * Where the gateway reaches a relay, where that is not the URL viewers use:
   * beside its relay, over loopback (wss://relay.example → ws://127.0.0.1:7777).
   */
  connectTo?: Record<string, string>;
  /**
   * Every answer leaves this many milliseconds after its request came
   * (default NOSTR_ANSWER_MS), made before then: the relay is given what is
   * left of it, less a little to write the answer. Beside its relay (over
   * loopback) a relay's answer takes a few milliseconds; a gateway far from
   * its relay needs more (a fresh WebSocket per request: three round trips
   * and the query).
   */
  answerMs?: number;
  /** How long to wait for a held post's OK from the relay, once its hold is up (default NOSTR_EOSE_MS). */
  eoseMs?: number;
  /** Most events, and bytes of events, read from the relay for one request. */
  maxEvents?: number;
  maxBytes?: number;
  /** Most posts held at once (default 10 000): past that, posts are refused until some have gone. */
  maxHeld?: number;
  /** TESTS: told of each answer, in milliseconds from its request's arrival: when it was made, and when it left. */
  onAnswer?: (a: { made: number; left: number }) => void;
}

/**
 * How long after its request every answer leaves (answerMs): the cost, in a
 * page's time, of answers that do not tell how much they hold. A video page
 * waits for about two in a row before it plays (the video's key release,
 * after its creator's profile) and two for its comments (then their authors'
 * profiles), so it starts about half a second later than it would beside a
 * relay that answers at once.
 */
export const NOSTR_ANSWER_MS = 250;
/** Time kept, out of answerMs, to write the answer once the relay is done. */
const WRITE_MS = (answerMs: number) => Math.min(50, answerMs / 5);
/** How long the gateway keeps a relay's proof-of-work asks (its NIP-11 document) before reading them again. */
const ASKS_KEPT_MS = 10 * 60_000;
/** The smallest event, as an answer carries it (with its comma): no answer holds more events than its room over this. */
const MIN_EVENT_BYTES = Buffer.byteLength(JSON.stringify({ id: '0'.repeat(64), pubkey: '0'.repeat(64), created_at: 0, kind: 0, tags: [], content: '', sig: '0'.repeat(128) })) + 1;
/**
 * The most events one answer can hold (a read's: a poll's holds fewer): the
 * limit the gateway gives the relay, per filter (review-dec4 finding 3).
 * (Where an answer is cut, the second it is cut in must have come whole, or
 * a next page would skip what the relay left out of it: so a poll's
 * relay is given this too, well past what its answer holds.)
 */
export const ANSWER_CAP = Math.floor(ANSWER_ROOM / MIN_EVENT_BYTES);

/** Every answer NOSTR_ANSWER_BYTES (nostrServe keeps its answers within ANSWER_ROOM; above, powers of two, never reached). */
export const nostrPadding = (n: number) => (n <= NOSTR_ANSWER_BYTES ? NOSTR_ANSWER_BYTES : 2 ** Math.ceil(Math.log2(n)));
/** A poll's answer (and a NIP-11 document that fits): NOSTR_POLL_ANSWER_BYTES (kept within POLL_ROOM). */
export const nostrPollPadding = (n: number) => (n <= NOSTR_POLL_ANSWER_BYTES ? NOSTR_POLL_ANSWER_BYTES : nostrPadding(n));

const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
type Ev = { id?: unknown; created_at?: unknown };

/** The order answers keep: newest first, then by id (as code points); a page's last event is the next page's cursor (`after`). */
const order = (a: unknown, b: unknown) => {
  const t = (e: unknown) => (typeof (e as Ev).created_at === 'number' ? ((e as Ev).created_at as number) : 0);
  const i = (e: unknown) => String((e as Ev).id);
  return t(b) - t(a) || (i(a) < i(b) ? -1 : i(a) > i(b) ? 1 : 0);
};

/**
 * The events that fit one answer beside the rest of it, in `order`, after
 * the cursor if one is given (what an earlier page already brought), and
 * whether some were left out. It stops at the first that does not fit, so
 * what is left out comes after all that is kept: the next page asks from the
 * last kept, exactly, even past many events of one second. An event too large
 * for an answer of its own is left out for good, not stopped at: as the
 * newest, it would else leave every answer empty, with nothing to read on
 * from (review 2026-12-24 round 5: one free 70 KB offer hid all of a video's;
 * one of 9 KB, every new one from the polls). A read holds what a poll skips.
 */
function fitAnswer(events: unknown[], rest: Record<string, unknown>, room = ANSWER_ROOM, after?: [number, string]): { events: unknown[]; more: boolean } {
  let sorted = [...events].sort(order);
  if (after) sorted = sorted.filter((e) => order({ created_at: after[0], id: after[1] }, e) < 0);
  const empty = size({ ...rest, events: [], more: true });
  let used = empty;
  const kept: unknown[] = [];
  for (const ev of sorted) {
    const n = size(ev) + 1;
    if (empty + n > room) continue;
    if (used + n > room) return { events: kept, more: true };
    used += n;
    kept.push(ev);
  }
  return { events: kept, more: false };
}

/** A filter as the relay is asked it: `cut` if the gateway's limit, not the viewer's, bounds it (it may leave some out). */
type Asked = { f: Record<string, unknown>; cut: boolean };

/**
 * The filters as the relay is asked them: each with a limit of what one
 * answer can hold (ANSWER_CAP: a read's), or less where the filter asks
 * less, so how long the relay takes does not grow with how much matches
 * (review-dec4 finding 3). From after a cursor [t, id] (a next page), each is
 * asked as two: second t whole (up to `whole`: the answer keeps those after
 * the cursor's id), and what is before it.
 */
function relayFilters(req: Record<string, unknown>[], whole: number, after?: [number, string]): Asked[] {
  const own = (f: Record<string, unknown>) => (typeof f.limit === 'number' && f.limit >= 0 ? f.limit : Infinity);
  const capped = (f: Record<string, unknown>): Asked => ({ f: { ...f, limit: Math.min(own(f), ANSWER_CAP) }, cut: own(f) > ANSWER_CAP });
  if (!after) return req.map(capped);
  const t = after[0];
  return req.flatMap((f) => {
    const until = typeof f.until === 'number' ? f.until : Infinity;
    const since = typeof f.since === 'number' ? f.since : -Infinity;
    const before = Math.min(until, t - 1);
    return [...(since <= t && t <= until ? [{ f: { ...f, since: t, until: t, limit: whole }, cut: false }] : []), ...(since <= before ? [capped({ ...f, until: before })] : [])];
  });
}

/**
 * What the relay holds for these filters, as one answer needs it: each
 * filter's newest, at most ANSWER_CAP (relayFilters), and where that limit
 * cut, the second it cut in whole, asked for next. (A next page starts after
 * an event of that second, by id, which the relay cannot do: so the gateway
 * must have all of that second, or a next page would skip what the limit
 * left out of it.) `cut`: some filter may have more.
 */
async function relayRead(ws: string, req: Record<string, unknown>[], o: Limits & { left: () => number }, after?: [number, string]): Promise<{ events: unknown[]; eose: boolean; error?: string; cut: boolean }> {
  const asked = relayFilters(req, o.maxEvents, after);
  if (!asked.length) return { events: [], eose: true, cut: false };
  const got = await runReq(ws, asked.map((a) => a.f), { ...o, eoseMs: o.left() });
  const matches = (f: Record<string, unknown>, e: unknown) => {
    try {
      return matchFilter({ ...f, search: undefined } as Filter, e as NostrEvent);
    } catch {
      return false;
    }
  };
  const seconds: Record<string, unknown>[] = [];
  for (const a of asked) {
    if (!a.cut) continue;
    const mine = got.events.filter((e) => matches(a.f, e));
    if (mine.length < (a.f.limit as number)) continue;
    const t = Math.min(...mine.map((e) => Number((e as Ev).created_at)));
    if (Number.isSafeInteger(t)) seconds.push({ ...a.f, since: t, until: t, limit: o.maxEvents });
  }
  if (!seconds.length || !got.eose) return { ...got, cut: seconds.length > 0 };
  const rest = await runReq(ws, seconds, { ...o, eoseMs: o.left() });
  const byId = new Map(got.events.map((e) => [(e as Ev).id, e]));
  for (const e of rest.events) byId.set((e as Ev).id, e);
  return { events: [...byId.values()], eose: rest.eose, ...(rest.error ? { error: rest.error } : {}), cut: true };
}

/** What a relay asks, per kind, in its NIP-11 document (`limitation.min_pow_by_kind`; '*': `min_pow_difficulty`). */
function powAsks(doc: ArrayBuffer): Record<string, number> {
  try {
    const lim = (JSON.parse(Buffer.from(doc).toString()) as { limitation?: { min_pow_difficulty?: unknown; min_pow_by_kind?: Record<string, unknown> } }).limitation ?? {};
    const out: Record<string, number> = { '*': Number(lim.min_pow_difficulty) || 0 };
    for (const [k, v] of Object.entries(lim.min_pow_by_kind ?? {})) out[k] = Number(v) || 0;
    return out;
  } catch {
    return {};
  }
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': NOSTR_MEDIA } });

const isObject = (f: unknown) => !!f && typeof f === 'object' && !Array.isArray(f);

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

/**
 * The handler behind the gateway: inner requests to the relays it serves, run
 * over WebSocket; `stop` drops the posts it holds; `small` says which of its
 * answers are padded as a poll's (nostrPollPadding).
 */
export function nostrServe(o: NostrGatewayOptions): ((inner: Request) => Promise<Response | undefined>) & { stop: () => void; held: () => number; small: (r: Response) => boolean } {
  const local = new Map(Object.entries(o.connectTo ?? {}).map(([k, v]) => [relayKey(k), v]));
  const served = new Map(o.relays.map((r) => [relayKey(r), relayWsUrl(relayHttpUrl(local.get(relayKey(r)) ?? r))]));
  const lim = { eoseMs: o.eoseMs ?? NOSTR_EOSE_MS, maxEvents: o.maxEvents ?? 5000, maxBytes: o.maxBytes ?? 8 * 1024 * 1024 };
  const answerMs = o.answerMs ?? NOSTR_ANSWER_MS;
  const held = new Set<ReturnType<typeof setTimeout>>();
  const smalls = new WeakSet<Response>();
  const small = (r: Response) => (smalls.add(r), r);
  const nip11 = (ws: string, ms: number) => directFetch(relayHttpUrl(ws), { headers: { Accept: 'application/nostr+json' }, redirect: 'error', signal: AbortSignal.timeout(Math.max(1, Math.floor(ms))) });
  /**
   * What each relay asks in proof of work, from its NIP-11 document (as a
   * viewer's read last brought it, or read here, kept ASKS_KEPT_MS): a post
   * short of it is refused at once, where its poster sees it, rather than by
   * the relay after its hold, unseen (review-dec4 finding 10).
   */
  const asks = new Map<string, { at: number; table: Record<string, number> }>();
  const asksOf = async (ws: string, ms: number): Promise<Record<string, number>> => {
    const kept = asks.get(ws);
    if (kept && performance.now() - kept.at < ASKS_KEPT_MS) return kept.table;
    try {
      const r = await nip11(ws, ms);
      const doc = await r.arrayBuffer();
      if (!r.ok) return {};
      const table = powAsks(doc);
      asks.set(ws, { at: performance.now(), table });
      return table;
    } catch {
      return {}; // (not known in time: the relay decides)
    }
  };
  /** A post: checked here, then held as long as asked (or sent now, and the relay's OK awaited, if no hold). */
  const take = async (ws: string, x: unknown, hold: unknown, left: () => number): Promise<{ ok: boolean; message: string }> => {
    const ev = checkedEvent(x);
    if (!ev) return { ok: false, message: 'invalid: not a signed Nostr event' };
    const ms = hold ?? 0;
    if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0 || ms > MAX_HOLD_MS) return { ok: false, message: `invalid: hold is 0 to ${MAX_HOLD_MS} ms` };
    const table = await asksOf(ws, left());
    const short = checkPow(ev, table[String(ev.kind)] ?? table['*'] ?? 0);
    if (short) return { ok: false, message: short };
    if (!ms) return runEvent(ws, ev, { ...lim, eoseMs: left() });
    if (held.size >= (o.maxHeld ?? 10_000)) return { ok: false, message: 'the gateway is holding too many posts: try again later' };
    const timer = setTimeout(() => {
      held.delete(timer);
      void runEvent(ws, ev, lim);
    }, ms);
    timer.unref?.();
    held.add(timer);
    return { ok: true, message: `held ${Math.round(ms / 1000)} s, then sent to the relay` };
  };
  /** The answer to one request, made by the time `left()` runs out (the relay is given no longer). */
  const make = async (inner: Request, ws: string, left: () => number): Promise<Response> => {
    if (inner.method === 'GET' || inner.method === 'HEAD') {
      // NIP-11 only: the relay's information document (its proof-of-work asks). Nothing of the client's goes on.
      if (!(inner.headers.get('accept') ?? '').includes('application/nostr+json')) return json(406, { error: 'NIP-11 (Accept: application/nostr+json) or POST' });
      let r: Response;
      let doc: ArrayBuffer;
      try {
        r = await nip11(ws, left());
        doc = await r.arrayBuffer();
      } catch {
        return small(json(502, { error: 'the relay\'s NIP-11 document did not come in time' }));
      }
      if (doc.byteLength > ANSWER_ROOM) return json(502, { error: 'the relay\'s NIP-11 document is larger than one answer' });
      if (r.ok) asks.set(ws, { at: performance.now(), table: powAsks(doc) });
      const res = new Response(inner.method === 'HEAD' ? null : doc, { status: r.status, headers: { 'Content-Type': 'application/nostr+json' } });
      // (In a poll's size if it fits: the same for everyone, as it depends on the relay alone.)
      return doc.byteLength <= POLL_ROOM ? small(res) : res;
    }
    if (inner.method !== 'POST') return json(405, { error: 'GET (NIP-11) or POST' });
    let body: { req?: unknown; event?: unknown; hold?: unknown; poll?: unknown; after?: unknown };
    try {
      body = (await inner.json()) as typeof body;
    } catch {
      return json(400, { error: 'not JSON' });
    }
    if (!body || typeof body !== 'object') return json(400, { error: 'not a JSON object' });
    const poll = body.poll === true;
    const answer = (status: number, x: unknown) => (poll ? small(json(status, x)) : json(status, x));
    let req: Record<string, unknown>[] | undefined;
    if (body.req !== undefined) {
      if (!Array.isArray(body.req) || !body.req.length || body.req.length > MAX_FILTERS || !body.req.every(isObject)) return answer(400, { error: `1 to ${MAX_FILTERS} filters` });
      req = body.req.map((f) => unpackFilter(f as Record<string, unknown>)).filter((f): f is Record<string, unknown> => !!f);
      if (!req.every(isFilter)) return answer(400, { error: 'malformed filter' });
      if (req.length !== body.req.length) return answer(400, { error: 'a packed list is malformed (base64url of 32-byte values)' });
    }
    const after = body.after as [number, string] | undefined;
    if (after !== undefined && !(Array.isArray(after) && after.length === 2 && Number.isSafeInteger(after[0]) && typeof after[1] === 'string' && /^[0-9a-f]{64}$/.test(after[1]))) return answer(400, { error: 'after is [created_at, id]' });
    const posted = body.event !== undefined ? take(ws, body.event, body.hold, left) : undefined;
    if (req) {
      const [got, post] = await Promise.all([relayRead(ws, req, { ...lim, left }, after), posted]);
      // (`now`: so a pool can tell events dated ahead without its own clock, which would show in what it asks next.)
      const rest = { now: Math.floor(Date.now() / 1000), eose: got.eose, ...(got.error ? { error: got.error } : {}), ...(post ?? {}) };
      const fit = fitAnswer(got.events, rest, poll ? POLL_ROOM : ANSWER_ROOM, after);
      // (`more` too where the gateway's limit cut, or the relay had not ended by the answer's time, even with nothing
      // come yet: it may have more. Round 5: an empty answer that said there was no more ended a scan early.)
      return answer(200, { ...rest, events: fit.events, more: fit.more || got.cut || !got.eose });
    }
    if (posted) return answer(200, await posted);
    return answer(400, { error: 'expected {"req": [filters]}, {"event": event, "hold": ms}, or both' });
  };
  const handler = async (inner: Request): Promise<Response | undefined> => {
    const ws = served.get(relayKey(inner.url));
    if (!ws) return undefined;
    const from = performance.now();
    const at = from + answerMs;
    const res = await make(inner, ws, () => Math.max(1, Math.floor(at - WRITE_MS(answerMs) - performance.now()))).catch(() => json(502, { error: 'the gateway failed' }));
    const made = performance.now() - from;
    // Held until its time, made or not (again until it is so: a timer can fire up to a millisecond early).
    for (let wait: number; (wait = at - performance.now()) > 0; ) await new Promise((r) => setTimeout(r, Math.ceil(wait)));
    o.onAnswer?.({ made, left: performance.now() - from });
    return res;
  };
  return Object.assign(handler, {
    stop: () => {
      for (const t of held) clearTimeout(t);
      held.clear();
    },
    held: () => held.size,
    small: (r: Response) => smalls.has(r),
  });
}

/** The gateway as a request handler (ohttpGateway), for a server that has one already; `stop` drops the posts it holds. */
export async function nostrGateway(o: GatewayOptions & NostrGatewayOptions) {
  const serve = nostrServe(o);
  const gw = await ohttpGateway({ ...o, serve, padding: o.padding ?? nostrPadding, paddingOf: (r) => (serve.small(r) ? nostrPollPadding : undefined), requestSize: o.requestSize ?? NOSTR_REQUEST_BYTES });
  return Object.assign(gw, { stop: serve.stop, held: serve.held });
}

/** A standalone Nostr gateway, on its own port: for the operator of the relays it serves. */
export async function startNostrGateway(o: GatewayOptions & NostrGatewayOptions & { port?: number; host?: string }): Promise<StandaloneGateway & { held: () => number }> {
  const gw = await nostrGateway(o);
  const s = await listenGateway(gw, o);
  return {
    ...s,
    held: gw.held,
    close: async () => {
      gw.stop();
      await s.close();
    },
  };
}
