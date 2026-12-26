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
import { checkTicket, parseTicket, ticketKeyId, type Ticket } from '../lib/tickets.ts';
import { mayAsk, plainAddress, saysPrivate } from './address.ts';
import { pubkeyOf, type NostrEvent } from './nostr.ts';
import { receiptEvent, type Receipt } from './retainer-events.ts';

/** What a creator sends to buy capacity (POST /capacity, signed with its Nostr key, the body's hash in the `payload` tag). */
export interface CapacityOrder {
  /** Chosen by the buyer: the same order sent again gets the same receipt and is not paid twice. */
  id: string;
  /** The seeder it is meant for (its Nostr key): any other refuses it before the money is looked at. */
  seller: string;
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
  seller: string;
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
}
export interface ServedTicket extends Ticket {
  n: number;
}
export const NO_CAPACITY = 'no capacity left for this video';
/** Tickets sent in one answer. */
const PAGE = 2000;
/** Longest a seeder promises to hold a video for one payment. */
const MAX_DAYS = 90;
const DAY = 86_400;
type Answer = { status: number; body: string; headers?: Record<string, string> };

export function startCapacity(o: {
  db: StateDb;
  sk: string;
  unit: string;
  url: () => string;
  /** The least taken for a segment now. */
  price: () => number;
  /** Most segments owed at once, over all creators. */
  maxOwed: number;
  /** Why a video not held yet cannot be, if so: asked before any money is taken. */
  room?: (manifestSha256: string) => string | undefined;
  /** Take a token worth at least `amount` after the mint's fee; an error, or nothing. */
  take: (token: string, amount: number) => Promise<string | undefined>;
  /** Get the video and hold it. */
  hold: (manifestSha256: string, sources: string[]) => void;
  log: (m: string) => void;
}) {
  const me = pubkeyOf(o.sk);
  const table = o.db.table<Holding>('capacity-held'); // manifest:creator
  const receipts = o.db.table<NostrEvent>('capacity-receipts'); // creator:id
  const taking = o.db.table<1>('capacity-taking'); // creator:id, while its money is being taken
  const tickets = o.db.table<ServedTicket>('capacity-served'); // manifest:ticket key id:number
  const counts = o.db.table<number>('capacity-counts'); // manifest:ticket key id -> tickets served
  const used = o.db.table<1>('capacity-used'); // ticket key id:nonce
  const bonuses = o.db.table<number>('capacity-bonuses'); // creator:id -> amount
  const buying = new Map<string, Promise<Answer>>();
  const nowSec = () => Math.floor(Date.now() / 1000);
  /** In memory too: asked several times for every request. */
  const held = new Map<string, Map<string, Holding>>();
  const put = (manifest: string, creator: string, h: Holding) => {
    if (!held.has(manifest)) held.set(manifest, new Map());
    held.get(manifest)!.set(creator, h);
    table.put(`${manifest}:${creator}`, h, h.until + 30 * DAY);
  };
  for (const [k, h] of table.all()) {
    const [manifest, creator] = k.split(':') as [string, string];
    if (!held.has(manifest)) held.set(manifest, new Map());
    held.get(manifest)!.set(creator, h);
  }
  const live = (h: Holding | undefined): h is Holding => !!h && h.left > 0 && h.until > Date.now() / 1000;
  const holdingsOf = (manifest: string) => [...(held.get(manifest) ?? [])].filter(([, h]) => live(h));
  const owed = () => {
    let n = 0;
    for (const m of held.values()) for (const h of m.values()) if (live(h)) n += h.left;
    return n;
  };
  const served = (manifest: string, ticketKey: string) => counts.get(`${manifest}:${ticketKeyId(ticketKey)}`) ?? 0;

  /**
   * Take the money of `at` once. A process that ended after taking it and
   * before writing down what it bought finds the note, and the token spent:
   * spent by itself, then, and the order goes through.
   */
  async function takeOnce(at: string, token: string, amount: number): Promise<string | undefined> {
    const interrupted = taking.has(at);
    taking.put(at, 1, nowSec() + MAX_DAYS * DAY);
    const bad = await o.take(token, amount);
    if (bad && interrupted && /spent/i.test(bad)) return undefined;
    if (bad) taking.delete(at);
    return bad;
  }

  async function buy(creator: string, x: CapacityOrder): Promise<Answer> {
    const no = (status: number, error: string) => ({ status, body: JSON.stringify({ error }) });
    const at = `${creator}:${x.id}`;
    const answer = (ev: NostrEvent, before: number) => ({ status: 200, body: JSON.stringify(ev), headers: { 'X-PPK-Served': String(before) } });
    const had = receipts.get(at);
    if (had) return answer(had, served(x.manifestSha256, x.ticketKey));
    const days = (x.until - nowSec()) / DAY;
    if (x.price < o.price()) return no(409, `the price is ${o.price()} ${o.unit} per segment`);
    if (x.until < nowSec() + 60 || days > MAX_DAYS) return no(400, `until: at most ${MAX_DAYS} days ahead`);
    // (Holding a video costs something too: a segment or two would otherwise keep a place for three months.)
    if (x.segments * x.price < Math.ceil(days)) return no(400, `at least 1 ${o.unit} for each day`);
    if (owed() + x.segments > o.maxOwed) return no(409, `room for ${Math.max(0, o.maxOwed - owed())} more segments only`);
    const full = holdingsOf(x.manifestSha256).length ? undefined : o.room?.(x.manifestSha256);
    if (full) return no(409, full);
    const other = held.get(x.manifestSha256)?.get(creator);
    if (live(other) && other.ticketKey !== x.ticketKey) return no(409, 'you hold capacity here under another ticket key');
    const bad = await takeOnce(at, x.token, x.segments * x.price);
    if (bad) return no(400, bad);
    const receipt: Receipt = { id: x.id, contentId: x.contentId, manifestSha256: x.manifestSha256, creator, segments: x.segments, price: x.price, unit: o.unit, until: x.until };
    const ev = receiptEvent(receipt, o.sk);
    const h = held.get(x.manifestSha256)?.get(creator);
    o.db.atomic(() => {
      // What is left of an earlier payment is kept if that has not run out.
      put(x.manifestSha256, creator, { contentId: x.contentId, creator, ticketKey: x.ticketKey, sources: x.sources, left: (live(h) ? h.left : 0) + x.segments, until: Math.max(live(h) ? h.until : 0, x.until) });
      receipts.put(at, ev, x.until + 7 * DAY);
      taking.delete(at);
    });
    o.log(`${creator.slice(0, 8)} bought ${x.segments} segments of ${x.contentId.slice(0, 8)} ahead, for ${x.segments * x.price} ${o.unit}`);
    o.hold(x.manifestSha256, x.sources);
    return answer(ev, served(x.manifestSha256, x.ticketKey));
  }

  async function takeBonus(creator: string, x: BonusPayment): Promise<Answer> {
    const at = `${creator}:${x.id}`;
    if (!bonuses.has(at)) {
      const bad = await takeOnce(at, x.token, x.amount);
      if (bad) return { status: 400, body: JSON.stringify({ error: bad }) };
      bonuses.put(at, x.amount, nowSec() + MAX_DAYS * DAY);
      taking.delete(at);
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
      for (const [creator, h] of holdingsOf(manifest)) put(manifest, creator, { ...h, left: 0 });
    },
    /** Videos owed to creators, and where to get them. */
    videos: () => [...held.keys()].flatMap((manifest) => {
      const hs = holdingsOf(manifest);
      return hs.length ? [{ manifest, sources: [...new Set(hs.flatMap(([, h]) => h.sources))].slice(0, 16) }] : [];
    }),
    /** What can be said of a ticket at no cost: malformed, or used before. */
    refuse(header: string): string | undefined {
      const t = parseTicket(header);
      if (!t) return 'malformed ticket';
      return used.has(`${t.key}:${t.nonce}`) ? 'this ticket was used before' : undefined;
    },
    /** Serve one segment, listed by these manifests, for this ticket? The capacity is taken now. What is wrong, or nothing. */
    spend(manifests: Iterable<string>, header: string): string | undefined {
      const bad = this.refuse(header);
      if (bad) return bad;
      const t = parseTicket(header)!;
      const mine = [...manifests].flatMap((manifest) => holdingsOf(manifest).map(([creator, h]) => ({ manifest, creator, h })));
      if (!mine.length) return NO_CAPACITY;
      // All with this key are one video's: one check, whoever and however many paid for it.
      const at = mine.find((x) => ticketKeyId(x.h.ticketKey) === t.key);
      if (!at) return [...manifests].some((m) => [...(held.get(m)?.values() ?? [])].some((h) => ticketKeyId(h.ticketKey) === t.key)) ? NO_CAPACITY : 'not a ticket for this video';
      if (!checkTicket(t, at.h.ticketKey, me)) return 'not a ticket for this seeder';
      const n = served(at.manifest, at.h.ticketKey) + 1;
      const keep = at.h.until + 365 * DAY;
      o.db.atomic(() => {
        used.put(`${t.key}:${t.nonce}`, 1, keep);
        counts.put(`${at.manifest}:${t.key}`, n, keep);
        tickets.put(`${at.manifest}:${t.key}:${String(n).padStart(12, '0')}`, { nonce: t.nonce, sig: t.sig, n }, at.h.until + 30 * DAY);
        put(at.manifest, at.creator, { ...at.h, left: at.h.left - 1 });
      });
      return undefined;
    },
    async route(req: IncomingMessage, path: string, query: URLSearchParams, send: (s: number, b: string, h?: Record<string, string>) => void | Promise<void>): Promise<void> {
      const json = { 'Content-Type': 'application/json' };
      const ours = (origin: string) => origin === new URL(o.url()).origin;
      const err = (s: number, error: string) => send(s, JSON.stringify({ error }), json);
      if (path === '/capacity' && req.method === 'GET') return send(200, JSON.stringify({ seller: me, price: o.price(), unit: o.unit, room: Math.max(0, o.maxOwed - owed()) }), json);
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
        if (!x || typeof x !== 'object') return err(400, 'malformed order');
        // One at a time for each buyer: the same order sent twice at once is paid once.
        const inTurn = async (f: () => Promise<Answer>) => {
          const run = (buying.get(auth.pubkey) ?? Promise.resolve()).catch(() => undefined).then(f);
          buying.set(auth.pubkey, run as Promise<Answer>);
          const r = await run.finally(() => buying.get(auth.pubkey) === run && buying.delete(auth.pubkey));
          return send(r.status, r.body, { ...json, ...r.headers });
        };
        // (Before the money: whoever put this seeder's address in an offer of its own gets nothing by it, and the buyer keeps its token.)
        if (x.seller !== me) return err(403, 'this order is for another seeder');
        if (path === '/capacity/bonus') {
          const b = x as unknown as BonusPayment;
          if (!/^[0-9a-f]{32}$/.test(b.id) || !/^[0-9a-f]{32}$/.test(b.contentId) || !Number.isSafeInteger(b.amount) || b.amount < 1 || typeof b.token !== 'string') return err(400, 'malformed payment');
          return inTurn(() => takeBonus(auth.pubkey, b));
        }
        const good =
          /^[0-9a-f]{32}$/.test(x.id) && /^[0-9a-f]{32}$/.test(x.contentId) && /^[0-9a-f]{64}$/.test(x.manifestSha256) && /^[0-9a-f]{192}$/.test(x.ticketKey) &&
          Number.isSafeInteger(x.segments) && x.segments > 0 && Number.isSafeInteger(x.price) && x.price >= 0 && Number.isSafeInteger(x.until) && typeof x.token === 'string' &&
          Array.isArray(x.sources) && x.sources.length <= 8 && x.sources.every((s) => typeof s === 'string' && plainAddress(s));
        if (!good) return err(400, 'malformed order');
        const local = saysPrivate(o.url());
        for (const s of x.sources) if (!(await mayAsk(s, local))) return err(400, 'a source this seeder will not ask');
        return inTurn(() => buy(auth.pubkey, x));
      }
      const m = /^\/capacity\/tickets\/([0-9a-f]{32})$/.exec(path);
      if (m && req.method === 'GET') {
        // For buyers. Anyone may buy under a creator's public ticket key, and then reads the same list: a ticket is worth
        // nothing at another seeder, so it can only add to what the creator paid for, not hide or take a delivery.
        const auth = httpAuth(req.headers.authorization, 'GET', path, ours);
        if (typeof auth === 'string') return err(401, auth);
        const after = Math.max(0, Math.floor(Number(query.get('after') ?? 0)) || 0);
        const mine = [...held].flatMap(([manifest, hs]) => [...hs].filter(([c, h]) => c === auth.pubkey && h.contentId === m[1]).map(([, h]) => ({ manifest, h })))[0];
        const out: ServedTicket[] = [];
        for (let n = after + 1; mine && out.length < PAGE; n++) {
          const t = tickets.get(`${mine.manifest}:${ticketKeyId(mine.h.ticketKey)}:${String(n).padStart(12, '0')}`);
          if (!t) break;
          out.push(t);
        }
        return send(200, JSON.stringify({ tickets: out, left: live(mine?.h) ? mine!.h.left : 0 }), json);
      }
      return err(404, 'not found');
    },
  };
}
