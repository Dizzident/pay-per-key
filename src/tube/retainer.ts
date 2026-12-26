/**
 * A creator's retainers, run without the creator (docs/RETAINERS.md). For
 * each video, over and over: find the seeders that offer it, test them as a
 * viewer would, buy capacity ahead from those that meet the creator's
 * policy, tell viewers who they are, count what they deliver by the tickets
 * viewers gave them, buy more from those that are used, and drop those that
 * fail. The creator sets the policy and the budget; nothing else needs a
 * decision.
 */
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { decodePaymentRequest } from '@cashu/cashu-ts';
import { effectivePrice, failureChance } from '../lib/market.ts';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { liveManifest, liveSegment, liveStaleSeconds, verifyLiveStart, type LiveWindow } from '../lib/live.ts';
import { levelCount, segmentAt, verifyManifest, type Manifest, type SignedManifest } from '../lib/manifest.ts';
import { StateDb } from '../lib/state-db.ts';
import { checkOwnTicket, ownTicket, packTickets, ticketHeader, ticketPublic, ticketSecret, type Ticket } from '../lib/tickets.ts';
import type { ViewerWallet } from '../lib/viewer-wallet.ts';
import { authHeader } from '../lib/http-auth.ts';
import { defaultGateway, pinScope, pinsFromTags, type OhttpClient, type PinnedKey } from '../lib/ohttp.ts';
import { mayAsk, plainAddress, saysPrivate } from './address.ts';
import { readAtMost } from './backup.ts';
import { NO_CAPACITY, type BonusPayment, type CapacityOrder, type ServedTicket } from './capacity.ts';
import { KIND, parseSeedOffer, pubkeyOf, uploadBlob, type NostrEvent, type RelayPool } from './nostr.ts';
import { addUp, parseReceipt, parseRecord, parseRetainerList, recordEvent, retainerListEvent, type SellerPeriod, type Sums } from './retainer-events.ts';

/** What a creator asks of a seeder, and how much it will pay. */
export interface RetainerPolicy {
  /** Most spent in any 24 hours, on capacity and tests together, over all videos. */
  budgetPerDay: number;
  /** Seeders retained for each video. */
  maxSeeders: number;
  /** Most paid per segment; never more than the video's key sells for, or a seeder would earn by buying keys itself. */
  maxPrice: number;
  /**
   * Segments bought the first time; doubled each time they are used up, to at
   * most `maxSegments`. What a seeder has been paid for and not served yet
   * never exceeds this and what its deliveries have left the creator (the
   * key's price less the seeder's, for each): so no seeder gains more than a
   * first purchase by using its own tickets, or by leaving.
   */
  firstSegments: number;
  maxSegments: number;
  /** Segments bought the first time for a live stream, where every viewer wants the same ones at once. */
  liveSegments: number;
  /** How long bought capacity is good for (days; one at most for a live stream). */
  days: number;
  /** Mean time between tests of one seeder (seconds); each comes at a random moment. */
  testEverySec: number;
  /** Tests before a first retainer, and the least share of the last 20 that must pass. */
  minTests: number;
  minPass: number;
  /** Slowest acceptable median answer (ms). */
  maxMs: number;
  /** Segments delivered to viewers (by their tickets) before it gets more than `firstSegments`. */
  minDelivered: number;
  /** Other creators (Nostr keys) whose retainers count here as endorsements: each stands for one test, and for passed ones in the score. */
  trust: string[];
  /** Trusted creators that must retain a seeder before this one does (0: none). */
  minEndorsements: number;
  /**
   * A video published in the last so many days and not offered by enough good
   * seeders yet gets some of those that proved themselves on this creator's
   * other videos, or that a trusted creator retains now (0: never).
   */
  newVideoDays: number;
  /**
   * Loyalty bonus: so many percent of its price for each segment a seeder
   * delivered, paid after every `bonusDays` in a row on the list and lost if
   * it is dropped. Price and bonus together never exceed what the video's key
   * sells for: above that, a seeder would earn by buying keys itself.
   */
  bonusPct: number;
  bonusDays: number;
  /** Time between records (seconds). */
  recordEverySec: number;
  /** How long one that failed is left alone (seconds). */
  restSec: number;
}
export const DEFAULT_POLICY: RetainerPolicy = {
  budgetPerDay: 200, maxSeeders: 3, maxPrice: 2, firstSegments: 20, maxSegments: 2000, liveSegments: 60, days: 7, testEverySec: 3600, minTests: 3, minPass: 0.9, maxMs: 8000,
  minDelivered: 10, trust: [], minEndorsements: 0, newVideoDays: 7, bonusPct: 10, bonusDays: 30, recordEverySec: 86_400, restSec: 86_400,
};

/** The policy, if every number in it makes sense; an error that says what does not. */
export function checkPolicy(p: RetainerPolicy): RetainerPolicy {
  for (const [k, v] of Object.entries(DEFAULT_POLICY)) {
    const x = p[k as keyof RetainerPolicy];
    if (Array.isArray(v) ? !Array.isArray(x) || !x.every((y) => /^[0-9a-f]{64}$/.test(y)) : !(typeof x === 'number' && Number.isFinite(x) && x >= 0)) throw new Error(`${k}: ${Array.isArray(v) ? 'a list of public keys (hex)' : 'a number, zero or more'}`);
  }
  return Object.fromEntries(Object.keys(DEFAULT_POLICY).map((k) => [k, p[k as keyof RetainerPolicy]])) as unknown as RetainerPolicy;
}

export interface RetainedVideo {
  manifest: Manifest;
  manifestSha256: string;
  /** Mirrors that hold it, by base address: where a seeder gets it, and where ticket files go. */
  sources: string[];
  /** A live stream (its `manifest.segments`: some that a seeder following it should hold now), and whether it is over. */
  live?: { ended: boolean; price: number };
}
/** The videos in a creator's folder. */
export async function ownVideos(creatorDir: string, sources: string[]): Promise<RetainedVideo[]> {
  const out: RetainedVideo[] = [];
  for (const id of await readdir(join(creatorDir, 'public')).catch(() => [] as string[])) {
    try {
      const raw = await readFile(join(creatorDir, 'public', id, 'manifest.json'));
      const check = verifyManifest(JSON.parse(raw.toString('utf8')) as SignedManifest);
      if (check.ok) out.push({ manifest: check.manifest, manifestSha256: createHash('sha256').update(raw).digest('hex'), sources });
    } catch {
      // none, or being written: seen at the next look
    }
  }
  return out;
}

