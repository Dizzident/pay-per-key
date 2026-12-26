import { createServer, type Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { verifyEvent } from 'nostr-tools/pure';
import { isEphemeral, isEvent, isFilter, matchFilter, replaceKey, type Filter, type NostrEvent } from './nostr.ts';
import { jsonLines, lineFile } from '../lib/json-lines.ts';
import { checkPow } from '../lib/pow.ts';

export interface RelayOptions {
  name: string;
  port?: number;
  host?: string;
  /** Append accepted events here and reload them on start. */
  dataFile?: string;
  /**
   * The most it holds, in bytes (64 MB unless said). When it is full, room is
   * made from the day on which most arrived, the oldest of that day first:
   * so a flood displaces itself, not what came on other days, and the relay
   * takes new events again with nobody looking after it.
   */
  maxBytes?: number;
  /** Events that are never given up for room (a site's: those of the creators it names). */
  lasting?: (ev: NostrEvent) => boolean;
  /** Pubkeys this relay refuses to carry: a stand-in for a relay that deplatforms someone. */
  blockedAuthors?: string[];
  /**
   * A site's curation policy: returns a refusal reason, or undefined to accept.
   * Applied when an event is published, and again when events are read, so a
   * site's policy changes take effect for what it already stores.
   */
  accept?: (ev: NostrEvent, ctx: { hasAddress: (address: string) => boolean; eventsOfKinds: (kinds: number[]) => NostrEvent[] }) => string | undefined;
  /**
   * NIP-13: least proof of work, in bits, per event kind (kinds not listed
   * need none), or a function returning the table now (a site's policy, which
   * can change). The event must commit to at least this target in its nonce
   * tag and meet it. Checked when an event is published; advertised in the
   * NIP-11 document as `limitation.min_pow_by_kind` (NIP-11's own
   * `min_pow_difficulty` is one number for every kind).
   */
  minPow?: Record<number, number> | (() => Record<number, number>);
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
  const subs = new Map<WebSocket, Map<string, Filter[]>>();
  const ctx = {
    hasAddress: (a: string) => latest.has(a) && store.has(latest.get(a)!),
    /** Stored events of these kinds (e.g. key-chain events, to check who speaks for whom). */
    eventsOfKinds: (kinds: number[]) => [...store.values()].filter((e) => kinds.includes(e.kind)),
  };
  const refused = (ev: NostrEvent) => (blocked.has(ev.pubkey) ? 'blocked: this relay does not carry this author' : opts.accept?.(ev, ctx));
  const powTable = () => (typeof opts.minPow === 'function' ? opts.minPow() : opts.minPow) ?? {};
  /** Only on publish: raising a minimum does not hide what was posted under the old one. */
  const tooCheap = (ev: NostrEvent) => {
    const min = powTable()[ev.kind] ?? 0;
    return min > 0 && !opts.powExempt?.(ev) ? checkPow(ev, min) : undefined;
  };

  const FULL = 'error: this relay is full';
  const maxBytes = opts.maxBytes ?? 64_000_000;
  const today = () => Math.floor(Date.now() / 86_400_000);
  /** What arrived on each day (0: before days were written down), in order. */
  const days = new Map<number, { bytes: number; ids: Set<string> }>();
  const dayOf = new Map<string, number>();
  const remove = (ev: NostrEvent) => {
    const n = bytesOf(ev);
    const [day, key] = [dayOf.get(ev.id)!, replaceKey(ev)];
    const d = days.get(day)!;
    d.bytes -= n;
    d.ids.delete(ev.id);
    if (!d.ids.size) days.delete(day);
    dayOf.delete(ev.id);
    store.delete(ev.id);
    if (key && latest.get(key) === ev.id) latest.delete(key);
    held -= n;
  };
  /** Room for `more` bytes; false if all that is held stays. */
  const makeRoom = (more: number): boolean => {
    if (more > maxBytes) return false;
    if (held + more <= maxBytes) return true;
    for (const [, d] of [...days].sort(([, a], [, b]) => b.bytes - a.bytes))
      for (const id of d.ids) {
        const ev = store.get(id)!;
        if (opts.lasting?.(ev)) continue;
        remove(ev);
        if (held + more <= maxBytes) return true;
      }
    return false;
  };
  const bytesOf = (ev: NostrEvent) => JSON.stringify(ev).length;
  let held = 0;
  function insert(ev: NostrEvent, day = today()): string | undefined {
    if (store.has(ev.id)) return 'duplicate: already have this event';
    const key = replaceKey(ev);
    const old = key ? store.get(latest.get(key) ?? '') : undefined;
    if (old && old.created_at >= ev.created_at) return 'duplicate: have a newer version';
    const n = bytesOf(ev);
    // (A new version has the room of the old one, and its day: publishing again is no way out of a crowded day.)
    if (old) (day = dayOf.get(old.id)!), remove(old);
    if (!makeRoom(n)) {
      if (old) insert(old, day);
      return FULL;
    }
    held += n;
    if (!days.has(day)) days.set(day, { bytes: 0, ids: new Set() });
    const d = days.get(day)!;
    d.bytes += n;
    d.ids.add(ev.id);
    dayOf.set(ev.id, day);
    if (key) latest.set(key, ev.id);
    store.set(ev.id, ev);
  }

  // The file: events, and before each day's a line {"day":n}. Written anew when more than half of it is no longer held.
  let [written, writtenDay] = [0, 0];
  if (opts.dataFile)
    for await (const x of jsonLines<NostrEvent | { day: number }>(opts.dataFile)) {
      if ('id' in x) insert(x, writtenDay), (written += bytesOf(x));
      else if (Number.isInteger(x.day)) writtenDay = x.day;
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
    const day = dayOf.get(ev.id);
    if (!file || day === undefined) return;
    if (written > 2 * held + 1_000_000) {
      [written, writtenDay] = [held, -1]; // (what comes next names its day again)
      return file.rewrite(lines());
    }
    written += bytesOf(ev);
    if (day !== writtenDay) {
      writtenDay = day;
      await Promise.all([file.add({ day }), file.add(ev)]); // (asked for at once, so nothing comes between the two)
    } else await file.add(ev);
  };

  const server = createServer((req, res) => {
    // NIP-11 relay information document.
    res.writeHead(200, { 'Content-Type': 'application/nostr+json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' });
    const pow = Object.fromEntries(Object.entries(powTable()).filter(([, d]) => d > 0));
    const limitation = Object.keys(pow).length ? { min_pow_by_kind: pow } : {};
    res.end(JSON.stringify({ name: opts.name, description: 'pay-per-key demo relay', supported_nips: [1, 11, 13, 50], software: 'pay-per-key/tube', limitation }));
  });
  const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });

  wss.on('connection', (ws, req) => {
    const conn = { remoteAddress: req.socket.remoteAddress, remotePort: req.socket.remotePort };
    subs.set(ws, new Map());
    const send = (msg: unknown[]) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));
    ws.on('close', () => subs.delete(ws));
    // (An error here would end the process, and with it all else that runs in it: a whole site. Review 55, M6.)
    ws.on('message', (raw) => void onMessage(raw).catch((e: Error) => (log(`${opts.name}: ${e.message}`), send(['NOTICE', 'error: could not handle that message']))));
    ws.on('error', () => ws.terminate());
    const onMessage = async (raw: unknown) => {
      let msg: unknown[];
      try {
        msg = JSON.parse(String(raw)) as unknown[];
        if (!Array.isArray(msg)) throw new Error();
      } catch {
        return send(['NOTICE', 'invalid: not a JSON array']);
      }
      opts.inspect?.(msg, conn);
      if (msg[0] === 'EVENT') {
        const ev = msg[1] as NostrEvent;
        if (!isEvent(ev) || !verifyEvent(ev)) return send(['OK', String((ev as NostrEvent | null)?.id ?? ''), false, 'invalid: bad signature or id']);
        const no = refused(ev) ?? tooCheap(ev);
        const dup = no || isEphemeral(ev.kind) ? undefined : insert(ev);
        const reason = no ?? (dup === FULL ? dup : undefined);
        opts.onSubmission?.(ev, !reason, reason ?? '');
        if (reason) {
          log(`${opts.name}: refused kind ${ev.kind} from ${ev.pubkey.slice(0, 8)}: ${reason}`);
          return send(['OK', ev.id, false, reason]);
        }
        if (dup) return send(['OK', ev.id, true, dup]);
        if (!isEphemeral(ev.kind)) await keep(ev);
        send(['OK', ev.id, true, '']);
        for (const [other, s] of subs)
          for (const [id, filters] of s)
            if (filters.some((f) => matchFilter(f, ev)) && other.readyState === other.OPEN) other.send(JSON.stringify(['EVENT', id, ev]));
      } else if (msg[0] === 'REQ' && typeof msg[1] === 'string') {
        const id = msg[1];
        const filters = msg.slice(2) as Filter[];
        if (!filters.every(isFilter)) return send(['CLOSED', id, 'invalid: malformed filter']);
        subs.get(ws)?.set(id, filters);
        const out = new Map<string, NostrEvent>();
        for (const f of filters) {
          const matches = [...store.values()]
            .filter((ev) => matchFilter(f, ev) && !refused(ev))
            .sort((a, b) => b.created_at - a.created_at)
            .slice(0, Math.min(f.limit ?? 500, 500));
          for (const ev of matches) out.set(ev.id, ev);
        }
        for (const ev of out.values()) send(['EVENT', id, ev]);
        send(['EOSE', id]);
      } else if (msg[0] === 'CLOSE' && typeof msg[1] === 'string') {
        subs.get(ws)?.delete(msg[1]);
      } else {
        send(['NOTICE', `unsupported message ${String(msg[0])}`]);
      }
    };
  });

  await new Promise<void>((r) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', r));
  const addr = server.address() as { port: number };
  return {
    server,
    url: `ws://${opts.host ?? '127.0.0.1'}:${addr.port}`,
    events: () => [...store.values()],
    close: () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.close(() => r());
      }),
  };
}
