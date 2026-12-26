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
import { defaultGateway, pinScope, pinsFromTags, type OhttpClient } from '../lib/ohttp.ts';
import { readAtMost } from './backup.ts';
import type { BonusPayment, CapacityOrder, ServedTicket } from './capacity.ts';
import { KIND, parseSeedOffer, pubkeyOf, uploadBlob, type NostrEvent, type RelayPool } from './nostr.ts';
import { parseReceipt, parseRetainerList, recordEvent, retainerListEvent, type SellerPeriod } from './retainer-events.ts';

/** What a creator asks of a seeder, and how much it will pay. */
export interface RetainerPolicy {
  /** Most spent in any 24 hours, on capacity and tests together, over all videos. */
  budgetPerDay: number;
  /** Seeders retained for each video. */
  maxSeeders: number;
  /** Most paid per segment. */
  maxPrice: number;
  /** Segments bought the first time; doubled each time they are used up, to at most `maxSegments`. */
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
  live?: { ended: boolean };
}
/** The videos in a creator's folder. */
export async function ownVideos(creatorDir: string, sources: string[]): Promise<RetainedVideo[]> {
  const out: RetainedVideo[] = [];
  for (const id of await readdir(join(creatorDir, 'public')).catch(() => [] as string[])) {
    const raw = await readFile(join(creatorDir, 'public', id, 'manifest.json')).catch(() => undefined);
    const check = raw && verifyManifest(JSON.parse(raw.toString('utf8')) as SignedManifest);
    if (check && check.ok) out.push({ manifest: check.manifest, manifestSha256: createHash('sha256').update(raw).digest('hex'), sources });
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
      out.push({ manifest: { ...liveManifest(start.value), segments }, manifestSha256: createHash('sha256').update(raw).digest('hex'), sources, live: { ended } });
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
interface Seller {
  name?: string;
  url: string;
  price: number;
  offerUntil: number;
  recent: Test[];
  nextTest: number;
  /** Set while it holds capacity bought from us. */
  retained?: { since: number; receipt: NostrEvent; bought: number; left: number; until: number; at: number; /** `delivered` when it was bought. */ from: number };
  /** Chosen for its work elsewhere, before it offered this video. */
  invited?: boolean;
  /** Being paid: kept until its receipt is here or the money is back. */
  order?: CapacityOrder & { cost: number; tries: number };
  /** Its unbroken run here, and the bonus earned in it (thousandths). */
  loyal?: { since: number; earned: number };
  /** A bonus on its way: kept until the seeder has it or the money is back. */
  bonus?: BonusPayment & { cost: number; tries: number };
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
  seq: number;
  head?: string;
  recordedAt: number;
  sellers: Record<string, Seller>;
  /** A record signed and not yet on a relay: sent again as it is, never made anew (two with one number would be two stories). */
  sending?: NostrEvent;
  listed?: string;
  listedAt: number;
}
const RECENT = 20;
const median = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)]! : undefined);