/** The live streams in a creator's folder: those on air, and for an hour after, to settle their count. */
export async function ownStreams(creatorDir: string, sources: string[]): Promise<RetainedVideo[]> {
  const out: RetainedVideo[] = [];
  for (const id of await readdir(join(creatorDir, 'public')).catch(() => [] as string[])) {
    const dir = join(creatorDir, 'public', id);
    const at = (await stat(join(dir, 'live.json')).catch(() => undefined))?.mtimeMs ?? 0;
    if (at < Date.now() - 3_600_000) continue; // (written at each segment)
    try {
      const raw = await readFile(join(dir, 'start.json'));
      const w = JSON.parse(await readFile(join(dir, 'live.json'), 'utf8')) as LiveWindow;
      const start = verifyLiveStart(w.start);
      if (!start.ok || !w.entries.length) continue;
      const ended = !!w.end || Date.now() - at > 1000 * liveStaleSeconds(start.value);
      // Not the newest two: a seeder may still be copying those.
      const segments = w.entries.slice(-12, -2).map((e) => liveSegment(e.body, start.value));
      out.push({ manifest: { ...liveManifest(start.value), segments }, manifestSha256: createHash('sha256').update(raw).digest('hex'), sources, live: { ended, price: start.value.price } });
    } catch {
      // being written, or not a stream
    }
  }
  return out;
}

interface Test {
  ok: boolean;
  ms: number;
}
/** What a test came to: no result (busy, no money), the video is not there, or it says all that was paid for is used. */
type Tested = Test | 'skip' | 'absent' | 'used';
interface Seller {
  name?: string;
  url: string;
  price: number;
  offerUntil: number;
  /** The OHTTP keys it signed itself, by gateway. */
  keys?: Record<string, PinnedKey[]>;
  /** First seen: one that is not bought from within a day makes way for others. */
  added: number;
  recent: Test[];
  nextTest: number;
  /** Looks in a row that gave no result. */
  skips?: number;
  /** Set while it holds capacity bought from us. */
  retained?: { since: number; receipt: NostrEvent; bought: number; left: number; until: number; at: number; /** `delivered` when it was bought. */ from: number };
  /** Bought from at least once: part of the record from then on. */
  known?: boolean;
  /** Chosen for its work elsewhere, before it offered this video. */
  invited?: boolean;
  /** At a new address: tested there again before anything signed goes to it. */
  moved?: boolean;
  /** It said all that was paid for is used: its tickets must show it. */
  saysUsed?: boolean;
  /** Being paid: kept until its receipt is here, or the money is on its way back. */
  order?: CapacityOrder & { cost: number; tries: number; at: number; row: string };
  /** Orders refused in a row: asked again after ever longer. */
  refused?: number;
  /** Its unbroken run here, and the bonus earned in it (thousandths). */
  loyal?: { since: number; earned: number };
  /** A bonus on its way: kept until the seeder has it, or the money is on its way back. */
  bonus?: BonusPayment & { cost: number; tries: number; row: string };
  /** Paid since the last record. */
  bonusPaid?: number;
  restUntil: number;
  /** Tickets read from it so far, and delivered to viewers in all. */
  cursor: number;
  delivered: number;
  /** Since the last record. */
  tests: number;
  passed: number;
  times: number[];
  bought: number;
}
interface VideoState {
  /** The keys all of this was done with; with others, a new chain starts. */
  by?: string;
  seq: number;
  head?: string;
  /** Is it known what this creator's records on the relays say? (A folder may be lost and the keys restored.) */
  resumed?: boolean;
  waitingSince?: number;
  /** What the records so far add up to. */
  sums?: Sums[];
  /** The chain signed with the creator's earlier key. */
  after?: { creator: string; head: string };
  recordedAt: number;
  sellers: Record<string, Seller>;
  /** A record signed and not yet on a relay: sent again as it is, never made anew (two with one number would be two stories). */
  sending?: NostrEvent;
  listed?: string;
  listedAt: number;
}
const RECENT = 20;
const DAY = 86_400;
/** While no viewer uses a seeder, it is tested so many times less often: its tests are paid out of what was bought for viewers. */
const IDLE = 24;
/** Pages of tickets read from one seeder in one look, and the time for it. */
const PAGES = 5;
const COLLECT_MS = 20_000;
/** Sellers in one record. */
const IN_RECORD = 100;
const median = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)]! : undefined);
const passRate = (s: Seller) => (s.recent.length ? s.recent.filter((t) => t.ok).length / s.recent.length : 0);
const speed = (s: Seller) => median(s.recent.filter((t) => t.ok).map((t) => t.ms)) ?? Infinity;
const shuffled = <T>(a: T[]): T[] => a.map((x) => [Math.random(), x] as const).sort((x, y) => x[0] - y[0]).map(([, x]) => x);

