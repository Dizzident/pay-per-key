import { createServer, type Server } from 'node:http';
import { appendFile, readFile } from 'node:fs/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { verifyEvent } from 'nostr-tools/pure';
import { isEphemeral, isEvent, isFilter, matchFilter, replaceKey, type Filter, type NostrEvent } from './nostr.ts';
import { checkPow } from '../lib/pow.ts';

export interface RelayOptions {
  name: string;
  port?: number;
  host?: string;
  /** Append accepted events here and reload them on start. */
  dataFile?: string;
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

  function insert(ev: NostrEvent): string | undefined {
    if (store.has(ev.id)) return 'duplicate: already have this event';
    const key = replaceKey(ev);
    if (key) {
      const old = store.get(latest.get(key) ?? '');
      if (old && old.created_at >= ev.created_at) return 'duplicate: have a newer version';
      if (old) store.delete(old.id);
      latest.set(key, ev.id);
    }
    store.set(ev.id, ev);
  }

  if (opts.dataFile) {
    const lines = await readFile(opts.dataFile, 'utf8').then((t) => t.split('\n').filter(Boolean), () => []);
    for (const l of lines) insert(JSON.parse(l) as NostrEvent);
  }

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
        const reason = refused(ev) ?? tooCheap(ev);
        opts.onSubmission?.(ev, !reason, reason ?? '');
        if (reason) {
          log(`${opts.name}: refused kind ${ev.kind} from ${ev.pubkey.slice(0, 8)}: ${reason}`);
          return send(['OK', ev.id, false, reason]);
        }
        if (!isEphemeral(ev.kind)) {
          const dup = insert(ev);
          if (dup) return send(['OK', ev.id, true, dup]);
          if (opts.dataFile) await appendFile(opts.dataFile, JSON.stringify(ev) + '\n');
        }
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