export async function startRetainerAgent(o: {
  nostrSk: string;
  /** The secret the key server signs tickets with (KeyServerOptions.ticketSk). */
  ticketSk: string;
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
  /** Housekeeping interval; 0: only when `tick()` is called. */
  checkMs?: number;
  log?: (m: string) => void;
}) {
  const policy: RetainerPolicy = { ...DEFAULT_POLICY };
  const readPolicy = async () => void Object.assign(policy, checkPolicy({ ...DEFAULT_POLICY, ...(typeof o.policy === 'function' ? await o.policy() : o.policy) }));
  await readPolicy();
  const log = o.log ?? (() => undefined);
  const me = pubkeyOf(o.nostrSk);
  const db = new StateDb(o.dbFile);
  const videosDb = db.table<VideoState>('retainer-videos');
  const seen = db.table<1>('retainer-tickets'); // nonces counted, or made by us for tests
  const pending = db.table<Ticket>('retainer-pending'); // contentId:seller:nonce, delivered since the last record
  const spending = db.table<number>('retainer-spent'); // time:random -> amount
  const nowSec = () => Math.floor(Date.now() / 1000);
  const spentToday = () => spending.all().reduce((t, [k, v]) => t + (Number(k.split(':')[0]) > nowSec() - 86_400 ? v : 0), 0);
  const spend = (amount: number) => void (amount && spending.put(`${nowSec()}:${randomBytes(4).toString('hex')}`, amount, nowSec() + 90_000));
  /** Exponential gaps: when the last test was says nothing about when the next will be. */
  const gap = () => policy.testEverySec * -Math.log(1 - Math.random());

  const secretly = (url: string, init: RequestInit) => (o.testVia ? o.testVia.fetch(url, init) : fetch(url, init));
  /** Buy one random segment as any viewer does, or, once retained, for a ticket like a viewer's. */
  async function test(v: RetainedVideo, s: Seller, sk: Uint8Array): Promise<Test | 'skip'> {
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
    try {
      if (s.retained && s.retained.left > 0) {
        const t = ownTicket(sk);
        seen.put(t.nonce, 1);
        const t0 = performance.now();
        const res = await secretly(url, { headers: { 'X-PPK-Ticket': ticketHeader(t) }, signal: signal() });
        if (res.status === 404 && fresh) return 'skip';
        return { ok: res.status === 200 && (await right(res)), ms: performance.now() - t0 };
      }
      const ask = await secretly(url, { signal: signal() });
      void ask.body?.cancel();
      if (ask.status === 503 || ask.status === 404) return 'skip'; // busy, or still copying: it has taken no money for this
      const pr = ask.status === 402 ? decodePaymentRequest(ask.headers.get('X-Cashu') ?? '') : undefined;
      const price = pr?.amount?.toNumber() ?? NaN;
      if (!pr || pr.unit !== m.unit || (pr.mints && !pr.mints.includes(o.wallet.mintUrl)) || !(price > 0 && price <= Math.min(s.price, policy.maxPrice))) return { ok: false, ms: 0 };
      if (spentToday() + price + 2 > policy.budgetPerDay) return 'skip';
      const { token, cost, takeBack } = await o.wallet.pay(price);
      spend(cost);
      const t0 = performance.now();
      let ok = false;
      try {
        const res = await secretly(url, { headers: { 'X-Cashu': token }, signal: signal() });
        ok = res.status === 200 && (await right(res));
      } finally {
        const r = ok ? undefined : await takeBack().catch(() => undefined);
        if (r && 'back' in r) spend(-r.back);
      }
      return { ok, ms: performance.now() - t0 };
    } catch {
      return { ok: false, ms: 0 };
    }
  }

  const headers = (method: string, url: string, body?: string) => ({ Authorization: authHeader(method, url, o.nostrSk, body === undefined ? [] : [['payload', createHash('sha256').update(body).digest('hex')]]) });

  /** Send an order, or send it again: the seeder takes the money of one id once. */
  async function place(s: Seller, id: string) {
    const x = s.order!;
    x.tries++;
    const { cost, tries, ...order } = x;
    const body = JSON.stringify(order);
    const url = `${s.url}/capacity`;
    let res: Response | undefined;
    try {
      res = await fetch(url, { method: 'POST', headers: { ...headers('POST', url, body), 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(60_000) });
      const answer = await readAtMost(res, 1 << 20);
      if (res.ok && answer) {
        const ev = JSON.parse(new TextDecoder().decode(answer)) as NostrEvent;
        const r = parseReceipt(ev);
        if (r && ev.pubkey === id && r.id === x.id && r.segments === x.segments && r.creator === me && r.manifestSha256 === x.manifestSha256 && r.until === x.until) {
          const was = s.retained;
          s.retained = { since: was?.since ?? nowSec(), receipt: ev, bought: x.segments, left: (was?.left ?? 0) + x.segments, until: x.until, at: nowSec(), from: s.delivered };
          s.bought += x.segments;
          s.loyal ??= { since: nowSec(), earned: 0 };
          s.order = undefined;
          log(`${was ? 'more' : 'retained:'} ${s.name ?? id.slice(0, 8)}, ${x.segments} segments ahead for ${cost} ${o.wallet.unit}`);
          return;
        }
      }
    } catch {
      // no answer: below
    }
    if (tries < 5 && (!res || res.status >= 500)) return; // the same order again at the next look
    // Refused, or no receipt: the money back if it was not taken.
    const back = await o.wallet.receive(x.token).then(() => true, () => false);
    s.order = undefined;
    if (back) spend(-cost);
    s.restUntil = nowSec() + (back ? Math.min(600, policy.restSec) : policy.restSec);
    log(`${s.name ?? id.slice(0, 8)} sold no capacity (${res ? res.status : 'no answer'}); ${back ? 'the money is back' : `${cost} ${o.wallet.unit} lost`}`);
  }

  const days = (v: RetainedVideo) => (v.live ? Math.min(1, policy.days) : policy.days);
  async function buyAhead(v: RetainedVideo, id: string, s: Seller, sk: Uint8Array) {
    const r = s.retained;
    const used = r ? 1 - Math.max(0, r.left) / Math.max(1, r.bought) : 0;
    const last = r?.bought ?? 0;
    const segments = !r ? (v.live ? policy.liveSegments : policy.firstSegments) : s.delivered >= policy.minDelivered && used >= 0.75 ? Math.min(policy.maxSegments, last * 2) : Math.min(last, policy.maxSegments);
    const amount = segments * s.price;
    if (spentToday() + amount + 2 > policy.budgetPerDay || o.wallet.balance < amount + 4) return;
    const { token, cost } = await o.wallet.pay(amount);
    spend(cost);
    s.order = {
      id: randomBytes(16).toString('hex'), contentId: v.manifest.contentId, manifestSha256: v.manifestSha256, sources: v.sources.slice(0, 8), ticketKey: ticketPublic(sk),
      segments, price: s.price, until: nowSec() + Math.round(days(v) * 86_400), token, cost, tries: 0,
    };
  }

  /** The bonus of a finished run: sent, or sent again (the seeder takes the money of one id once). */
  async function payBonus(contentId: string, s: Seller, id: string, save: () => void) {
    if (!s.bonus) {
      const amount = Math.floor((s.loyal?.earned ?? 0) / 1000);
      if (!s.retained || !s.loyal || amount < 1 || nowSec() - s.loyal.since < policy.bonusDays * 86_400) return;
      if (spentToday() + amount + 2 > policy.budgetPerDay || o.wallet.balance < amount + 4) return; // owed: when the budget allows
      const { token, cost } = await o.wallet.pay(amount);
      spend(cost);
      s.bonus = { id: randomBytes(16).toString('hex'), contentId, amount, token, cost, tries: 0 };
      s.loyal = { since: nowSec(), earned: s.loyal.earned - amount * 1000 };
      save(); // the money is written down before it goes
    }
    const x = s.bonus;
    x.tries++;
    const { cost, tries, ...payment } = x;
    const body = JSON.stringify(payment);
    const url = `${s.url}/capacity/bonus`;
    const res = await fetch(url, { method: 'POST', headers: { ...headers('POST', url, body), 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(60_000) }).catch(() => undefined);
    void res?.body?.cancel();
    if (res?.ok) {
      s.bonusPaid = (s.bonusPaid ?? 0) + x.amount;
      s.bonus = undefined;
      log(`${s.name ?? id.slice(0, 8)}: a loyalty bonus of ${x.amount} ${o.wallet.unit}`);
    } else if (tries >= 5 || (res && res.status < 500)) {
      const back = await o.wallet.receive(x.token).then(() => true, () => false);
      s.bonus = undefined;
      if (back) spend(-cost);
      log(`${s.name ?? id.slice(0, 8)} did not take its bonus (${res ? res.status : 'no answer'}); ${back ? 'the money is back' : `${cost} ${o.wallet.unit} lost`}`);
    }
    save();
  }

  /** The tickets it served for, checked and counted once, whoever shows them. */
  async function collect(contentId: string, id: string, s: Seller, sk: Uint8Array, keyPrice: number) {
    const paid = s.retained ? parseReceipt(s.retained.receipt)!.price : 0;
    const bonus = Math.max(0, Math.min(paid * policy.bonusPct * 10, (keyPrice - paid) * 1000)); // thousandths, for each segment
    for (;;) {
      const url = `${s.url}/capacity/tickets/${contentId}`;
      const res = await fetch(`${url}?after=${s.cursor}`, { headers: headers('GET', url), signal: AbortSignal.timeout(20_000) });
      const raw = res.ok ? await readAtMost(res, 4 << 20) : undefined;
      if (!raw) return;
      const got = JSON.parse(new TextDecoder().decode(raw)) as { tickets: ServedTicket[]; left: number };
      if (!Array.isArray(got.tickets) || !got.tickets.length) return;
      for (const t of got.tickets) {
        if (t.n !== s.cursor + 1) return;
        s.cursor++;
        if (s.retained) s.retained.left--;
        if (seen.has(String(t.nonce)) || !checkOwnTicket(t, sk)) continue; // ours, counted before, or made up
        seen.put(t.nonce, 1);
        pending.put(`${contentId}:${id}:${t.nonce}`, { nonce: t.nonce, sig: t.sig });
        s.delivered++;
        if (s.loyal) s.loyal.earned += bonus;
      }
    }
  }

  const passRate = (s: Seller) => (s.recent.length ? s.recent.filter((t) => t.ok).length / s.recent.length : 0);
  const speed = (s: Seller) => median(s.recent.filter((t) => t.ok).map((t) => t.ms)) ?? Infinity;

  const newSeller = (x: { name?: string; url: string; price: number; offerUntil: number }): Seller => ({
    ...(x.name && { name: x.name }), url: x.url, price: x.price, offerUntil: x.offerUntil, recent: [], nextTest: 0, restUntil: 0, cursor: 0, delivered: 0, tests: 0, passed: 0, times: [], bought: 0,
  });

  /**
   * Seeders to ask for a video they do not hold: those on duty for this
   * creator's other videos that viewers used and that pass its tests, the
   * most used first; then those trusted creators retain. One that fails on
   * any of this creator's videos is asked for none.
   */
  function proven(contentId: string, v: RetainedVideo, endorsed: Map<string, number>) {
    const out = new Map<string, { id: string; name?: string; url: string; price: number; offerUntil: number; delivered: number; why: string }>();
    const failing = new Set<string>();
    for (const [other, st] of videosDb.all()) {
      if (other === contentId) continue;
      for (const [id, s] of Object.entries(st.sellers)) {
        if (s.restUntil > nowSec()) failing.add(id);
        if (!s.retained || s.offerUntil <= nowSec() || s.delivered < policy.minDelivered || s.recent.length < policy.minTests || passRate(s) < policy.minPass || speed(s) > policy.maxMs || s.price > policy.maxPrice) continue;
        const delivered = (out.get(id)?.delivered ?? 0) + s.delivered;
        out.set(id, { id, name: s.name, url: s.url, price: s.price, offerUntil: s.offerUntil, delivered, why: `${delivered} segments delivered for this creator's other videos` });
      }
    }
    const own = [...out.values()].sort((a, b) => b.delivered - a.delivered);
    const others = trusted
      .filter((x) => !out.has(x.seller) && x.price <= policy.maxPrice && x.unit === v.manifest.unit)
      .map((x) => ({ id: x.seller, name: x.name, url: x.url, price: x.price, offerUntil: nowSec() + 3600, delivered: 0, why: `retained by ${endorsed.get(x.seller) ?? 1} trusted creator(s)` }));
    return [...own, ...others].filter((x) => !failing.has(x.id) && (endorsed.get(x.id) ?? 0) >= policy.minEndorsements);
  }

  async function look(v: RetainedVideo, endorsed: Map<string, number>) {
    const contentId = v.manifest.contentId;
    const sk = ticketSecret(o.ticketSk, contentId);
    const st: VideoState = videosDb.get(contentId) ?? { seq: 0, recordedAt: nowSec(), sellers: {}, listedAt: 0 };
    const save = () => videosDb.put(contentId, st);
    // Who offers it. (Offers are free to post: only so many are looked at, the cheapest first, those trusted creators retain before others.)
    const found = (await o.relays.query([{ kinds: [KIND.seedOffer], '#d': [v.manifestSha256] }])).events;
    if (o.testVia) for (const ev of found) for (const [origin, keys] of pinsFromTags(ev.tags, pinScope(ev))) o.testVia.pin(defaultGateway(origin), keys, ev.pubkey);
    const offers = found
      .map((e) => parseSeedOffer(e))
      .filter((x) => !!x && x.unit === v.manifest.unit && x.mint === o.wallet.mintUrl && x.price > 0 && x.price <= policy.maxPrice)
      .map((x) => x!)
      .sort((a, b) => (endorsed.get(b.seller) ?? 0) - (endorsed.get(a.seller) ?? 0) || a.price - b.price);
    for (const x of offers) {
      const s = st.sellers[x.seller];
      if (s) Object.assign(s, { url: x.url, price: x.price, offerUntil: x.expires, name: x.name });
      else if (Object.values(st.sellers).filter((y) => !y.retained && y.offerUntil > nowSec()).length < 4 * policy.maxSeeders)
        st.sellers[x.seller] = newSeller({ name: x.name, url: x.url, price: x.price, offerUntil: x.expires });
    }
    save();
    await Promise.all(
      Object.entries(st.sellers).map(async ([id, s]) => {
        if (s.order) await place(s, id);
        if (s.retained) await collect(contentId, id, s, sk, v.manifest.segments.length ? Math.min(...v.manifest.segments.map((x) => x.price)) : 0).catch(() => undefined);
        if (s.retained && (s.retained.left <= 0 || s.retained.until <= nowSec()) && s.offerUntil <= nowSec()) s.retained = s.loyal = undefined;
        if (v.live?.ended || Date.now() / 1000 < s.nextTest || nowSec() < s.restUntil || (!s.retained && s.offerUntil <= nowSec())) return;
        const t = await test(v, s, sk);
        // The first tests come sooner, so that a new seeder is not kept waiting for days.
        s.nextTest = Date.now() / 1000 + (s.recent.length < policy.minTests ? gap() / 10 : gap());
        if (t === 'skip') return;
        s.recent = [...s.recent, t].slice(-RECENT);
        s.tests++;
        if (t.ok) s.passed++, s.times.push(Math.round(t.ms));
        // Two failures among the last tests and below the bar: no longer endorsed, whatever is left of its capacity.
        if (s.recent.filter((x) => !x.ok).length >= 2 && passRate(s) < policy.minPass) {
          if (s.retained) log(`${s.name ?? id.slice(0, 8)} dropped: passed ${Math.round(passRate(s) * 100)}% of its last ${s.recent.length} tests`);
          Object.assign(s, { retained: undefined, loyal: undefined, recent: [], restUntil: nowSec() + policy.restSec });
        }
      }),
    );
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
        return s.offerUntil > nowSec() && s.restUntil <= nowSec() && s.recent.length >= Math.max(1, policy.minTests - e) && passRate(s) >= policy.minPass && speed(s) <= policy.maxMs && e >= policy.minEndorsements;
      })
      .map(([id, s]) => {
        const passed = s.recent.filter((t) => t.ok).length;
        const e = 5 * (endorsed.get(id) ?? 0);
        const fail = failureChance([{ checks: s.recent.length + e, failures: s.recent.length - passed, firstSeen: 0, lastSeen: 0 }], { failure: 0.2, weight: 5 });
        return { id, s, score: effectivePrice(s.price, fail) * (s.retained ? 0.8 : 1) }; // (kept for being a little worse: no flapping)
      })
      .sort((a, b) => a.score - b.score)
      .slice(0, policy.maxSeeders);
    if (good.length < policy.maxSeeders && nowSec() - Date.parse(v.manifest.createdAt) / 1000 < policy.newVideoDays * 86_400)
      for (const x of proven(contentId, v, endorsed)) {
        if (good.length >= policy.maxSeeders) break;
        if (good.some((g) => g.id === x.id)) continue;
        const had = st.sellers[x.id];
        if (had && (had.recent.length || had.retained || had.order || had.invited || had.restUntil > nowSec())) continue; // judged by what it does here
        const s = (st.sellers[x.id] = { ...newSeller(x), ...(had && { nextTest: had.nextTest }), invited: true });
        log(`${s.name ?? x.id.slice(0, 8)} asked to hold "${v.manifest.title}", new: ${x.why}`);
        good.push({ id: x.id, s, score: 0 });
      }
    for (const { id, s } of good) {
      const r = s.retained;
      const ending = !!r && r.until - nowSec() <= days(v) * 8640;
      if (s.order || (r && r.left > r.bought / 4 && !ending)) continue;
      if (r && r.left > r.bought / 4 && s.delivered === r.from) continue; // it runs out and no viewer used it: not bought again
      await buyAhead(v, id, s, sk);
      save(); // the money is written down before it goes
      if (s.order) await place(s, id);
      save();
    }
    for (const [id, s] of Object.entries(st.sellers)) if (s.bonus || s.loyal) await payBonus(contentId, s, id, save);
    await record(v, st, sk);
    await publishList(v, st, sk);
    save();
  }

  /** The next record of the chain, if anything happened and it is time; the tickets behind it go to the mirrors first. */
  async function record(v: RetainedVideo, st: VideoState, sk: Uint8Array, last = false) {
    const contentId = v.manifest.contentId;
    const send = async () => {
      const ok = [...(await o.relays.publish(st.sending!)).values()].some((r) => r.ok);
      if (ok) st.sending = undefined;
      return ok;
    };
    if (st.sending && !(await send())) return;
    if (!last && nowSec() - st.recordedAt < policy.recordEverySec) return;
    const sellers: SellerPeriod[] = [];
    const counted: string[] = [];
    for (const [id, s] of Object.entries(st.sellers)) {
      const mine = pending.all().filter(([k]) => k.startsWith(`${contentId}:${id}:`));
      if (!mine.length && !s.tests && !s.bought && !s.bonusPaid) continue;
      let tickets: string | undefined;
      if (mine.length) {
        const file = packTickets(mine.map(([, t]) => t));
        tickets = createHash('sha256').update(file).digest('hex');
        const up = await Promise.allSettled(v.sources.map((m) => uploadBlob(m, file, 'application/octet-stream', tickets!, o.nostrSk, 'delivery tickets', 15_000)));
        if (!up.some((r) => r.status === 'fulfilled')) return; // no numbers without what backs them
      }
      sellers.push({ seller: id, delivered: mine.length, ...(tickets && { tickets }), tests: s.tests, passed: s.passed, ...(s.times.length && { medianMs: median(s.times)! }), bought: s.bought, ...(s.bonusPaid && { bonus: s.bonusPaid }) });
      counted.push(...mine.map(([k]) => k));
    }
    if (!sellers.length) return;
    const to = nowSec();
    const ev = recordEvent({ v: 1, contentId, manifestSha256: v.manifestSha256, ticketKey: ticketPublic(sk), seq: st.seq, ...(st.head && { prev: st.head }), from: st.recordedAt, to, sellers }, o.nostrSk);
    Object.assign(st, { sending: ev, seq: st.seq + 1, head: ev.id, recordedAt: to });
    for (const s of Object.values(st.sellers)) Object.assign(s, { tests: 0, passed: 0, times: [], bought: 0, bonusPaid: undefined });
    db.atomic(() => {
      videosDb.put(contentId, st);
      for (const k of counted) pending.delete(k);
    });
    await send();
  }

  async function publishList(v: RetainedVideo, st: VideoState, sk: Uint8Array) {
    const retained = Object.entries(st.sellers)
      .filter(([, s]) => s.retained && s.retained.left > 0 && s.retained.until > nowSec())
      .map(([seller, s]) => ({ seller, ...(s.name && { name: s.name }), url: s.url, since: s.retained!.since, receipt: s.retained!.receipt }));
    const bonus = policy.bonusPct > 0 ? { pct: policy.bonusPct, days: policy.bonusDays } : undefined;
    const now = JSON.stringify(bonus && retained.length ? [retained, bonus] : retained);
    if (now === (st.listed ?? '[]') && (nowSec() - st.listedAt < 6 * 3600 || !retained.length)) return;
    const ev = retainerListEvent({ contentId: v.manifest.contentId, manifestSha256: v.manifestSha256, ticketKey: ticketPublic(sk), retained, ...(bonus && { bonus }) }, o.nostrSk);
    if ([...(await o.relays.publish(ev)).values()].some((r) => r.ok)) Object.assign(st, { listed: now, listedAt: nowSec() });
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
          if (!by.has(r.seller)) trusted.push({ seller: r.seller, name: r.name, url: r.url, price: parseReceipt(r.receipt)!.price, unit: parseReceipt(r.receipt)!.unit });
          by.set(r.seller, (by.get(r.seller) ?? new Set()).add(ev.pubkey));
        }
    }
    return new Map([...by].map(([k, s]) => [k, s.size]));
  }

  let running: Promise<void> = Promise.resolve();
  let stopped = false;
  const tick = () =>
    (running = running
      .catch(() => undefined)
      .then(async () => {
        if (stopped) return;
        db.prune();
        await readPolicy().catch((e: Error) => log(`the policy cannot be read (${e.message}): the last good one stays`));
        const endorsed = await endorsements();
        for (const v of await o.videos()) if (!stopped) await look(v, endorsed).catch((e: Error) => log(`retainers for ${v.manifest.title}: ${e.message}`));
      }));
  const timer = o.checkMs === 0 ? undefined : setInterval(() => void tick(), o.checkMs ?? 60_000);
  timer?.unref();

  return {
    pubkey: me,
    policy,
    tick,
    spentToday,
    state: (contentId: string) => videosDb.get(contentId),
    close: async () => {
      stopped = true;
      clearInterval(timer);
      await running.catch(() => undefined);
      db.close();
    },
  };
}
