import { createServer, type Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { verifyEvent } from 'nostr-tools/pure';
import { IDENTITY_KIND, KeyEvents, MAX_KEY_EVENTS, hasProof, type KeyChain } from './identity.ts';
import { isEphemeral, isEvent, isFilter, matcher, replaceKey, valuesByName, type Filter, type NostrEvent, tagValue } from './nostr.ts';
import { jsonLines, lineFile } from '../lib/json-lines.ts';
import { checkPow } from '../lib/pow.ts';

/**
 * What one client may ask: it costs a stranger nothing to ask a lot. In one
 * question (a gateway asks up to 32 filters, nostr-ohttp.ts), and in all that
 * it has open at a time.
 */
const ASK = { filters: 32, search: 500, openFilters: 500, openBytes: 500_000, cpuMs: 1_000 };
/** A question is worked on for so long at a time (ms); and so many that take longer are open to be gone on with, of all clients. */
const SLICE_MS = 10;
const MAX_LONG = 20;
/** The most tags of an event (what is honest has some dozens). */
const MAX_TAGS = 4_000;
/** The most that clients make this relay hold, in bytes, all together: then some go (`holds`). */
const MAX_WAITING = 64_000_000;
/**
 * The most that waits to be passed on to those who asked for it, in bytes: then nothing large is taken for a while. What
 * is small always is, or a few strangers would keep all others' events out; there is one of each client's at a time.
 */
const MAX_PASSING = 8_000_000;
/** What is not worth counting, in bytes. */
const SMALL = 16_000;
/** The most that one client has waiting to be handled, in bytes: until then no more is read from it. */
const MAX_QUEUE = 1_000_000;

interface Client {
  ws: WebSocket;
  /** TEST ONLY: where it came from (`inspect`). */
  conn: { remoteAddress?: string; remotePort?: number };
  /** What it sent that is not handled yet: one after another, each when the one before is done. */
  queue: string[];
  queued: number;
  busy: boolean;
  /** Its open questions, and how long each is; of one that is not answered yet: what is found so far, and how much that is (bytes). */
  open: Map<string, { matches: ReturnType<typeof matcher>[]; bytes: number; out?: Map<string, { ev: NostrEvent; bytes: number }>; found: number }>;
  /** Who has the lowest comes next: the time (ms), put back by ten times what the last message took, 10 s at most. */
  turn: number;
  /** When this relay last held little for it (ms), as far as was looked. */
  light: number;
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface RelayOptions {
  name: string;
  port?: number;
  host?: string;
  /** Append accepted events here and reload them on start. */
  dataFile?: string;
  /**
   * The most it holds, in bytes (64 MB unless said; in memory it may be twice
   * that). When it is full, room is made from the day on which most arrived,
   * the oldest of that day first: so a flood displaces itself, not what came
   * on other days, and the relay takes new events again with nobody looking
   * after it.
   */
  maxBytes?: number;
  /** Which events are never given up for room (a site's: those of the creators it names); asked anew each time room is made. */
  lasting?: (ctx: { chainOf: (identity: string) => KeyChain }) => (ev: NostrEvent) => boolean;
  /** Pubkeys this relay refuses to carry: a stand-in for a relay that deplatforms someone. */
  blockedAuthors?: string[];
  /**
   * A site's curation policy: returns a refusal reason, or undefined to accept.
   * Applied when an event is published, and again when events are read, so a
   * site's policy changes take effect for what it already stores.
   */
  accept?: (ev: NostrEvent, ctx: { hasAddress: (address: string) => boolean; chainOf: (identity: string) => KeyChain }) => string | undefined;
  /**
   * NIP-13: least proof of work, in bits, per event kind (kinds not listed
   * need none), or a function returning the table now (a site's policy, which
   * can change). The event must commit to at least this target in its nonce
   * tag and meet it. Checked when an event is published; advertised in the
   * NIP-11 document as `limitation.min_pow_by_kind` (NIP-11's own
   * `min_pow_difficulty` is one number for every kind).
   */
  minPow?: Record<number, number> | (() => Record<number, number>);
  /**
   * Bits of work for anything stored while the relay is nearly full (nine tenths of `maxBytes`; default 18, 0: never):
   * a flood then costs whoever makes it, before it pushes others out. Free: `lasting` ones, new versions that are no
   * larger, and a creator's change of key if something of theirs is held. Advertised as `limitation.min_pow_difficulty`.
   */
  crowdedPow?: number;
  /** Events that need no proof of work (e.g. comments by authors the site follows). */
  powExempt?: (ev: NostrEvent) => boolean;
  /** Called for every published event with the relay's decision (a site's submissions log). */
  onSubmission?: (ev: NostrEvent, accepted: boolean, reason: string) => void;
  log?: (msg: string) => void;
  /** TEST ONLY: every message a client sends, with the connection it came on. */
  inspect?: (msg: unknown[], conn: { remoteAddress?: string; remotePort?: number }) => void;
}

/**
 * A minimal Nostr relay (NIP-01, NIP-11, NIP-50 search) for the demo. Any
 * standard relay (strfry, nostr-rs-relay, khatru…) can replace it: the app and
 * the publisher only speak the protocol.
 */
export async function startRelay(opts: RelayOptions): Promise<{ server: Server; url: string; events: () => NostrEvent[]; close: () => Promise<void> }> {
  const log = opts.log ?? (() => {});
  const blocked = new Set(opts.blockedAuthors ?? []);
  const store = new Map<string, NostrEvent>(); // id -> event
  const latest = new Map<string, string>(); // replace key -> id
  const clients = new Set<Client>();
  const keys = new KeyEvents();
  /** All that is held, oldest first: put in order when it is first asked for, and kept so. */
  let byTime: NostrEvent[] | undefined;
  /** How many of them are no later than `t`. */
  const upTo = (t: number) => {
    let [from, to] = [0, byTime!.length];
    while (from < to) {
      const mid = (from + to) >> 1;
      if (byTime![mid]!.created_at <= t) from = mid + 1;
      else to = mid;
    }
    return from;
  };
  const ctx = {
    hasAddress: (a: string) => latest.has(a) && store.has(latest.get(a)!),
    /** Who speaks for an identity, as far as this relay knows. */
    chainOf: (identity: string) => keys.chain(identity),
  };
  const refused = (ev: NostrEvent) => (blocked.has(ev.pubkey) ? 'blocked: this relay does not carry this author' : opts.accept?.(ev, ctx));
  const powTable = () => (typeof opts.minPow === 'function' ? opts.minPow() : opts.minPow) ?? {};
  /** Only on publish: raising a minimum does not hide what was posted under the old one. */
  const tooCheap = (ev: NostrEvent) => {
    if (store.has(ev.id)) return undefined; // (it is told that we have it)
    const min = powTable()[ev.kind] ?? 0;
    return (min > 0 && !opts.powExempt?.(ev) ? checkPow(ev, min) : undefined) ?? (crowdBits() && !isEphemeral(ev.kind) && checkPow(ev, crowdBits()) && !freeInACrowd(ev) ? checkPow(ev, crowdBits()) : undefined);
  };
  /** What is asked of everyone just now, because there is little room left. */
  const crowdBits = () => (held >= 0.9 * maxBytes ? (opts.crowdedPow ?? 18) : 0);
  const holdsOne = (what: (e: NostrEvent) => boolean) => {
    for (const e of store.values()) if (what(e)) return true;
    return false;
  };
  const freeInACrowd = (ev: NostrEvent): boolean => {
    const key = replaceKey(ev);
    const old = store.get(ev.id) ?? (key ? store.get(latest.get(key) ?? '') : undefined);
    if (old && bytesOf(ev) <= placeOf.get(old.id)!.bytes) return true;
    if (opts.lasting?.(ctx)(ev)) return true;
    // Changes of key are signed once, some by a key that is kept offline: no work can be added later. Few for each
    // author that did the work for something else: their first kind:260, and the moves by the key which that names.
    if (ev.kind === IDENTITY_KIND.migrationKey) return !keys.of(ev.kind, ev.pubkey).length && holdsOne((e) => e.pubkey === ev.pubkey && e.kind !== IDENTITY_KIND.migrate);
    return ev.kind === IDENTITY_KIND.migrate && holdsOne((e) => e.kind === IDENTITY_KIND.migrationKey && tagValue(e, 'p') === ev.pubkey);
  };

  /** Key events are carried for anyone: more than a chain can need are not kept, nor (when they come: it takes a millisecond) those whose proof does not hold. */
  const surplus = (ev: NostrEvent) => !store.has(ev.id) && keys.of(ev.kind, ev.pubkey).length >= MAX_KEY_EVENTS;
  const unfit = (ev: NostrEvent) => {
    if (ev.tags.length > MAX_TAGS) return 'invalid: too many tags';
    if (surplus(ev)) return 'blocked: this relay has enough events of this kind by this key';
    return (ev.kind === IDENTITY_KIND.migrationKey || ev.kind === IDENTITY_KIND.migrate) && !hasProof(ev) ? 'invalid: the key that it names has not agreed to it' : undefined;
  };

  const FULL = 'error: this relay is full';
  const maxBytes = opts.maxBytes ?? 64_000_000;
  const today = () => Math.floor(Date.now() / 86_400_000);
  /** What arrived on each day, in order. */
  const days = new Map<number, { bytes: number; ids: Set<string> }>();
  const placeOf = new Map<string, { day: number; bytes: number }>();
  let held = 0;
  const remove = (ev: NostrEvent) => {
    const [{ day, bytes }, key] = [placeOf.get(ev.id)!, replaceKey(ev)];
    const d = days.get(day)!;
    d.bytes -= bytes;
    d.ids.delete(ev.id);
    if (!d.ids.size) days.delete(day);
    placeOf.delete(ev.id);
    store.delete(ev.id);
    keys.remove(ev);
    byTime?.splice(byTime.lastIndexOf(ev, upTo(ev.created_at) - 1), 1);
    if (key && latest.get(key) === ev.id) latest.delete(key);
    held -= bytes;
  };
  /** Room for `more` bytes; false, and all that is held stays, if there is not enough to give up. */
  const makeRoom = (more: number): boolean => {
    let over = held + more - maxBytes;
    if (over <= 0) return true;
    const stays = opts.lasting?.(ctx);
    const left = [...days.values()].map((d) => ({ bytes: d.bytes, ids: d.ids.values() }));
    const go: NostrEvent[] = [];
    while (over > 0) {
      left.sort((a, b) => b.bytes - a.bytes);
      const [most, next] = left;
      if (!most?.bytes) return false;
      // (Until another day has more.)
      while (over > 0 && most.bytes >= Math.max(next?.bytes ?? 0, 1)) {
        const id = most.ids.next().value;
        if (id === undefined) most.bytes = 0;
        else {
          const [ev, { bytes }] = [store.get(id)!, placeOf.get(id)!];
          most.bytes -= bytes;
          if (!stays?.(ev)) go.push(ev), (over -= bytes);
        }
      }
    }
    go.forEach(remove);
    return true;
  };
  /** How long it is; or half of what it takes in memory, if that is more: thousands of short tags take twenty times what they are long. */
  const bytesOf = (ev: NostrEvent) => Math.max(JSON.stringify(ev).length, ev.tags.reduce((n, t) => n + 32 + 16 * t.length, 300));
  /** Takes it, and returns what undoes that; or why not. */
  function insert(ev: NostrEvent, day = today()): string | (() => void) {
    if (store.has(ev.id)) return 'duplicate: already have this event';
    const key = replaceKey(ev);
    const old = key ? store.get(latest.get(key) ?? '') : undefined;
    if (old && old.created_at >= ev.created_at) return 'duplicate: have a newer version';
    const bytes = bytesOf(ev);
    const was = old && placeOf.get(old.id)!;
    // A new version has the day of the old one (publishing again is no way out of a crowded day), unless it is larger:
    // small ones planted on every day could grow there later, and all else that came on those days would go.
    if (was && bytes <= was.bytes) day = was.day;
    if (old) remove(old);
    if (!makeRoom(bytes)) {
      if (old) insert(old, was!.day);
      return FULL;
    }
    held += bytes;
    if (!days.has(day)) days.set(day, { bytes: 0, ids: new Set() });
    const d = days.get(day)!;
    d.bytes += bytes;
    d.ids.add(ev.id);
    placeOf.set(ev.id, { day, bytes });
    if (key) latest.set(key, ev.id);
    store.set(ev.id, ev);
    keys.add(ev);
    byTime?.splice(upTo(ev.created_at), 0, ev);
    return () => {
      if (!store.has(ev.id)) return; // (a newer version is there by now)
      remove(ev);
      if (old) insert(old, was!.day);
    };
  }

  // The file: events, and before each day's a line {"day":n}. Written anew when more than half of it is no longer held.
  let [written, writtenDay] = [0, 0];
  /** For what was held before days were written down: the day it says it is of (all of it as one day would be the first to go). */
  const itsDay = (ev: NostrEvent) => Math.max(today() - 1_000, Math.min(today(), Math.floor(ev.created_at / 86_400)));
  if (opts.dataFile)
    for await (const x of jsonLines<NostrEvent | { day: number }>(opts.dataFile)) {
      if (isEvent(x)) surplus(x) || insert(x, writtenDay || itsDay(x)), (written += JSON.stringify(x).length);
      else if (Number.isInteger((x as { day?: number } | null)?.day)) writtenDay = (x as { day: number }).day;
    }
  const file = opts.dataFile ? lineFile(opts.dataFile) : undefined;
  /** All that is held, day by day. */
  function* lines() {
    for (const [day, d] of [...days].sort(([a], [b]) => a - b)) {
      yield { day };
      for (const id of d.ids) yield store.get(id)!;
    }
  }
  const keep = async (ev: NostrEvent): Promise<void> => {
    const place = placeOf.get(ev.id);
    if (!file || !place) return;
    if (written > 2 * held + 1_000_000) {
      [written, writtenDay] = [held, -1]; // (what comes next names its day again)
      try {
        return await file.rewrite(lines());
      } catch (e) {
        log(`${opts.name}: its file could not be written anew, the old one goes on: ${(e as Error).message}`);
      }
    }
    written += JSON.stringify(ev).length;
    if (place.day !== writtenDay) {
      writtenDay = place.day;
      await Promise.all([file.add({ day: place.day }), file.add(ev)]); // (asked for at once, so nothing comes between the two)
    } else await file.add(ev);
  };

  const server = createServer((req, res) => {
    // NIP-11 relay information document.
    res.writeHead(200, { 'Content-Type': 'application/nostr+json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' });
    const pow = Object.fromEntries(Object.entries(powTable()).filter(([, d]) => d > 0));
    const crowd = crowdBits();
    for (const k of Object.keys(pow)) pow[k] = Math.max(pow[k]!, crowd);
    const limitation = { ...(crowd && { min_pow_difficulty: crowd }), ...(Object.keys(pow).length && { min_pow_by_kind: pow }) };
    res.end(JSON.stringify({ name: opts.name, description: 'pay-per-key demo relay', supported_nips: [1, 11, 13, 50], software: 'pay-per-key/tube', limitation }));
  });
  const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });

  /** What a client makes this relay hold: what it does not read, what waits to be handled, its questions with what is made of them, and what is found for it. */
  const weight = (c: Client) => c.ws.bufferedAmount + c.queued + [...c.open.values()].reduce((n, q) => n + 8 * q.bytes + q.found, 0);
  let added = 0;
  /**
   * More is held for clients. When it is too much, some are let go: first one that has a lot by itself, then by how much
   * and for how long (by size alone, hundreds that each sit on a little would have every larger answer cut off).
   */
  const holds = (bytes: number) => {
    if ((added += bytes) < MAX_WAITING / 8) return;
    const now = performance.now();
    const all = [...clients].map((c) => {
      const bytes = weight(c);
      if (bytes < SMALL) c.light = now;
      return { c, bytes, alot: bytes > MAX_WAITING / 8 ? bytes : 0, held: bytes * (now - c.light) };
    }).sort((a, b) => b.alot - a.alot || b.held - a.held);
    let sum = all.reduce((n, x) => n + x.bytes, 0);
    for (const { c, bytes } of all) {
      if (sum <= MAX_WAITING) break;
      clients.delete(c);
      c.ws.terminate();
      sum -= bytes;
    }
    added = 0;
  };
  const say = (c: Client, text: string) => {
    if (c.ws.readyState !== c.ws.OPEN) return;
    c.ws.send(text);
    holds(text.length);
  };
  const send = (c: Client, msg: unknown[]) => say(c, JSON.stringify(msg));
  /** Part of the answer to a question that is worked on still. */
  const found = (q: { out?: Map<string, { ev: NostrEvent; bytes: number }>; found: number }, ev: NostrEvent, bytes: number) => {
    if (!q.out || q.out.has(ev.id)) return;
    q.out.set(ev.id, { ev, bytes });
    q.found += bytes;
    holds(bytes);
  };

  /** How long this relay has worked (ms) since it last let go. */
  let worked = 0;
  let turning = false;
  /** Questions that take long (one of a client): how much each has had of this relay's time (ms), how it goes on, and how it ends unanswered. */
  const long = new Map<Client, { had: number; goOn: () => void; stop: (why: string) => void }>();
  /** Messages begun since one of these was gone on with. */
  let begun = 0;
  /**
   * Clients take turns, message by message, and those who had most of its
   * time lately come last. A question that takes long is worked on a little
   * at a time, the one that has had least first, and at least one time in
   * four: so nobody waits for what others ask, nor does the rest of the
   * process (a whole site), whose turn comes after every 20 ms of work; after
   * a message that took long all the same, it has as much time.
   */
  const turn = () => {
    turning = true;
    while (worked < 20) {
      let next: Client | undefined;
      for (const x of clients) if (x.queue.length && !x.busy && (!next || x.turn < next.turn)) next = x;
      const waiting = [...long].sort(([, a], [, b]) => a.had - b.had);
      if (waiting.length > MAX_LONG) {
        waiting.at(-1)![1].stop('error: too much is asked of this relay just now: ask for less, or later');
        continue;
      }
      const c = next && (begun < 3 || !waiting.length) ? next : waiting[0]?.[0];
      if (!c) return void (turning = false);
      const from = performance.now();
      if (c !== next) {
        begun = 0;
        long.get(c)!.goOn();
      } else {
        begun++;
        const text = c.queue.shift()!;
        c.queued -= text.length + 100;
        if (c.ws.isPaused && c.queued < MAX_QUEUE / 2) c.ws.resume();
        c.busy = true;
        // (An error here would end the process, and with it all else that runs in it: a whole site. Review 55, M6.)
        void handle(c, text)
          .catch((e: Error) => (log(`${opts.name}: ${e.message}`), send(c, ['NOTICE', 'error: could not handle that message'])))
          .finally(() => {
            c.busy = false;
            if (!c.queue.length && c.ws.readyState === c.ws.CLOSED) clients.delete(c);
            if (!turning) turn();
          });
      }
      const now = performance.now();
      worked += now - from;
      const q = long.get(c);
      if (q) q.had += now - from;
      c.turn = Math.min(Math.max(c.turn, now) + 10 * (now - from), now + 10_000);
    }
    const rest = worked > 50 ? worked : 0;
    worked = 0;
    setTimeout(turn, rest);
  };

  /** How long events have been passed on (ms) since that last let go. */
  let passed = 0;
  let passing = Promise.resolve();
  /** How much waits to be passed on (bytes). */
  let toPass = 0;
  /** To all who asked for such events: one event after the other, however many come at once, and after some of the work the rest of the process has as much time. */
  const pass = (ev: NostrEvent) => {
    const bytes = bytesOf(ev);
    toPass += bytes;
    return (passing = passing.then(async () => {
      const [text, values] = [JSON.stringify(ev), valuesByName(ev)];
      for (const c of [...clients]) {
        const from = performance.now();
        for (const [id, q] of c.open)
          if (!q.matches.some((m) => m(ev, values))) continue;
          else if (q.out) found(q, ev, bytes);
          else say(c, `["EVENT",${JSON.stringify(id)},${text}]`);
        if ((passed += performance.now() - from) < 20) continue;
        const rest = passed;
        passed = 0;
        await sleep(rest);
      }
    }).catch((e: Error) => log(`${opts.name}: an event was not passed on to all: ${e.message}`)).finally(() => (toPass -= bytes)));
  };

  wss.on('connection', (ws, req) => {
    const conn = { remoteAddress: req.socket.remoteAddress, remotePort: req.socket.remotePort };
    const c: Client = { ws, conn, queue: [], queued: 0, busy: false, open: new Map(), turn: performance.now(), light: performance.now() };
    clients.add(c);
    ws.on('close', () => {
      c.open.clear();
      long.get(c)?.stop('');
      if (!c.queue.length) clients.delete(c); // (what it sent before it went is handled still)
    });
    ws.on('error', () => ws.terminate());
    ws.on('message', (raw) => {
      const text = String(raw);
      if (!c.queue.length) {
        const now = performance.now();
        c.turn = Math.max(c.turn, now);
        if (weight(c) < SMALL) c.light = now;
      }
      c.queue.push(text);
      if ((c.queued += text.length + 100) > MAX_QUEUE) ws.pause();
      holds(text.length + 100);
      if (!turning) turn();
    });
  });
  const handle = async (c: Client, text: string): Promise<void> => {
    let msg: unknown[];
    try {
      msg = JSON.parse(text) as unknown[];
      if (!Array.isArray(msg)) throw new Error();
    } catch {
      return send(c, ['NOTICE', 'invalid: not a JSON array']);
    }
    opts.inspect?.(msg, c.conn);
    if (msg[0] === 'EVENT') {
      const ev = msg[1] as NostrEvent;
      if (!isEvent(ev) || !verifyEvent(ev)) return send(c, ['OK', String((ev as NostrEvent | null)?.id ?? ''), false, 'invalid: bad signature or id']);
      let reason = toPass > MAX_PASSING && bytesOf(ev) > SMALL ? 'error: too much comes in just now: try again later' : (refused(ev) ?? tooCheap(ev) ?? unfit(ev));
      const taken = reason || isEphemeral(ev.kind) ? undefined : insert(ev);
      if (taken === FULL) reason = FULL;
      if (typeof taken === 'function')
        try {
          await keep(ev);
        } catch (e) {
          // (Not held either: it would be gone at the next start, and be a "duplicate" until then.)
          taken();
          writtenDay = -1; // (its day's line may be missing: what comes next names its day again)
          log(`${opts.name}: could not write: ${(e as Error).message}`);
          reason = 'error: could not be saved here just now';
        }
      opts.onSubmission?.(ev, !reason, reason ?? '');
      if (reason) {
        log(`${opts.name}: refused kind ${ev.kind} from ${ev.pubkey.slice(0, 8)}: ${reason}`);
        return send(c, ['OK', ev.id, false, reason]);
      }
      if (typeof taken === 'string') return send(c, ['OK', ev.id, true, taken]);
      send(c, ['OK', ev.id, true, '']);
      await pass(ev);
    } else if (msg[0] === 'REQ' && typeof msg[1] === 'string') {
      if (c.ws.readyState !== c.ws.OPEN) return;
      const id = msg[1];
      const work = answer(c, id, msg.slice(2) as Filter[], text.length);
      if (work.next().done) return;
      // It takes long: gone on with in its turn.
      await new Promise<void>((done, failed) => {
        const goOn = () => {
          try {
            if (!work.next().done) return;
            done();
          } catch (e) {
            failed(e as Error);
          }
          long.delete(c);
        };
        const stop = (why: string) => {
          long.delete(c);
          c.open.delete(id);
          send(c, ['CLOSED', id, why]);
          done();
        };
        long.set(c, { had: 0, goOn, stop });
      });
    } else if (msg[0] === 'CLOSE' && typeof msg[1] === 'string') {
      c.open.delete(msg[1]);
    } else {
      send(c, ['NOTICE', `unsupported message ${String(msg[0]).slice(0, 64)}`]);
    }
  };
  /** The answer to a question, SLICE_MS of work at a time. */
  function* answer(c: Client, id: string, filters: Filter[], bytes: number): Generator<void, void> {
    const closed = (why: string) => (c.open.delete(id), send(c, ['CLOSED', id.slice(0, 64), why]));
    if (id.length > 64 || !filters.every(isFilter)) return closed('invalid: malformed filter');
    if (filters.length > ASK.filters || filters.some((f) => (f.search?.length ?? 0) > ASK.search)) return closed(`invalid: at most ${ASK.filters} filters, and ${ASK.search} characters to search for`);
    c.open.delete(id);
    const open = [...c.open.values()];
    if (open.reduce((n, q) => n + q.matches.length, filters.length) > ASK.openFilters || open.reduce((n, q) => n + q.bytes, bytes) > ASK.openBytes) return closed('rate-limited: too much asked at a time: close what is answered');
    const matches = filters.map(matcher);
    const out = new Map<string, { ev: NostrEvent; bytes: number }>();
    // From now on what comes is part of the answer. (What is searched for is answered from what is held, not looked for in each event that comes.)
    const question: NonNullable<ReturnType<Client['open']['get']>> = { matches: matches.filter((_, i) => !filters[i]!.search), bytes, out, found: 0 };
    c.open.set(id, question);
    holds(8 * bytes);
    const judged = new Map<string, boolean>();
    let [from, cpu, used, n] = [performance.now(), process.cpuUsage(), 0, 0];
    /** (Looking at the clock costs more than looking at a small event.) */
    const enough = (ev: NostrEvent) => (n += 1 + (ev.tags.length >> 3) + (ev.content.length >> 10)) >= 64 && ((n = 0), performance.now() - from > SLICE_MS);
    /** (By what this process has worked, not by the clock: the computer may have other things to do.) */
    const tooMuch = () => {
      const { user, system } = process.cpuUsage(cpu);
      return (used += user + system) > ASK.cpuMs * 1000;
    };
    const again = () => void ([from, cpu] = [performance.now(), process.cpuUsage()]);
    byTime ??= [...store.values()].sort((a, b) => a.created_at - b.created_at);
    for (const [i, m] of matches.entries()) {
      const { since = -Infinity, until, limit = 500 } = filters[i]!;
      const those = new Set<string>();
      for (let at = until === undefined ? byTime.length : upTo(until); at-- > 0 && those.size < Math.min(limit, 500); ) {
        const ev = byTime[at]!;
        if (ev.created_at < since) break;
        if (m(ev)) {
          if (!judged.has(ev.id)) judged.set(ev.id, !refused(ev));
          if (judged.get(ev.id)) found(question, ev, placeOf.get(ev.id)!.bytes), those.add(ev.id);
        }
        if (!enough(ev)) continue;
        if (tooMuch()) return closed('error: that takes too long here: ask for less');
        yield;
        again();
        // Where it was, among what is held now; if that event has gone, at the end of its second (what is found already does not count twice).
        const end = upTo(ev.created_at);
        at = byTime.lastIndexOf(ev, end - 1);
        if (at < 0) at = end;
      }
    }
    for (const x of out.values()) {
      question.found -= x.bytes;
      send(c, ['EVENT', id, x.ev]);
      if (!enough(x.ev)) continue;
      yield;
      again();
    }
    question.out = undefined;
    send(c, ['EOSE', id]);
  }

  await new Promise<void>((r) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', r));
  const addr = server.address() as { port: number };
  return {
    server,
    url: `ws://${opts.host ?? '127.0.0.1'}:${addr.port}`,
    events: () => [...store.values()],
    close: () =>
      new Promise<void>((r) => {
        clients.clear();
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.close(() => r());
      }),
  };
}