export async function startRetainerAgent(o: {
  nostrSk: string;
  /** The secret the key server signs tickets with (KeyServerOptions.ticketSk). */
  ticketSk: string;
  /** Used by one agent at a time: a second is refused (LeaseHeld). */
  dbFile: string;
  relays: RelayPool;
  wallet: ViewerWallet;
  /**
   * How the tests are sent: through the OHTTP relay, as viewers' requests go
   * with the keys from each seeder's signed offer. Without it, straight from
   * here, and then a seeder that knows this address, from the orders it gets,
   * can tell a test from a viewer.
   */
  testVia?: OhttpClient;
  videos: () => Promise<RetainedVideo[]>;
  /** Or where to read it: asked before every round, so the creator can change it at any time. */
  policy?: Partial<RetainerPolicy> | (() => Promise<Partial<RetainerPolicy>>);
  /** Mean time between rounds, which come at random moments; 0: only when `tick()` is called. */
  checkMs?: number;
  log?: (m: string) => void;
}) {
  const policy: RetainerPolicy = { ...DEFAULT_POLICY };
  const readPolicy = async () => void Object.assign(policy, checkPolicy({ ...DEFAULT_POLICY, ...(typeof o.policy === 'function' ? await o.policy() : o.policy) }));
  await readPolicy();
  const log = o.log ?? (() => undefined);
  const me = pubkeyOf(o.nostrSk);
  let stopped = false;
  const db = new StateDb(o.dbFile);
  const lease = await db.takeLease('retainers', { alive: () => !stopped, onLost: () => ((stopped = true), log('another agent has taken over: this one stops')) }).catch((e: Error) => {
    db.close();
    throw e;
  });
  const videosDb = db.table<VideoState>('retainer-videos');
  const seen = db.table<1 | 2>('retainer-tickets'); // nonces: 1 counted, 2 made by us for tests
  const pending = db.table<Ticket>('retainer-pending'); // contentId:seller:nonce, delivered since the last record
  const spending = db.table<number>('retainer-spent'); // time:random:kind -> amount
  const avoid = db.table<1>('retainer-avoid'); // contentId:seller, until it expires
  const owed = db.table<{ token: string; cost: number; row: string; who: string }>('retainer-owed'); // tokens to take back
  const unsent = db.table<{ ev: NostrEvent; missing: string[] }>('retainer-unsent'); // events some relay does not have
  const files = db.table<{ data: string; sources: string[]; check: number }>('retainer-files'); // published ticket files, by hash
  const nowSec = () => Math.floor(Date.now() / 1000);

  // ---- money

  /** `new`: on a seeder that has delivered nothing yet, a test or (`first`) a purchase. */
  type Kind = 'known' | 'new' | 'first';
  const spent = (kinds?: Kind[]) => spending.all().reduce((t, [k, v]) => (Number(k.split(':')[0]) > nowSec() - DAY && (!kinds || kinds.includes((k.split(':')[2] ?? 'known') as Kind)) ? t + v : t), 0);
  const spentToday = () => spent();
  /**
   * Set an amount aside, before the money moves: undefined if the budget has
   * no room for it. Names cost nothing, so all seeders that have delivered
   * nothing share half of it (always enough for one first purchase).
   */
  function reserve(amount: number, kind: Kind): string | undefined {
    if (spent() + amount > policy.budgetPerDay) return undefined;
    if (kind !== 'known' && spent(['new', 'first']) + amount > policy.budgetPerDay / 2 && (kind === 'new' || spent(['first']) > 0)) return undefined;
    const row = `${nowSec()}:${randomBytes(4).toString('hex')}:${kind}`;
    spending.put(row, amount, nowSec() + 90_000);
    return row;
  }
  /** What it came to in the end. (A row a day old is gone: money back then is no budget for today.) */
  const settle = (row: string, amount: number) => void (spending.has(row) && spending.put(row, Math.max(0, amount), Number(row.split(':')[0]) + 90_000));

  /** Take a token back that was given to `who`; asked again at each round until the mint says it is back, or spent. */
  async function takeBack(id: string): Promise<'back' | 'spent' | 'unsure'> {
    const x = owed.get(id);
    if (!x) return 'unsure';
    const r = await o.wallet.takeBack(x.token).catch(() => ({ unsure: '' }));
    if ('unsure' in r) return 'unsure';
    owed.delete(id);
    if ('back' in r) settle(x.row, x.cost - r.back);
    log(`${x.who}: ${'back' in r ? 'the money is back' : `${x.cost} ${o.wallet.unit} lost`}`);
    return 'back' in r ? 'back' : 'spent';
  }

  // ---- tests

  /** Our own network is one machine: then, and only then, are private addresses asked. */
  const local = o.relays.urls.every((u) => saysPrivate(u.replace(/^ws/, 'http')));
  /** Exponential gaps: when the last test was says nothing about when the next will be. */
  const gap = () => policy.testEverySec * -Math.log(1 - Math.random());
  const clients = new Map<string, { keys: string; client: OhttpClient }>();
  /** A test's request: through the relay, with the keys this seeder signed and no others. */
  function secretly(id: string, s: Seller, url: string, init: RequestInit): Promise<Response> {
    if (!o.testVia) return fetch(url, init);
    const keys = JSON.stringify(s.keys ?? {});
    let c = clients.get(id);
    if (c?.keys !== keys) {
      if (clients.size > 500) clients.clear();
      clients.set(id, (c = { keys, client: o.testVia.withKeys(s.keys ?? {}) }));
    }
    return c!.client.fetch(url, init);
  }
  /** Does the relay the tests go through answer at all? If not, no test says anything of a seeder. */
  const relayUp = async () => !o.testVia || fetch(o.testVia.relay, { signal: AbortSignal.timeout(5_000) }).then((r) => (void r.body?.cancel(), true), () => false);

  const usable = (s: Seller) => !!s.retained && s.retained.left > 0 && s.retained.until > nowSec() + 60;
  const idle = (s: Seller) => !!s.retained && s.delivered === s.retained.from;

  /** Buy one random segment as any viewer does, or, once retained, for a ticket like a viewer's. */
  async function test(v: RetainedVideo, id: string, s: Seller, sk: Uint8Array, most: number): Promise<Tested> {
    const m = v.manifest;
    if (!m.segments.length) return 'skip'; // a stream that has just begun
    const seg = segmentAt(m, randomInt(levelCount(m)), randomInt(m.segments.length))!;
    const url = `${s.url}/${seg.cipherSha256}`;
    const fresh = !!s.retained && nowSec() - s.retained.at < 120; // it may still be copying the video
    const signal = () => AbortSignal.timeout(30_000);
    const right = async (res: Response) => {
      const b = await readAtMost(res, 64 << 20);
      return !!b && createHash('sha256').update(b).digest('hex') === seg.cipherSha256;
    };
    const failed = async (): Promise<Tested> => ((await relayUp()) ? { ok: false, ms: 0 } : 'skip');
    try {
      // (The last quarter of what no viewer has used yet is kept for viewers.)
      if (usable(s) && !(idle(s) && s.retained!.left <= s.retained!.bought / 4)) {
        const t = ownTicket(sk, id);
        seen.put(t.nonce, 2);
        const t0 = performance.now();
        const res = await secretly(id, s, url, { headers: { 'X-PPK-Ticket': ticketHeader(t, ticketPublic(sk)) }, signal: signal() });
        if (res.status === 404 && fresh) return 'skip';
        if (res.status === 409 && new TextDecoder().decode(await readAtMost(res, 1000)) === NO_CAPACITY) return 'used';
        return { ok: res.status === 200 && (await right(res)), ms: performance.now() - t0 };
      }
      const ask = await secretly(id, s, url, { signal: signal() });
      void ask.body?.cancel();
      if (ask.status === 404) return fresh ? 'skip' : 'absent';
      if (ask.status === 503) return 'skip'; // busy: it has taken no money for this
      const pr = ask.status === 402 ? decodePaymentRequest(ask.headers.get('X-Cashu') ?? '') : undefined;
      const price = pr?.amount?.toNumber() ?? NaN;
      if (!pr || pr.unit !== m.unit || (pr.mints && !pr.mints.includes(o.wallet.mintUrl)) || !(price > 0 && price <= Math.min(s.price, most))) return { ok: false, ms: 0 };
      const row = reserve(price + 2, s.delivered ? 'known' : 'new');
      if (!row) return 'skip';
      const paid = await o.wallet.pay(price).catch(() => undefined);
      settle(row, paid?.cost ?? 0);
      if (!paid) return 'skip'; // our wallet or the mint, not the seeder
      const t0 = performance.now();
      let ok = false;
      let ms = 0;
      try {
        const res = await secretly(id, s, url, { headers: { 'X-Cashu': paid.token }, signal: signal() });
        ok = res.status === 200 && (await right(res));
        ms = performance.now() - t0;
      } finally {
        if (!ok) {
          const key = randomBytes(8).toString('hex');
          owed.put(key, { token: paid.token, cost: paid.cost, row, who: `a test of ${s.name ?? id.slice(0, 8)}` }, nowSec() + 30 * DAY);
          await takeBack(key);
        }
      }
      return ok ? { ok, ms } : await failed();
    } catch {
      return failed();
    }
  }

  /** No longer endorsed, whatever is left of its capacity, and left alone for a while. */
  function drop(id: string, s: Seller, why: string) {
    if (s.retained) log(`${s.name ?? id.slice(0, 8)} dropped: ${why}`);
    Object.assign(s, { retained: undefined, loyal: undefined, recent: [], saysUsed: undefined, restUntil: nowSec() + policy.restSec });
  }
  function count(id: string, s: Seller, t: Test) {
    s.recent = [...s.recent, t].slice(-RECENT);
    s.tests++;
    if (t.ok) s.passed++, s.times.push(Math.round(t.ms));
    // Two failures among the last tests and below the bar.
    if (s.recent.filter((x) => !x.ok).length >= 2 && passRate(s) < policy.minPass) drop(id, s, `passed ${Math.round(passRate(s) * 100)}% of its last ${s.recent.length} tests`);
  }

  // ---- what is signed with the creator's key: only to addresses that passed the tests

  const headers = (method: string, url: string, body?: string) => ({ Authorization: authHeader(method, url, o.nostrSk, body === undefined ? [] : [['payload', createHash('sha256').update(body).digest('hex')]]) });
  /** The whole answer, or none: one cut off says nothing. */
  async function post(url: string, body: string) {
    try {
      const res = await fetch(url, { method: 'POST', redirect: 'error', headers: { ...headers('POST', url, body), 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(60_000) });
      const answer = await readAtMost(res, 1 << 20);
      return { status: res.status, text: answer ? new TextDecoder().decode(answer) : '', served: res.headers.get('X-PPK-Served') };
    } catch {
      return undefined;
    }
  }

  /** Send an order, or send it again: the seeder takes the money of one id once. */
  async function place(s: Seller, id: string, save: () => void) {
    const x = s.order!;
    x.tries++;
    save();
    const { cost, tries, at, row, ...order } = x;
    const old = nowSec() - at > DAY;
    const res = old ? undefined : await post(`${s.url}/capacity`, JSON.stringify(order));
    if (res?.status === 200) {
      let ev: NostrEvent | undefined;
      try {
        ev = JSON.parse(res.text) as NostrEvent;
      } catch {
        // no receipt
      }
      const r = ev && parseReceipt(ev);
      if (ev && r && r.seller === id && r.id === x.id && r.contentId === x.contentId && r.segments === x.segments && r.price === x.price && r.creator === me && r.manifestSha256 === x.manifestSha256 && r.until === x.until) {
        const was = s.retained;
        // Its count of tickets served under this key starts here, or (its database lost) again from less than we have read.
        const before = /^\d{1,12}$/.test(res.served ?? '') ? Number(res.served) : undefined;
        if (before !== undefined && (!was || before < s.cursor)) s.cursor = before;
        s.retained = { since: was?.since ?? nowSec(), receipt: ev, bought: x.segments, left: (usable(s) ? was!.left : 0) + x.segments, until: x.until, at: nowSec(), from: s.delivered };
        s.known = true;
        s.bought += x.segments;
        s.loyal ??= { since: nowSec(), earned: 0 };
        Object.assign(s, { order: undefined, refused: undefined, saysUsed: undefined });
        log(`${was ? 'more' : 'retained:'} ${s.name ?? id.slice(0, 8)}, ${x.segments} segments ahead for ${cost} ${o.wallet.unit}`);
        return save();
      }
    }
    if (!old && tries < 5 && (!res || res.status >= 500)) return; // the same order again at the next look
    // Refused, or no receipt: the money back, if it was not taken.
    log(`${s.name ?? id.slice(0, 8)} sold no capacity (${res ? res.status : 'no answer'})`);
    owed.put(x.id, { token: x.token, cost, row, who: s.name ?? id.slice(0, 8) }, nowSec() + 30 * DAY);
    s.order = undefined;
    save();
    const back = await takeBack(x.id);
    s.refused = (s.refused ?? 0) + 1;
    s.restUntil = nowSec() + (back === 'back' ? Math.min(600 * 2 ** (s.refused - 1), policy.restSec) : policy.restSec);
  }

  /** What a key of this video brings in, and so the most a segment may cost. */
  const keyPrice = (v: RetainedVideo) => v.live?.price ?? (v.manifest.segments.length ? Math.min(...v.manifest.segments.map((x) => x.price)) : 0);
  const mostFor = (v: RetainedVideo) => Math.min(policy.maxPrice, keyPrice(v));
  const days = (v: RetainedVideo) => (v.live ? Math.min(1, policy.days) : policy.days);

  async function buyAhead(v: RetainedVideo, id: string, s: Seller, sk: Uint8Array) {
    const r = s.retained;
    const first = v.live ? policy.liveSegments : policy.firstSegments;
    const left = usable(s) ? r!.left : 0;
    const used = r ? 1 - Math.max(0, r.left) / Math.max(1, r.bought) : 0;
    const wanted = !r ? first : used >= 0.75 ? (s.delivered >= policy.minDelivered ? r.bought * 2 : r.bought) : Math.min(r.bought, Math.max(Math.ceil(first / 4), 2 * (s.delivered - r.from)));
    let segments = Math.floor(Math.min(wanted, policy.maxSegments, first - left + (s.delivered * (keyPrice(v) - s.price)) / s.price));
    if (segments < 1) return;
    // Whose address is it, and has it room? (An offer may name another's. One that does not say is asked with the order.)
    const says = await fetch(`${s.url}/capacity`, { redirect: 'error', signal: AbortSignal.timeout(5_000) })
      .then(async (x) => (x.ok ? (JSON.parse(new TextDecoder().decode(await readAtMost(x, 10_000))) as { seller?: string; price?: number; room?: number }) : undefined))
      .catch(() => undefined);
    if (says?.seller !== undefined && says.seller !== id) {
      log(`${s.name ?? id.slice(0, 8)} offers another seeder's address`);
      s.restUntil = nowSec() + policy.restSec;
      return;
    }
    if (typeof says?.price === 'number' && says.price > s.price) return; // its new offer is on its way
    if (typeof says?.room === 'number') segments = Math.min(segments, Math.floor(says.room));
    const amount = segments * s.price;
    if (segments < 1 || o.wallet.balance < amount + 4) return;
    const row = reserve(amount + 2, s.delivered ? 'known' : 'first');
    if (!row) return;
    const paid = await o.wallet.pay(amount).catch((e: Error) => void log(`no money for ${s.name ?? id.slice(0, 8)}: ${e.message}`));
    settle(row, paid?.cost ?? 0);
    if (!paid) return;
    // (For at most a day per unit paid: seeders keep nothing longer for so little.)
    s.order = {
      id: randomBytes(16).toString('hex'), seller: id, contentId: v.manifest.contentId, manifestSha256: v.manifestSha256, sources: v.sources.slice(0, 8), ticketKey: ticketPublic(sk),
      segments, price: s.price, until: nowSec() + Math.round(Math.min(days(v), amount) * DAY), token: paid.token, cost: paid.cost, tries: 0, at: nowSec(), row,
    };
  }

  /** The bonus of a finished run: sent, or sent again (the seeder takes the money of one id once). */
  async function payBonus(contentId: string, s: Seller, id: string, save: () => void) {
    if (!s.bonus) {
      const amount = Math.floor((s.loyal?.earned ?? 0) / 1000);
      if (!s.retained || !s.loyal || amount < 1 || nowSec() - s.loyal.since < policy.bonusDays * DAY || o.wallet.balance < amount + 4) return;
      const row = reserve(amount + 2, 'known');
      if (!row) return; // owed: when the budget allows
      const paid = await o.wallet.pay(amount).catch(() => undefined);
      settle(row, paid?.cost ?? 0);
      if (!paid) return;
      s.bonus = { id: randomBytes(16).toString('hex'), seller: id, contentId, amount, token: paid.token, cost: paid.cost, tries: 0, row };
      s.loyal = { since: nowSec(), earned: s.loyal.earned - amount * 1000 };
    }
    const x = s.bonus;
    x.tries++;
    save(); // the money is written down before it goes
    const { cost, tries, row, ...payment } = x;
    const res = await post(`${s.url}/capacity/bonus`, JSON.stringify(payment));
    if (res?.status === 200) {
      s.bonusPaid = (s.bonusPaid ?? 0) + x.amount;
      s.bonus = undefined;
      log(`${s.name ?? id.slice(0, 8)}: a loyalty bonus of ${x.amount} ${o.wallet.unit}`);
    } else if (tries >= 5 || (res && res.status < 500)) {
      log(`${s.name ?? id.slice(0, 8)} did not take its bonus (${res ? res.status : 'no answer'})`);
      owed.put(x.id, { token: x.token, cost, row, who: s.name ?? id.slice(0, 8) }, nowSec() + 30 * DAY);
      s.bonus = undefined;
      save();
      await takeBack(x.id);
    }
    save();
  }

  /**
   * The tickets it served for, each checked and counted once. An honest
   * seeder checks each before it serves and takes none twice, so one that
   * shows a bad one, or one it has shown before, is dropped.
   */
  async function collect(contentId: string, id: string, s: Seller, sk: Uint8Array, key: number) {
    const paid = parseReceipt(s.retained!.receipt)!.price;
    const bonus = Math.max(0, Math.min(paid * policy.bonusPct * 10, (key - paid) * 1000)); // thousandths, for each segment
    const signal = AbortSignal.timeout(COLLECT_MS);
    const url = `${s.url}/capacity/tickets/${contentId}`;
    for (let page = 0; page < PAGES; page++) {
      const res = await fetch(`${url}?after=${s.cursor}`, { headers: headers('GET', url), redirect: 'error', signal });
      const raw = res.ok ? await readAtMost(res, 4 << 20) : undefined;
      if (!raw) return;
      const got = JSON.parse(new TextDecoder().decode(raw)) as { tickets: ServedTicket[]; left: number };
      if (!Array.isArray(got.tickets)) return;
      const [before, r] = [s.retained!.left, s.retained!];
      for (const t of got.tickets) {
        const mine = seen.get(String(t?.nonce)) === 2;
        if (t?.n !== s.cursor + 1 || (seen.has(String(t.nonce)) && !mine) || !checkOwnTicket(t, sk, id)) return drop(id, s, 'it showed a ticket that is not one, or not for the first time');
        s.cursor++;
        r.left--;
        seen.put(t.nonce, 1);
        if (mine) continue;
        pending.put(`${contentId}:${id}:${t.nonce}`, { nonce: t.nonce, sig: t.sig });
        s.delivered++;
        if (s.loyal) s.loyal.earned += bonus;
      }
      // (Another may have paid for some of them, under this video's ticket key. Its word that more is left costs nobody anything.)
      if (Number.isSafeInteger(got.left)) r.left = Math.max(r.left, Math.min(got.left, before));
      if (!got.tickets.length) return;
    }
  }

  // ---- one look at one video

  type Offered = { id: string; name?: string; url: string; price: number; offerUntil: number; keys?: Record<string, PinnedKey[]> };
  const newSeller = (x: Offered): Seller => ({
    ...(x.name && { name: x.name }), url: x.url, price: x.price, offerUntil: x.offerUntil, ...(x.keys && { keys: x.keys }), added: nowSec(), recent: [], nextTest: 0, restUntil: 0, cursor: 0, delivered: 0, tests: 0, passed: 0, times: [], bought: 0,
  });

  /**
   * Seeders to ask for a video they do not hold: those on duty for this
   * creator's other videos that viewers used and that pass its tests, the
   * most used first; then those trusted creators retain. One that fails on
   * any of this creator's videos is asked for none.
   */
  function proven(contentId: string, v: RetainedVideo, endorsed: Map<string, number>) {
    const out = new Map<string, Offered & { delivered: number; why: string }>();
    const failing = new Set<string>();
    for (const [other, st] of videosDb.all()) {
      if (other === contentId) continue;
      for (const [id, s] of Object.entries(st.sellers)) {
        if (s.restUntil > nowSec()) failing.add(id);
        if (!s.retained || s.moved || s.offerUntil <= nowSec() || s.delivered < policy.minDelivered || s.recent.length < policy.minTests || passRate(s) < policy.minPass || speed(s) > policy.maxMs || s.price > mostFor(v)) continue;
        const delivered = (out.get(id)?.delivered ?? 0) + s.delivered;
        out.set(id, { id, name: s.name, url: s.url, price: s.price, offerUntil: s.offerUntil, keys: s.keys, delivered, why: `${delivered} segments delivered for this creator's other videos` });
      }
    }
    const own = [...out.values()].sort((a, b) => b.delivered - a.delivered);
    const others = trusted
      .filter((x) => !out.has(x.seller) && x.price > 0 && x.price <= mostFor(v) && x.unit === v.manifest.unit)
      .map((x) => ({ id: x.seller, name: x.name, url: x.url, price: x.price, offerUntil: nowSec() + 3600, delivered: 0, why: `retained by ${endorsed.get(x.seller) ?? 1} trusted creator(s)` }));
    return [...own, ...others].filter((x) => !failing.has(x.id) && !avoid.has(`${contentId}:${x.id}`) && (endorsed.get(x.id) ?? 0) >= policy.minEndorsements);
  }

  const by = `${me}:${createHash('sha256').update(o.ticketSk).digest('hex').slice(0, 16)}`;
  function stateOf(contentId: string): VideoState {
    const st: VideoState = videosDb.get(contentId) ?? { by, seq: 0, recordedAt: nowSec(), sellers: {}, listedAt: 0 };
    if (st.by && st.by !== by) {
      // The creator has new keys. The seeders know the old ones: what they were paid ahead under those is left to run
      // out, their tests still count, and they are paid anew. The record starts again, and names the one before.
      if (st.head) st.after = { creator: st.by.split(':')[0]!, head: st.head };
      for (const [id, s] of Object.entries(st.sellers)) {
        for (const x of [s.order, s.bonus]) if (x) owed.put(x.id, { token: x.token, cost: x.cost, row: x.row, who: s.name ?? id.slice(0, 8) }, nowSec() + 30 * DAY);
        Object.assign(s, { retained: undefined, order: undefined, bonus: undefined, saysUsed: undefined, cursor: 0, tests: 0, passed: 0, times: [], bought: 0, bonusPaid: undefined });
      }
      for (const [k] of pending.all()) if (k.startsWith(`${contentId}:`)) pending.delete(k);
      unsent.delete(`list:${contentId}`);
      Object.assign(st, { seq: 0, head: undefined, sums: undefined, sending: undefined, listed: undefined, listedAt: 0, resumed: undefined, recordedAt: nowSec() });
    }
    st.by = by;
    return st;
  }

  /** Find who offers it, and test whoever is due. Nothing here is signed: it could be any viewer. */
  async function tests(v: RetainedVideo, endorsed: Map<string, number>) {
    const contentId = v.manifest.contentId;
    const sk = ticketSecret(o.ticketSk, contentId);
    const st = stateOf(contentId);
    const save = () => videosDb.put(contentId, st);
    // (Those known already are asked for by name too: a relay shows only so many, the newest first, and offers are free to post.)
    const known = Object.keys(st.sellers).slice(0, 200);
    const found = (await o.relays.query([{ kinds: [KIND.seedOffer], '#d': [v.manifestSha256] }, ...(known.length ? [{ kinds: [KIND.seedOffer], authors: known, '#d': [v.manifestSha256] }] : [])])).events;
    const offers: Offered[] = [];
    for (const ev of found) {
      const x = parseSeedOffer(ev);
      if (!x || x.manifestSha256 !== v.manifestSha256 || x.unit !== v.manifest.unit || x.mint !== o.wallet.mintUrl || !(x.price > 0 && x.price <= mostFor(v)) || !plainAddress(x.url)) continue;
      const keys = Object.fromEntries([...pinsFromTags(ev.tags, pinScope(ev))].map(([origin, k]) => [defaultGateway(origin), k]));
      offers.push({ id: x.seller, name: x.name, url: x.url, price: x.price, offerUntil: x.expires, ...(Object.keys(keys).length && { keys }) });
    }
    for (const x of offers) {
      const s = st.sellers[x.id];
      if (!s || (x.url !== s.url && !(await mayAsk(x.url, local)))) continue;
      if (x.url !== s.url) {
        // Another address: what it did at the old one says nothing of this one.
        Object.assign(s, { recent: [], nextTest: 0, moved: !!(s.retained || s.order || s.bonus) });
        log(`${s.name ?? x.id.slice(0, 8)} has a new address: tested again`);
      }
      Object.assign(s, { url: x.url, price: x.price, offerUntil: x.offerUntil, name: x.name, keys: x.keys });
    }
    // Places for new ones: held a day at most, freed by a failure, and given at random (first those trusted creators retain).
    const forget = (id: string, sec: number) => {
      delete st.sellers[id];
      if (sec) avoid.put(`${contentId}:${id}`, 1, nowSec() + Math.max(1, Math.round(sec)));
    };
    const tried = (s: Seller) => !s.known && !s.order;
    for (const [id, s] of Object.entries(st.sellers)) {
      if (tried(s) && (s.offerUntil <= nowSec() || nowSec() - s.added > DAY)) forget(id, 0);
      // One that was retained long ago, with nothing left to record.
      else if (s.known && !s.retained && !s.order && !s.bonus && !s.tests && !s.bought && !s.bonusPaid && s.offerUntil < nowSec() - 30 * DAY) forget(id, 0);
    }
    let places = 4 * policy.maxSeeders - Object.values(st.sellers).filter(tried).length;
    for (const x of shuffled(offers).sort((a, b) => (endorsed.get(b.id) ?? 0) - (endorsed.get(a.id) ?? 0))) {
      if (places <= 0) break;
      if (st.sellers[x.id] || avoid.has(`${contentId}:${x.id}`)) continue;
      if (!(await mayAsk(x.url, local))) continue;
      st.sellers[x.id] = newSeller(x);
      places--;
    }
    save();
    if (v.live?.ended) return;
    await Promise.all(
      Object.entries(st.sellers).map(async ([id, s]) => {
        if (Date.now() / 1000 < s.nextTest || nowSec() < s.restUntil || (!s.retained && s.offerUntil <= nowSec())) return;
        const t = await test(v, id, s, sk, mostFor(v));
        // The first tests come sooner, so that a new seeder is not kept waiting for days; those of one no viewer uses, later, unless it failed.
        const usual = s.recent.length < policy.minTests ? 0.1 : idle(s) && t !== 'skip' && t !== 'used' && s.recent.at(-1)?.ok !== false ? IDLE : 1;
        s.nextTest = Date.now() / 1000 + gap() * usual;
        if (t === 'used') return void (s.saysUsed = true);
        if (t === 'skip' || (t === 'absent' && s.invited && !s.retained)) {
          s.skips = (s.skips ?? 0) + 1;
          if (tried(s) && s.skips >= 5) forget(id, Math.min(3600, policy.restSec));
          return;
        }
        s.skips = undefined;
        count(id, s, t === 'absent' ? { ok: false, ms: 0 } : t);
        if (s.moved && s.recent.length >= Math.max(1, policy.minTests) && passRate(s) >= policy.minPass) s.moved = undefined;
        // Never bought from: its place goes to another.
        if (tried(s) && (s.restUntil > nowSec() || !s.recent.some((x) => x.ok))) forget(id, policy.restSec);
      }),
    );
    save();
  }

  /** Count, choose, pay, and publish: signed, and so after all tests of the round. */
  async function settleVideo(v: RetainedVideo, endorsed: Map<string, number>) {
    const contentId = v.manifest.contentId;
    const sk = ticketSecret(o.ticketSk, contentId);
    const st = stateOf(contentId);
    const save = () => videosDb.put(contentId, st);
    const each = (f: (id: string, s: Seller) => Promise<void>) =>
      Promise.all(Object.entries(st.sellers).map(([id, s]) => f(id, s).catch((e: Error) => log(`${s.name ?? id.slice(0, 8)}, for "${v.manifest.title}": ${e.message}`))));
    await each(async (id, s) => {
      if (s.moved) return;
      if (s.order) await place(s, id, save);
      if (s.retained) await collect(contentId, id, s, sk, keyPrice(v)).catch(() => undefined);
      if (s.saysUsed && s.retained && s.retained.left > 0) count(id, s, { ok: false, ms: 0 }); // it served none for those it was paid for
      s.saysUsed = undefined;
      if (s.retained && !usable(s) && s.offerUntil <= nowSec()) s.retained = s.loyal = undefined;
    });
    save();
    if (v.live?.ended) {
      // Over: nothing more is bought or tested. What was delivered goes on the record now.
      await record(v, st, sk, true);
      return save();
    }

    // Who qualifies, the best first: price against how likely it is to fail, which passed tests and endorsements lower.
    const good = Object.entries(st.sellers)
      .filter(([id, s]) => {
        const e = endorsed.get(id) ?? 0;
        return !s.moved && s.offerUntil > nowSec() && s.restUntil <= nowSec() && s.price <= mostFor(v) && s.recent.length >= Math.max(1, policy.minTests - e) && passRate(s) >= policy.minPass && speed(s) <= policy.maxMs && e >= policy.minEndorsements;
      })
      .map(([id, s]) => {
        const passed = s.recent.filter((t) => t.ok).length;
        const e = 5 * (endorsed.get(id) ?? 0);
        const fail = failureChance([{ checks: s.recent.length + e, failures: s.recent.length - passed, firstSeen: 0, lastSeen: 0 }], { failure: 0.2, weight: 5 });
        return { id, s, score: effectivePrice(s.price, fail) * (s.retained ? 0.8 : 1) }; // (kept for being a little worse: no flapping)
      })
      .sort((a, b) => a.score - b.score)
      .slice(0, policy.maxSeeders);
    if (good.length < policy.maxSeeders && nowSec() - Date.parse(v.manifest.createdAt) / 1000 < policy.newVideoDays * DAY)
      for (const x of proven(contentId, v, endorsed)) {
        if (good.length >= policy.maxSeeders) break;
        if (good.some((g) => g.id === x.id) || !(await mayAsk(x.url, local))) continue;
        const had = st.sellers[x.id];
        if (had && (had.recent.length || had.retained || had.order || had.invited || had.restUntil > nowSec())) continue; // judged by what it does here
        const s = (st.sellers[x.id] = { ...newSeller(x), ...(had && { nextTest: had.nextTest }), invited: true });
        log(`${s.name ?? x.id.slice(0, 8)} asked to hold "${v.manifest.title}", new: ${x.why}`);
        good.push({ id: x.id, s, score: 0 });
      }
    for (const { id, s } of good) {
      const r = s.retained;
      const enough = !!r && r.left > r.bought / 4 && r.until - nowSec() > 0.1 * (r.until - r.at);
      if (s.order || enough || (r && idle(s))) continue; // (it runs out and no viewer used it: not bought again)
      try {
        await buyAhead(v, id, s, sk);
        save(); // the money is written down before it goes
        if (s.order) await place(s, id, save);
      } catch (e) {
        log(`${s.name ?? id.slice(0, 8)}, for "${v.manifest.title}": ${(e as Error).message}`);
      }
      save();
    }
    await each(async (id, s) => {
      if (!s.moved && (s.bonus || s.loyal)) await payBonus(contentId, s, id, save);
    });
    await record(v, st, sk);
    await publishList(v, st, sk);
    save();
  }

  // ---- what is published

  /** To every relay; those that did not take it get it again at each round. True if any has it. */
  async function send(key: string, ev: NostrEvent, keepSec: number): Promise<boolean> {
    const missing = [...(await o.relays.publish(ev))].filter(([, r]) => !r.ok && !/^(blocked|invalid|restricted|pow|auth-required):/.test(r.message)).map(([url]) => url);
    if (missing.length) unsent.put(key, { ev, missing }, nowSec() + keepSec);
    else unsent.delete(key);
    return missing.length < o.relays.urls.length;
  }
  async function sendAgain() {
    for (const [key, x] of unsent.all().slice(0, 20)) {
      const got = await o.relays.publish(x.ev);
      const missing = x.missing.filter((url) => got.get(url)?.ok === false);
      if (missing.length) unsent.put(key, { ev: x.ev, missing }, nowSec() + 7 * DAY);
      else unsent.delete(key);
    }
  }

  /** A file of tickets on the creator's mirrors: true once one of them gives it back whole. */
  async function upload(sources: string[], file: Uint8Array, sha: string): Promise<boolean> {
    const has = (m: string) =>
      fetch(`${m.replace(/\/$/, '')}/${sha}`, { signal: AbortSignal.timeout(15_000) })
        .then(async (r) => r.ok && createHash('sha256').update((await readAtMost(r, file.length)) ?? '').digest('hex') === sha)
        .catch(() => false);
    const got = await Promise.all(sources.map(async (m) => (await has(m)) || (await uploadBlob(m, file, 'application/octet-stream', sha, o.nostrSk, 'delivery tickets', 15_000).then(() => has(m), () => false))));
    return got.some(Boolean);
  }
  /** Each published file is kept for 90 days and looked for once a day: sent again where a mirror has lost it. */
  async function keepFiles() {
    const due = files.all().find(([, f]) => f.check <= nowSec());
    if (!due) return;
    const [sha, f] = due;
    const ok = await upload(f.sources, new Uint8Array(Buffer.from(f.data, 'base64')), sha);
    files.put(sha, { ...f, check: nowSec() + (ok ? DAY : 600) }, nowSec() + 90 * DAY);
  }

  /**
   * Before the first record of a chain: is there one on the relays, signed
   * with these keys and lost here? Then it goes on from there. All relays
   * must answer; after a day without that, one is enough.
   */
  async function resume(v: RetainedVideo, st: VideoState): Promise<boolean> {
    if (st.resumed || st.seq > 0) return true;
    const { events, errors } = await o.relays.query([{ kinds: [KIND.deliveryRecord], authors: [me], '#x': [v.manifestSha256] }]);
    st.waitingSince ??= nowSec();
    if (errors.size && (errors.size >= o.relays.urls.length || nowSec() - st.waitingSince < DAY)) return false;
    let last: { id: string; r: NonNullable<ReturnType<typeof parseRecord>> } | undefined;
    for (const ev of events) {
      const r = ev.pubkey === me ? parseRecord(ev) : undefined;
      if (r && r.manifestSha256 === v.manifestSha256 && r.seq >= (last?.r.seq ?? 0)) last = { id: ev.id, r };
    }
    if (last) {
      log(`the record of "${v.manifest.title}" goes on from number ${last.r.seq}, found on the relays`);
      Object.assign(st, { seq: last.r.seq + 1, head: last.id, recordedAt: Math.max(last.r.to, st.recordedAt), ...(last.r.before && { sums: addUp(last.r.before, last.r.sellers) }) });
    }
    st.resumed = true;
    return true;
  }

  /** The next record of the chain, if anything happened and it is time; the tickets behind it go to the mirrors first. */
  async function record(v: RetainedVideo, st: VideoState, sk: Uint8Array, last = false) {
    const contentId = v.manifest.contentId;
    const flush = async () => {
      const ok = await send(`record:${st.sending!.id}`, st.sending!, 30 * DAY);
      if (ok) st.sending = undefined;
      return ok;
    };
    if (st.sending && !(await flush())) return;
    if (!last && nowSec() - st.recordedAt < policy.recordEverySec) return;
    // Only those the creator paid at some time: anyone can post an offer and be tested.
    const mine = new Map<string, [string, Ticket][]>();
    for (const [k, t] of pending.all()) {
      const [c, id] = k.split(':') as [string, string];
      if (c === contentId) mine.set(id, [...(mine.get(id) ?? []), [k, t]]);
    }
    const some = Object.entries(st.sellers)
      .filter(([id, s]) => (s.known || mine.has(id)) && (mine.has(id) || s.tests || s.bought || s.bonusPaid))
      .sort(([a], [b]) => (mine.get(b)?.length ?? 0) - (mine.get(a)?.length ?? 0))
      .slice(0, IN_RECORD);
    if (!some.length || !(await resume(v, st))) return;
    const sellers: SellerPeriod[] = [];
    for (const [id, s] of some) {
      const ts = mine.get(id) ?? [];
      let tickets: string | undefined;
      if (ts.length) {
        const file = packTickets(ts.map(([, t]) => t));
        tickets = createHash('sha256').update(file).digest('hex');
        if (!(await upload(v.sources, file, tickets))) return; // no numbers without what backs them
        files.put(tickets, { data: Buffer.from(file).toString('base64'), sources: v.sources, check: nowSec() + DAY }, nowSec() + 90 * DAY);
      }
      sellers.push({ seller: id, delivered: ts.length, ...(tickets && { tickets }), tests: s.tests, passed: s.passed, ...(s.times.length && { medianMs: median(s.times)! }), bought: s.bought, ...(s.bonusPaid && { bonus: s.bonusPaid }) });
    }
    const to = Math.max(nowSec(), st.recordedAt);
    const before = st.seq === 0 ? [] : st.sums;
    const ev = recordEvent(
      { v: 1, contentId, manifestSha256: v.manifestSha256, ticketKey: ticketPublic(sk), seq: st.seq, ...(st.head && { prev: st.head }), from: st.recordedAt, to, sellers, ...(before && { before }), ...(st.seq === 0 && st.after && { after: st.after }) },
      o.nostrSk,
    );
    Object.assign(st, { sending: ev, seq: st.seq + 1, head: ev.id, recordedAt: to, ...(before && { sums: addUp(before, sellers) }) });
    for (const [, s] of some) Object.assign(s, { tests: 0, passed: 0, times: [], bought: 0, bonusPaid: undefined });
    db.atomic(() => {
      videosDb.put(contentId, st);
      for (const [id] of some) for (const [k] of mine.get(id) ?? []) pending.delete(k);
    });
    await flush();
  }

  async function publishList(v: RetainedVideo, st: VideoState, sk: Uint8Array) {
    const retained = Object.entries(st.sellers)
      .filter(([, s]) => !s.moved && s.retained && s.retained.left > 0 && s.retained.until > nowSec())
      .map(([seller, s]) => ({ seller, ...(s.name && { name: s.name }), url: s.url, since: s.retained!.since, receipt: s.retained!.receipt }));
    const bonus = policy.bonusPct > 0 ? { pct: policy.bonusPct, days: policy.bonusDays } : undefined;
    const now = JSON.stringify(bonus && retained.length ? [retained, bonus] : retained);
    if (now === (st.listed ?? '[]') && (nowSec() - st.listedAt < 6 * 3600 || !retained.length)) return;
    // (Later than the last one, also within one second: a relay keeps the newer.)
    const at = Math.max(nowSec(), st.listedAt + 1);
    const ev = retainerListEvent({ contentId: v.manifest.contentId, manifestSha256: v.manifestSha256, ticketKey: ticketPublic(sk), retained, ...(bonus && { bonus }) }, o.nostrSk, [], at);
    if (await send(`list:${v.manifest.contentId}`, ev, 7 * DAY)) Object.assign(st, { listed: now, listedAt: at });
  }

  /** How many trusted creators retain each seeder now, for any video. */
  let trusted: { seller: string; name?: string; url: string; price: number; unit: string }[] = [];
  async function endorsements(): Promise<Map<string, number>> {
    const by = new Map<string, Set<string>>();
    trusted = [];
    if (policy.trust.length) {
      const { events } = await o.relays.query([{ kinds: [KIND.retainers], authors: policy.trust }]);
      for (const ev of events)
        for (const r of (policy.trust.includes(ev.pubkey) ? parseRetainerList(ev)?.retained : undefined) ?? []) {
          if (!by.has(r.seller) && plainAddress(r.url)) trusted.push({ seller: r.seller, name: r.name, url: r.url, price: parseReceipt(r.receipt)!.price, unit: parseReceipt(r.receipt)!.unit });
          by.set(r.seller, (by.get(r.seller) ?? new Set()).add(ev.pubkey));
        }
    }
    return new Map([...by].map(([k, s]) => [k, s.size]));
  }

  // ---- rounds

  let closed = false;
  let running: Promise<void> = Promise.resolve();
  async function round() {
    if (stopped) return;
    db.prune();
    await readPolicy().catch((e: Error) => log(`the policy cannot be read (${e.message}): the last good one stays`));
    const endorsed = await endorsements();
    const videos = shuffled(await o.videos()); // (at random: when the budget is short, not always the same one goes without)
    const all = async (f: (v: RetainedVideo, e: Map<string, number>) => Promise<void>) => {
      for (const v of videos) if (!stopped) await f(v, endorsed).catch((e: Error) => log(`retainers for "${v.manifest.title}": ${e.message}`));
    };
    // The tests of all videos first. A seeder that has just had a signed request from the creator would know what comes next.
    await all(tests);
    for (const [id] of owed.all()) if (!stopped) await takeBack(id);
    await all(settleVideo);
    if (!stopped) await sendAgain();
    if (!stopped) await keepFiles();
  }
  const tick = () => (running = running.catch(() => undefined).then(round));
  let timer: NodeJS.Timeout | undefined;
  const next = () => {
    if (stopped || o.checkMs === 0) return;
    // At random moments: rounds that came like a clock would give the tests away.
    timer = setTimeout(() => void tick().catch((e: Error) => log(`retainers: ${e.message}`)).finally(next), (o.checkMs ?? 60_000) * Math.min(3, Math.max(0.2, -Math.log(1 - Math.random()))));
    timer.unref();
  };
  next();

  return {
    pubkey: me,
    policy,
    tick,
    spentToday,
    state: (contentId: string) => videosDb.get(contentId),
    close: async () => {
      if (closed) return;
      closed = true;
      stopped = true;
      clearTimeout(timer);
      await running.catch(() => undefined);
      lease.release();
      db.close();
    },
  };
}
