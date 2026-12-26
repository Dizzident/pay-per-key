/**
 * Capacity a creator buys from a seeder ahead (docs/RETAINERS.md): so many
 * segments of one video, paid now, served later to viewers who hand over a
 * ticket. The seeder's side: taking the payment, serving for tickets, and
 * showing the creator the tickets it served.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { readBody } from '../lib/channel-receiver.ts';
import { httpAuth } from '../lib/http-auth.ts';
import type { StateDb } from '../lib/state-db.ts';
import { checkTicket, parseTicket, type Ticket } from '../lib/tickets.ts';
import type { NostrEvent } from './nostr.ts';
import { receiptEvent, type Receipt } from './retainer-events.ts';

/** What a creator sends to buy capacity (POST /capacity, signed with its Nostr key, the body's hash in the `payload` tag). */
export interface CapacityOrder {
  /** Chosen by the buyer: the same order sent again gets the same receipt and is not paid twice. */
  id: string;
  contentId: string;
  manifestSha256: string;
  /** Where the seeder can fetch the video. */
  sources: string[];
  ticketKey: string;
  segments: number;
  price: number;
  until: number;
  token: string;
}
/** A creator's thanks for a long good run (POST /capacity/bonus, signed like an order). */
export interface BonusPayment {
  /** Chosen by the payer: sent again, it is not taken twice. */
  id: string;
  contentId: string;
  amount: number;
  token: string;
}
interface Holding {
  contentId: string;
  creator: string;
  ticketKey: string;
  sources: string[];
  left: number;
  until: number;
  served: number;
}
export interface ServedTicket extends Ticket {
  n: number;
}
export const NO_CAPACITY = 'no capacity left for this video';
/** Tickets sent in one answer. */
const PAGE = 2000;
/** Longest a seeder promises to hold a video for one payment. */
const MAX_DAYS = 90;

export function startCapacity(o: {
  db: StateDb;
  sk: string;
  unit: string;
  url: () => string;
  price: () => number;
  /** Most segments owed at once, over all creators. */
  maxOwed: number;
  /** Take a token worth at least `amount` after the mint's fee; an error, or nothing. */
  take: (token: string, amount: number) => Promise<string | undefined>;
  /** Get the video and hold it. */
  hold: (manifestSha256: string, sources: string[]) => void;
  log: (m: string) => void;
}) {
  const holdings = o.db.table<Holding>('capacity'); // manifest:creator
  const receipts = o.db.table<NostrEvent>('capacity-receipts'); // creator:id
  const tickets = o.db.table<ServedTicket>('capacity-tickets'); // contentId:creator:number
  const used = o.db.table<1>('capacity-used'); // ticketKey hash:nonce
  const bonuses = o.db.table<number>('capacity-bonuses'); // creator:id -> amount
  const buying = new Map<string, Promise<{ status: number; body: string }>>();
  const live = (h: Holding | undefined): h is Holding => !!h && h.left > 0 && h.until > Date.now() / 1000;
  const holdingsOf = (manifest: string) => holdings.all().filter(([k, h]) => k.startsWith(`${manifest}:`) && live(h));
  const owed = () => holdings.all().reduce((t, [, h]) => t + (live(h) ? h.left : 0), 0);

  async function buy(creator: string, x: CapacityOrder): Promise<{ status: number; body: string }> {
    const no = (status: number, error: string) => ({ status, body: JSON.stringify({ error }) });
    const at = `${creator}:${x.id}`;
    const had = receipts.get(at);
    if (had) return { status: 200, body: JSON.stringify(had) };
    const nowSec = Math.floor(Date.now() / 1000);
    if (x.price < o.price()) return no(409, `the price is ${o.price()} ${o.unit} per segment`);
    if (x.until < nowSec + 60 || x.until > nowSec + MAX_DAYS * 86_400) return no(400, `until: at most ${MAX_DAYS} days ahead`);
    if (owed() + x.segments > o.maxOwed) return no(409, `room for ${Math.max(0, o.maxOwed - owed())} more segments only`);
    const bad = await o.take(x.token, x.segments * x.price);
    if (bad) return no(400, bad);
    const key = `${x.manifestSha256}:${creator}`;
    const receipt: Receipt = { id: x.id, contentId: x.contentId, manifestSha256: x.manifestSha256, creator, segments: x.segments, price: x.price, unit: o.unit, until: x.until };
    const ev = receiptEvent(receipt, o.sk);
    const h = holdings.get(key);
    // What is left of an earlier payment is kept if that has not run out.
    holdings.put(key, { contentId: x.contentId, creator, ticketKey: x.ticketKey, sources: x.sources, left: (live(h) ? h.left : 0) + x.segments, until: Math.max(live(h) ? h.until : 0, x.until), served: h?.served ?? 0 });
    receipts.put(at, ev, x.until + 7 * 86_400);
    o.log(`${creator.slice(0, 8)} bought ${x.segments} segments of ${x.contentId.slice(0, 8)} ahead, for ${x.segments * x.price} ${o.unit}`);
    o.hold(x.manifestSha256, x.sources);
    return { status: 200, body: JSON.stringify(ev) };
  }

  async function takeBonus(creator: string, x: BonusPayment): Promise<{ status: number; body: string }> {
    const at = `${creator}:${x.id}`;
    if (!bonuses.has(at)) {
      const bad = await o.take(x.token, x.amount);
      if (bad) return { status: 400, body: JSON.stringify({ error: bad }) };
      bonuses.put(at, x.amount, Math.floor(Date.now() / 1000) + MAX_DAYS * 86_400);
      o.log(`${creator.slice(0, 8)} paid a loyalty bonus of ${x.amount} ${o.unit} for ${x.contentId.slice(0, 8)}`);
    }
    return { status: 200, body: JSON.stringify({ taken: bonuses.get(at) }) };
  }

  return {
    /** Is this video held for a creator that paid ahead? */
    holds: (manifest: string) => holdingsOf(manifest).length > 0,
    owed,
    /** Nothing more is owed for it: a live stream that is over. */
    release(manifest: string) {
      for (const [k, h] of holdingsOf(manifest)) holdings.put(k, { ...h, left: 0 });
    },
    /** Videos owed to creators, and where to get them. */
    videos: () => holdings.all().filter(([, h]) => live(h)).map(([k, h]) => ({ manifest: k.split(':')[0]!, sources: h.sources })),
    any: () => holdings.all().some(([, h]) => live(h)),
    /** Serve one segment for this ticket? The capacity is taken now. What is wrong, or nothing. */
    spend(manifest: string, header: string): string | undefined {
      const t = parseTicket(header);
      if (!t) return 'malformed ticket';
      const mine = holdingsOf(manifest);
      if (!mine.length) return NO_CAPACITY;
      for (const [key, h] of mine) {
        const id = `${createHash('sha256').update(h.ticketKey).digest('hex').slice(0, 32)}:${t.nonce}`;
        if (used.has(id)) return 'this ticket was used before';
        if (!checkTicket(t, h.ticketKey)) continue;
        used.put(id, 1);
        holdings.put(key, { ...h, left: h.left - 1, served: h.served + 1 });
        tickets.put(`${h.contentId}:${h.creator}:${String(h.served + 1).padStart(12, '0')}`, { ...t, n: h.served + 1 });
        return undefined;
      }
      return 'not a ticket for this video';
    },
    async route(req: IncomingMessage, path: string, query: URLSearchParams, send: (s: number, b: string, h?: Record<string, string>) => void | Promise<void>): Promise<void> {
      const json = { 'Content-Type': 'application/json' };
      const ours = (origin: string) => origin === new URL(o.url()).origin;
      const err = (s: number, error: string) => send(s, JSON.stringify({ error }), json);
      if (path === '/capacity' && req.method === 'GET') return send(200, JSON.stringify({ price: o.price(), unit: o.unit, room: Math.max(0, o.maxOwed - owed()) }), json);
      if ((path === '/capacity' || path === '/capacity/bonus') && req.method === 'POST') {
        const auth = httpAuth(req.headers.authorization, 'POST', path, ours);
        if (typeof auth === 'string') return err(401, auth);
        const raw = await readBody(req, 256 * 1024);
        if (auth.tags.find((t) => t[0] === 'payload')?.[1] !== createHash('sha256').update(raw).digest('hex')) return err(401, 'signed for another body');
        let x: CapacityOrder;
        try {
          x = JSON.parse(raw) as CapacityOrder;
        } catch {
          return err(400, 'malformed order');
        }
        // One at a time for each buyer: the same order sent twice at once is paid once.
        const inTurn = async (f: () => Promise<{ status: number; body: string }>) => {
          const run = (buying.get(auth.pubkey) ?? Promise.resolve()).catch(() => undefined).then(f);
          buying.set(auth.pubkey, run as Promise<{ status: number; body: string }>);
          const r = await run.finally(() => buying.get(auth.pubkey) === run && buying.delete(auth.pubkey));
          return send(r.status, r.body, json);
        };
        if (path === '/capacity/bonus') {
          const b = x as unknown as BonusPayment;
          if (!b || !/^[0-9a-f]{32}$/.test(b.id) || !/^[0-9a-f]{32}$/.test(b.contentId) || !Number.isSafeInteger(b.amount) || b.amount < 1 || typeof b.token !== 'string') return err(400, 'malformed payment');
          return inTurn(() => takeBonus(auth.pubkey, b));
        }
        const good =
          /^[0-9a-f]{32}$/.test(x.id) && /^[0-9a-f]{32}$/.test(x.contentId) && /^[0-9a-f]{64}$/.test(x.manifestSha256) && /^[0-9a-f]{192}$/.test(x.ticketKey) &&
          Number.isSafeInteger(x.segments) && x.segments > 0 && Number.isSafeInteger(x.price) && x.price >= 0 && Number.isSafeInteger(x.until) && typeof x.token === 'string' &&
          Array.isArray(x.sources) && x.sources.length <= 8 && x.sources.every((s) => typeof s === 'string' && /^https?:\/\//.test(s));
        if (!good) return err(400, 'malformed order');
        return inTurn(() => buy(auth.pubkey, x));
      }
      const m = /^\/capacity\/tickets\/([0-9a-f]{32})$/.exec(path);
      if (m && req.method === 'GET') {
        // The buyer's only: whoever has a ticket could show it as one they served. (So the request must name this server too.)
        const auth = httpAuth(req.headers.authorization, 'GET', path, ours);
        if (typeof auth === 'string') return err(401, auth);
        const after = Math.max(0, Math.floor(Number(query.get('after') ?? 0)) || 0);
        const out: ServedTicket[] = [];
        for (let n = after + 1; out.length < PAGE; n++) {
          const t = tickets.get(`${m[1]}:${auth.pubkey}:${String(n).padStart(12, '0')}`);
          if (!t) break;
          out.push(t);
        }
        const h = holdings.all().find(([, y]) => y.contentId === m[1] && y.creator === auth.pubkey)?.[1];
        return send(200, JSON.stringify({ tickets: out, left: live(h) ? h.left : 0 }), json);
      }
      return err(404, 'not found');
    },
  };
}
