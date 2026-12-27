/**
 * A creator's retainers, run without the creator (docs/RETAINERS.md). For
 * each video, over and over: find the seeders that offer it, test them as a
 * viewer would, buy capacity ahead from those that meet the creator's
 * policy, tell viewers who they are, count what they deliver by the tickets
 * viewers gave them, buy more from those that are used, and drop those that
 * fail. The creator sets the policy and the budget; nothing else needs a
 * decision.
 */
import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { decodePaymentRequest } from '@cashu/cashu-ts';
import { effectivePrice, failureChance } from '../lib/market.ts';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { liveManifest, liveSegment, liveStaleSeconds, verifyLiveStart, type LiveWindow } from '../lib/live.ts';
import { levelCount, segmentAt, verifyManifest, type Manifest, type SignedManifest } from '../lib/manifest.ts';
import { StateDb } from '../lib/state-db.ts';
import { mineSliced } from '../lib/pow.ts';
import { checkOwnTicket, ownTicket, packTickets, ticketHeader, ticketPublic, ticketSecret, unpackTickets, type Ticket } from '../lib/tickets.ts';
import type { ViewerWallet } from '../lib/viewer-wallet.ts';
import { authHeader } from '../lib/http-auth.ts';
import { defaultGateway, fetchGatewayPins, pinScope, pinTags, pinsFromTags, type OhttpClient, type PinnedKey } from '../lib/ohttp.ts';
import { powFor } from '../web/tube/pow-client.ts';
import { mayAsk, plainAddress, saysPrivate } from './address.ts';
import { readAtMost } from './backup.ts';
import { NO_CAPACITY, type BonusPayment, type CapacityOrder, type ServedTicket } from './capacity.ts';
import { KIND, now, parseSeedOffer, pubkeyOf, sign, uploadBlob, type NostrEvent, type RelayPool, powAsked } from './nostr.ts';
import { addUp, parseReceipt, parseRecord, parseRetainerList, recordTemplate, retainerListTemplate, type SellerPeriod, type StatRecord, type Sums } from './retainer-events.ts';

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
   * key's price less what was paid for each).
   */
  firstSegments: number;
  maxSegments: number;
  /** Segments bought the first time for a live stream, where every viewer wants the same ones at once. */
  liveSegments: number;
  /** How long bought capacity is good for (days; one at most for a live stream). */
  days: number;
  /** Mean time between tests of one seeder (seconds); each comes at a random moment. */
  testEverySec: number;
  /** Most segments one test asks for, one after another at playing pace, as a viewer does. */
  testSegments: number;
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
  budgetPerDay: 200, maxSeeders: 3, maxPrice: 2, firstSegments: 20, maxSegments: 2000, liveSegments: 60, days: 7, testEverySec: 14_400, testSegments: 5, minTests: 3, minPass: 0.9, maxMs: 8000,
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
  live?: { ended: boolean; price: number; /** Its segments as listed at this moment, the newest included: what viewers ask for. */ newest?: () => Promise<Manifest['segments']> };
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

/** The live streams in a creator's folder: those on air, and the ended ones of a month, for the agent to settle those it has not (it may have been off as they ended). */
export async function ownStreams(creatorDir: string, sources: string[]): Promise<RetainedVideo[]> {
  const out: RetainedVideo[] = [];
  for (const id of await readdir(join(creatorDir, 'public')).catch(() => [] as string[])) {
    const dir = join(creatorDir, 'public', id);
    const at = (await stat(join(dir, 'live.json')).catch(() => undefined))?.mtimeMs ?? 0;
    if (at < Date.now() - 30 * 86_400_000) continue; // (written at each segment)
    try {
      const raw = await readFile(join(dir, 'start.json'));
      const w = JSON.parse(await readFile(join(dir, 'live.json'), 'utf8')) as LiveWindow;
      const start = verifyLiveStart(w.start);
      if (!start.ok || !w.entries.length) continue;
      const ended = !!w.end || Date.now() - at > 1000 * liveStaleSeconds(start.value);
      // Not the newest two: a seeder may still be copying those.
      const segments = w.entries.slice(-12, -2).map((e) => liveSegment(e.body, start.value));
      out.push({ manifest: { ...liveManifest(start.value), segments }, manifestSha256: createHash('sha256').update(raw).digest('hex'), sources, live: {
        ended, price: start.value.price,
        newest: async () => (JSON.parse(await readFile(join(dir, 'live.json'), 'utf8')) as LiveWindow).entries.slice(-12).map((e) => liveSegment(e.body, start.value)),
      } });
    } catch {
      // being written, or not a stream
    }
  }
  return out;
}

interface Test {
  ok: boolean;
  ms: number;
  /** For tickets, as viewers ask (not bought with a token). */
  tickets?: true;
}
/** What a test came to: no result (busy, no money), the video is not there, or it says all that was paid for is used, or it does not answer at all. */
type Tested = Test | 'skip' | 'absent' | 'used' | 'away';
interface Seller {
  name?: string;
  url: string;
  price: number;
  offerUntil: number;
  /** The OHTTP keys it signed itself, by gateway. */
  keys?: Record<string, PinnedKey[]>;
  /** Not tested, for want of those keys: said once in the log. */
  noKeys?: boolean;
  /** First seen: one that is not bought from within a day makes way for others. */
  added: number;
  recent: Test[];
  nextTest: number;
  /** That was planned by how fast viewers use it, and is planned anew with each TEST_USE segments. */
  byUse?: boolean;
  /** How long viewers took for the last TEST_USE segments (seconds). `paceAt`, `paceFrom`: since when, and from which delivery on, the next ones are counted. */
  pace?: number;
  paceAt?: number;
  paceFrom?: number;
  /** How long what was bought last was good for, once it is used up (seconds). */
  lasted?: number;
  /** It passed a test for tickets since the last purchase. */
  checked?: boolean;
  /** It passed one at all since it was first paid, or dropped. Until then it counts as new, whatever tickets it shows: it may have taken them and given nothing. */
  servesTickets?: boolean;
  /** Looks in a row that gave no result. */
  skips?: number;
  /** Set while it holds capacity bought from us. `bought`: all it held after the last purchase. */
  retained?: { since: number; receipt: NostrEvent; bought: number; left: number; until: number; at: number; /** `delivered` when it was bought. */ from: number };
  /** Bought from at least once: part of the record from then on. */
  known?: boolean;
  /** Chosen for its work elsewhere, before it offered this video; `proven`: for this creator's own viewers. */
  invited?: boolean;
  proven?: boolean;
  /** What is left of each purchase, the oldest first, and the price paid; and what its deliveries left the creator (thousandths). */
  lots?: { left: number; price: number }[];
  gain?: number;
  /** Nobody used what was bought last: when that ran out; and how often in a row. */
  unused?: number;
  unusedTimes?: number;
  /** It has no room, or a higher price than its offer: asked again after this. */
  fullUntil?: number;
  /** At a new address: tested there again before anything signed goes to it. `here`: tests passed there in a row; `movedAt`: when it had a new one last. */
  moved?: boolean;
  here?: number;
  movedAt?: number;
  /** Segments our own tests have used, that its tickets have not shown yet. */
  testing?: number;
  /** It said all that was paid for is used, at this time: its tickets must show it. */
  saysUsed?: number;
  /** Its list of tickets could not be read since: off the list, until that can be read and it sells the video. `unread`: the last time, too. */
  away?: number;
  unread?: boolean;
  /** Times it was dropped without a week on the list in between, and what it had delivered at the last. */
  drops?: number;
  dropped?: number;
  /** `paying`: money for an order is being made. `order`: kept until its receipt is here, or the money is on its way back. */
  /** `taken`: the mint says its token is spent, so the seeder has it; `next`: when it is sent again; `unwanted`: the seeder was dropped meanwhile. */
  paying?: boolean;
  order?: CapacityOrder & { cost: number; tries: number; at: number; row: string; taken?: boolean; next?: number; unwanted?: boolean };
  /** Orders refused in a row: asked again after ever longer. */
  refused?: number;
  /** Being tested now. */
  busy?: boolean;
  /** Its unbroken run here, and the bonus earned in it (thousandths). */
  loyal?: { since: number; earned: number };
  /** A bonus on its way: kept until the seeder has it, or the money is on its way back. */
  bonus?: BonusPayment & { cost: number; tries: number; row: string; at?: number; next?: number };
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
  /** Sending it failed so many times: tried again after ever longer. */
  refusals?: number;
  sendAt?: number;
  /** A stream: when it was first seen to be over, and that nothing is left to settle. */
  overAt?: number;
  settled?: boolean;
  /** Did any relay answer when its offers were last asked for? */
  looked?: boolean;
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
/** A seeder that passes its tests is tested so many times less often at most (while no viewer uses it): its tests are paid out of what was bought for viewers. */
const IDLE = 24;
/** Segments that viewers use for each test of a seeder that passes them, on average. (A test takes about four.) */
const TEST_USE = 20;
/** Without a test for tickets since the last purchase, no more is bought than viewers use in so long (seconds): time enough for a test to come. */
const TEST_TIME = 300;
/** Pages of tickets read from one seeder in one look, and the time for it. */
const PAGES = 5;
const COLLECT_MS = 20_000;
/** Videos seen to at once. */
const VIDEOS_AT_ONCE = 8;
/** After so many days, what nobody used is bought once more: a video may find viewers late. (Sooner from a seeder that viewers did use before.) */
const QUIET_DAYS = 90;
/** One that says "all used" must show the tickets within this time (seconds). */
const SHOW_SEC = 3 * 3600;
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
  /** How long a test waits between segments, against how long they play (1; test runs: 0). */
  pace?: number;
  log?: (m: string) => void;
}) {
  const policy: RetainerPolicy = { ...DEFAULT_POLICY };
  const readPolicy = async () => void Object.assign(policy, checkPolicy({ ...DEFAULT_POLICY, ...(typeof o.policy === 'function' ? await o.policy() : o.policy) }));
  await readPolicy();
  const log = o.log ?? (() => undefined);
  const me = pubkeyOf(o.nostrSk);
  let stopped = false;
  const stopping = new AbortController();
  setMaxListeners(0, stopping.signal);
  const db = new StateDb(o.dbFile);
  const lease = await db.takeLease('retainers', { alive: () => !stopped, onLost: () => ((stopped = true), log('another agent has taken over: this one stops')) }).catch((e: Error) => {
    db.close();
    throw e;
  });
  const videosDb = db.table<VideoState>('retainer-videos');
  /** Tickets counted, by contentId:seller:nonce (a viewer picks its own numbers, and may pick one used elsewhere). 3: found in our earlier records. */
  const seen = db.table<1 | 3>('retainer-seen');
  const pending = db.table<Ticket>('retainer-pending'); // contentId:seller:nonce, delivered since the last record
  const spending = db.table<number>('retainer-spent'); // time:random:kind -> amount
  const avoid = db.table<1>('retainer-avoid'); // contentId:seller, until it expires
  const owed = db.table<{ token: string; cost: number; row: string; who: string }>('retainer-owed'); // tokens to take back
  const unsent = db.table<{ ev: NostrEvent; missing: string[]; tries?: number; at?: number }>('retainer-unsent'); // events some relay does not have
  const files = db.table<{ data: string; sources: string[] }>('retainer-files'); // published ticket files, by hash
  const filesDue = db.table<number>('retainer-files-due'); // when to look whether the mirrors still have each
  const failedNew = db.table<number>('retainer-failed-new'); // seller that failed a new video it was asked for -> what it had delivered in all
  const nowSec = () => Math.floor(Date.now() / 1000);

  // ---- money

  /** `new`: on a seeder that has delivered nothing yet, a test or (`first`) a purchase. */
  type Kind = 'known' | 'new' | 'first' | 'bonus';
  /** Of a day's budget, for bonuses: those of a month come to three days' purchases, and are all due at once. */
  const BONUS_PART = 1 / 3;
  const spent = (kinds?: Kind[]) => spending.all().reduce((t, [k, v]) => (Number(k.split(':')[0]) > nowSec() - DAY && (!kinds || kinds.includes((k.split(':')[2] ?? 'known') as Kind)) ? t + v : t), 0);
  const spentToday = () => spent();
  /** Has it delivered? Its tickets alone do not say so. */
  const known = (s: Seller) => s.delivered > 0 && !!s.servesTickets;
  /**
   * Set an amount aside, before the money moves: undefined if the budget has
   * no room for it. Names cost nothing, so all seeders that are not `known`
   * share half of it (always enough for one first purchase).
   */
  /** The most that `reserve` would set aside for this kind now. */
  const allowed = (kind: Kind) => {
    const all = policy.budgetPerDay - spent();
    if (kind === 'bonus') return Math.min(all, policy.budgetPerDay * BONUS_PART - spent(['bonus']));
    return kind === 'known' || (kind === 'first' && !spent(['first'])) ? all : Math.min(all, policy.budgetPerDay / 2 - spent(['new', 'first']));
  };
  /** What the owner should know, in the log: once, and again each day that it goes on. */
  const told = new Map<string, number>();
  function tell(key: string, what: string) {
    if ((told.get(key) ?? 0) > nowSec() - DAY) return;
    told.set(key, nowSec());
    log(what);
  }
  function reserve(amount: number, kind: Kind): string | undefined {
    if (spent() + amount > policy.budgetPerDay) return undefined;
    if (kind === 'bonus' && amount > allowed('bonus')) return undefined;
    if (kind !== 'known' && kind !== 'bonus' && spent(['new', 'first']) + amount > policy.budgetPerDay / 2 && (kind === 'new' || spent(['first']) > 0)) return undefined;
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
    if (!o.testVia) return fetch(url, { ...init, redirect: 'error' });
    const keys = JSON.stringify(s.keys ?? {});
    let c = clients.get(id);
    if (c?.keys !== keys) {
      if (clients.size > 500) clients.clear();
      clients.set(id, (c = { keys, client: o.testVia.withKeys(s.keys ?? {}) }));
    }
    return c!.client.fetch(url, init);
  }
  /**
   * Does the way the tests go work at all? If not, no test says anything of a
   * seeder. The relay itself must answer (a web server in front of it that
   * says 502 is not an answer), and, where the video's own key server can be
   * reached directly, a request through the relay must reach it too.
   */
  let way: { at: number; ok: Promise<boolean> } | undefined;
  let line: { at: number; ok: Promise<boolean> } | undefined;
  /** Does this machine reach anybody? The mint or the creator's own server will do. */
  function lineUp(keyServer: string): Promise<boolean> {
    if (line && Date.now() - line.at < 5_000) return line.ok;
    const answers = (url: string) => fetch(url, { signal: AbortSignal.timeout(5_000) }).then((r) => (void r.body?.cancel(), true), () => false);
    line = { at: Date.now(), ok: Promise.all([`${o.wallet.mintUrl.replace(/\/$/, '')}/v1/info`, ...(plainAddress(keyServer) ? [keyServer] : [])].map(answers)).then((x) => x.some(Boolean)) };
    return line.ok;
  }
  function relayUp(keyServer: string): Promise<boolean> {
    const via = o.testVia;
    if (way && Date.now() - way.at < 5_000) return way.ok;
    const look = async () => {
      if (!via) return lineUp(keyServer);
      const up = await fetch(via.relay, { signal: AbortSignal.timeout(5_000) }).then((r) => (void r.body?.cancel(), r.status < 500), () => false);
      if (!up || !plainAddress(keyServer)) return up;
      const gateway = defaultGateway(keyServer);
      const pins = await fetchGatewayPins(gateway).catch(() => undefined);
      if (!pins?.length) return up; // (that server is down itself, or has no gateway: it can tell us nothing)
      return via.withKeys({ [gateway]: pins }).fetch(`${keyServer.replace(/\/$/, '')}/`, { signal: AbortSignal.timeout(10_000) }).then((r) => (void r.body?.cancel(), true), () => false);
    };
    way = { at: Date.now(), ok: look() };
    return way.ok;
  }

  /** When this run began: while none ran, nobody asked whether a seeder was back. */
  const began = nowSec();
  const usable = (s: Seller) => !!s.retained && s.retained.left > 0 && s.retained.until > nowSec() + 60;
  const idle = (s: Seller) => !!s.retained && s.delivered === s.retained.from;

  /**
   * The number of a ticket made by us for a test: random to anyone else, and
   * known to us again without having to be remembered (a folder may be lost,
   * or an old copy put back).
   */
  const testKey = createHmac('sha256', Buffer.from(o.ticketSk, 'hex')).update('ppk-test-tickets').digest();
  const markOf = (half: string) => createHmac('sha256', testKey).update(half).digest('hex').slice(0, 32);
  const testNonce = () => {
    const half = randomBytes(16).toString('hex');
    return half + markOf(half);
  };
  const ownTest = (nonce: string) => nonce.slice(32) === markOf(nonce.slice(0, 32));

  /**
   * A short viewing, as any viewer's: some segments in a row from a random
   * place, at playing pace, for tickets like a viewer's. (One segment by
   * itself would be a test for sure: a seeder could serve whoever begins and
   * nobody who goes on.) Of a seeder not retained yet, one segment is bought.
   */
  async function test(v: RetainedVideo, id: string, s: Seller, sk: Uint8Array, most: number): Promise<Tested> {
    const m = v.manifest;
    if (!m.segments.length) return 'skip'; // a stream that has just begun
    if (o.testVia && !Object.keys(s.keys ?? {}).length) {
      // Nothing can be sent to it the way viewers' requests go: that is no failed test.
      if (!s.noKeys) log(`${s.name ?? id.slice(0, 8)} cannot be tested: its offer names no OHTTP keys`);
      s.noKeys = true;
      return 'skip';
    }
    s.noKeys = undefined;
    const level = randomInt(levelCount(m));
    // Where viewers begin with tickets: half of them at the second segment (the first ticket comes with the first key, so
    // no viewer has one for the first), the others anywhere after it. Of a stream: at its newest, and on as it grows.
    let segments = v.live?.newest ? await v.live.newest().catch(() => m.segments) : m.segments;
    if (!segments.length) return 'skip';
    const start = v.live ? Math.max(0, segments.length - 1 - randomInt(3)) : segments.length < 2 ? 0 : randomInt(2) ? 1 : randomInt(1, segments.length);
    const segment = (i: number) => (v.live ? segments[i]! : segmentAt(m, level, i)!);
    /** A stream's next segment, as soon as it is listed: false if none comes in time. */
    const listed = async (i: number, since: string) => {
      for (const end = Date.now() + (o.pace ?? 1) * 3000 * segments[0]!.duration; ; await sleep(500, undefined, { signal: stopping.signal })) {
        const now = await v.live!.newest!().catch(() => segments);
        const at = now.findIndex((x) => x.cipherSha256 === since);
        if (at >= 0 && now.length > at + 1) return (segments = [...segments.slice(0, i), ...now.slice(at + 1)]), true;
        if (Date.now() >= end) return false;
      }
    };
    // It may still be copying the video: a long one takes longer.
    const fresh = !!s.retained && nowSec() - s.retained.since < Math.min(DAY / 4, 120 + m.segments.length * levelCount(m));
    const signal = () => AbortSignal.any([stopping.signal, AbortSignal.timeout(30_000)]);
    const right = async (res: Response, sha: string) => {
      const b = await readAtMost(res, 64 << 20);
      return !!b && createHash('sha256').update(b).digest('hex') === sha;
    };
    const failed = async (silent = false): Promise<Tested> => {
      if (stopped) return 'skip';
      if (await relayUp(m.keyServer)) return silent ? 'away' : { ok: false, ms: 0 };
      tell('way', `tests do not get through from here${o.testVia ? ' (the OHTTP relay, or from it to the key server)' : ''}: until they do, they say nothing of any seeder, and none is dropped`);
      return 'skip';
    };
    try {
      // (The last quarter of what no viewer has used yet is kept for viewers. At a new address its list of tickets is not read yet: what our tests used there is reckoned.)
      const spare = () => usable(s) && !(s.moved && s.saysUsed) && (!(idle(s) || s.moved) || s.retained!.left - (s.testing ?? 0) > (idle(s) ? s.retained!.bought / 4 : 0));
      if (spare()) {
        const long = s.moved || policy.testSegments < 2 ? 1 : randomInt(v.live ? Math.min(3, Math.floor(policy.testSegments)) : 2, Math.floor(policy.testSegments) * (randomInt(10) ? 1 : 4) + 1); // (now and then a long one; at a new address one will do)
        const n = v.live?.newest ? long : Math.min(segments.length - start, long);
        const times: number[] = [];
        for (let i = 0; i < n && (!i || spare()); i++) {
          if (v.live?.newest && start + i >= segments.length && !(await listed(start + i, segment(start + i - 1).cipherSha256))) break;
          // (The first two at once, as a player fills its buffer; then one each time one has been played, or a stream has a new one.)
          if (i && !v.live) await sleep((o.pace ?? 1) * (i === 1 ? 300 * Math.random() : segment(start + i).duration * 1000 * (0.7 + 0.6 * Math.random())), undefined, { signal: stopping.signal });
          const { cipherSha256 } = segment(start + i);
          const t = ownTicket(sk, { creator: me, seller: id }, testNonce());
          let t0 = 0;
          let res!: Response;
          // (Busy: asked again as a viewer's page does, which leaves after three in a row.)
          for (let busy = 0; busy < 3; busy++) {
            if (busy) await sleep((o.pace ?? 1) * 2_000 * (1 + Math.random() / 2), undefined, { signal: stopping.signal });
            t0 = performance.now();
            res = await secretly(id, s, `${s.url}/${cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(t, ticketPublic(sk), me) }, signal: signal() });
            if (res.status !== 503) break;
            void res.body?.cancel();
          }
          // (A stream's newest may be on its way to it still: asked again every half second for as long as the page does, and a little more.)
          for (let k = 0; k < Math.max(8, Math.ceil(segment(start + i).duration)) && res.status === 404 && v.live; k++) {
            void res.body?.cancel();
            await sleep((o.pace ?? 1) * 500, undefined, { signal: stopping.signal });
            t0 = performance.now();
            res = await secretly(id, s, `${s.url}/${cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(t, ticketPublic(sk), me) }, signal: signal() });
          }
          if (res.status === 404 && fresh) return 'skip';
          if (res.status === 409 && new TextDecoder().decode(await readAtMost(res, 1000)) === NO_CAPACITY) return 'used';
          if (res.status === 200) s.testing = (s.testing ?? 0) + 1;
          if (res.status !== 200 || !(await right(res, cipherSha256))) return await failed(res.status >= 500 && res.status !== 503);
          times.push(performance.now() - t0);
        }
        return { ok: true, ms: median(times)!, tickets: true };
      }
      const { cipherSha256 } = segment(start);
      const url = `${s.url}/${cipherSha256}`;
      const ask = await secretly(id, s, url, { signal: signal() });
      void ask.body?.cancel();
      if (ask.status === 404) return fresh ? 'skip' : 'absent';
      if (ask.status === 503) return 'skip'; // busy: it has taken no money for this
      const pr = ask.status === 402 ? decodePaymentRequest(ask.headers.get('X-Cashu') ?? '') : undefined;
      const price = pr?.amount?.toNumber() ?? NaN;
      if (!pr || pr.unit !== m.unit || (pr.mints && !pr.mints.includes(o.wallet.mintUrl)) || !(price > 0 && price <= Math.min(s.price, most))) return ask.status >= 500 ? await failed(true) : { ok: false, ms: 0 };
      const row = reserve(price + 2, known(s) ? 'known' : 'new');
      if (!row) return 'skip';
      const paid = await o.wallet.pay(price).catch(() => undefined);
      settle(row, paid?.cost ?? 0);
      if (!paid) return 'skip'; // our wallet or the mint, not the seeder
      const t0 = performance.now();
      let ok = false;
      let ms = 0;
      try {
        const res = await secretly(id, s, url, { headers: { 'X-Cashu': paid.token }, signal: signal() });
        ok = res.status === 200 && (await right(res, cipherSha256));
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
      return failed(true);
    }
  }

  /** Does it sell a segment of this video? (Asked for its price, and nothing is bought.) */
  async function sells(v: RetainedVideo, id: string, s: Seller): Promise<boolean> {
    const m = v.manifest;
    if (!m.segments.length) return false;
    const { cipherSha256 } = v.live ? m.segments[randomInt(m.segments.length)]! : segmentAt(m, randomInt(levelCount(m)), randomInt(m.segments.length))!;
    try {
      const res = await secretly(id, s, `${s.url}/${cipherSha256}`, { signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(30_000)]) });
      void res.body?.cancel();
      return res.status === 402;
    } catch {
      return false;
    }
  }

  /** No longer endorsed, whatever is left of its capacity, and left alone for a while. `away`: nobody could reach it, and that is all. */
  function drop(id: string, s: Seller, why: string, away = false) {
    if (s.order) s.order.unwanted = true;
    if (s.retained) log(`${s.name ?? id.slice(0, 8)} dropped: ${why}`);
    // One that failed a new video it was asked for is asked for no other until it has served more viewers elsewhere.
    if (s.invited && s.delivered < Math.max(1, policy.minDelivered)) failedNew.put(id, deliveredBy(id), nowSec() + 365 * DAY);
    // Dropped again, and not on the list for a week in between: left alone twice as long each time, a month at most. (What it delivered says
    // nothing: one that takes tickets and gives nothing has those to show.) One that was only away: no longer than the last time, if it
    // delivered more than it takes with it.
    const again = s.dropped !== undefined && !(s.retained && nowSec() - s.retained.since > 7 * DAY);
    s.drops = again ? (s.drops ?? 1) + Number(!away || s.delivered - s.dropped! <= Math.max(0, s.retained?.left ?? 0)) : 1;
    s.dropped = s.delivered;
    Object.assign(s, { retained: undefined, loyal: undefined, lots: undefined, recent: [], saysUsed: undefined, away: undefined, unread: undefined, nextTest: 0, testing: undefined, servesTickets: undefined, restUntil: nowSec() + Math.max(policy.restSec, Math.min(30 * DAY, policy.restSec * 2 ** (s.drops - 1))) });
  }
  function count(id: string, s: Seller, t: Test) {
    // (At a new address, off the list, nobody else asks it, as it knows: what it passes there brings it back, and makes up for no failure.)
    if (!(t.ok && s.moved && s.retained)) s.recent = [...s.recent, t].slice(-RECENT);
    if (s.moved) s.here = t.ok ? (s.here ?? 0) + 1 : 0;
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

  const deliveredBy = (id: string) => states().reduce((n, [, st]) => n + (st.sellers[id]?.delivered ?? 0), 0);

  /** Money that came to nothing: asked back at every round, until the mint says it is back, or spent. */
  const giveUp = (s: Seller, id: string, what: 'order' | 'bonus') => {
    const x = s[what]!;
    owed.put(x.id, { token: x.token, cost: x.cost, row: x.row, who: s.name ?? id.slice(0, 8) }, nowSec() + 30 * DAY);
    s[what] = undefined;
    return x.id;
  };

  /**
   * Send an order, or send it again: the seeder takes the money of one id
   * once. Without an answer five times, or for a day, the money is asked
   * back. If the seeder has it already, only its receipt is missing: the same
   * order is then sent for a week, ever more rarely.
   */
  async function place(v: RetainedVideo, s: Seller, id: string, save: () => void) {
    const x = s.order!;
    if ((x.next ?? 0) > nowSec()) return;
    const age = nowSec() - x.at;
    const { cost, tries: _t, at: _a, row: _row, taken: _k, next: _n, unwanted: _u, ...order } = x;
    // (Not to an address that has not passed the tests; and not for one that was dropped meanwhile: that only wants its money back.)
    const may = !s.moved && !x.unwanted && (x.taken || age <= DAY);
    if (may) x.tries++;
    const tries = x.tries;
    save();
    const res = may ? await post(`${s.url}/capacity`, JSON.stringify(order)) : undefined;
    if (res?.status === 200) {
      let ev: NostrEvent | undefined;
      try {
        ev = JSON.parse(res.text) as NostrEvent;
      } catch {
        // no receipt
      }
      const r = ev && parseReceipt(ev);
      if (ev && r && r.seller === id && r.id === x.id && r.contentId === x.contentId && r.segments === x.segments && r.price === x.price && r.creator === me && r.manifestSha256 === x.manifestSha256 && r.until === x.until) {
        s.known = true;
        s.bought += x.segments;
        if (x.unwanted) {
          // Dropped while this was on its way: it has the money, and is not endorsed for it.
          s.order = undefined;
          log(`${s.name ?? id.slice(0, 8)} took ${cost} ${o.wallet.unit} after it was dropped`);
          return save();
        }
        const was = s.retained;
        s.lots = [...(usable(s) ? (s.lots ?? []) : []), { left: x.segments, price: x.price }];
        // Its count of tickets served under this key starts here, or (its database lost) again from less than we have read.
        const before = /^\d{1,12}$/.test(res.served ?? '') ? Number(res.served) : undefined;
        if (before !== undefined && (!was || before < s.cursor)) s.cursor = before;
        s.retained = { since: was?.since ?? nowSec(), receipt: { id: ev.id, pubkey: ev.pubkey, created_at: ev.created_at, kind: ev.kind, tags: ev.tags, content: ev.content, sig: ev.sig }, bought: (usable(s) ? was!.left : 0) + x.segments, left: (usable(s) ? was!.left : 0) + x.segments, until: x.until, at: nowSec(), from: s.delivered };
        s.loyal ??= { since: nowSec(), earned: 0 };
        // One that will be used within a day is tested once at least, at any moment of its use alike: as long as the last one was good for, by what
        // was used of that (more is bought when a quarter is left).
        const lasts = was ? (0.75 * (s.lasted ?? nowSec() - was.at) * s.retained.bought) / Math.max(1, was.bought - Math.max(0, was.left)) : Infinity;
        if (!was) Object.assign(s, { byUse: undefined, pace: undefined, paceAt: nowSec(), paceFrom: s.delivered });
        putOff(v, s);
        if (lasts < DAY) (s.nextTest = Math.min(s.nextTest, Date.now() / 1000 + Math.random() * lasts)), (s.byUse = undefined);
        Object.assign(s, { lasted: undefined, checked: undefined, order: undefined, refused: undefined, saysUsed: undefined, unused: undefined, testing: undefined });
        log(`${was ? 'more' : 'retained:'} ${s.name ?? id.slice(0, 8)}, ${x.segments} segments ahead for ${cost} ${o.wallet.unit}`);
        return save();
      }
    }
    const refused = !!res && res.status < 500;
    if (!refused && !x.unwanted && !x.taken && age <= DAY && (s.moved || tries < 5 || res?.status === 503)) {
      if (tries >= 5) x.next = nowSec() + Math.min(900, 60 * 2 ** (tries - 5)); // ("send it again": it waits for the mint, say)
      return save(); // the same order again at a later look
    }
    if (refused) x.unwanted = true; // (from here on only its money is asked back, should the mint not answer now)
    // Refused, or no receipt: the money back, if it was not taken.
    const back = await o.wallet.takeBack(x.token).catch(() => ({ unsure: '' }));
    if (stopped || s.order !== x) return;
    const who = s.name ?? id.slice(0, 8);
    if ('back' in back) {
      settle(x.row, cost - back.back);
      log(`${who} sold no capacity (${res ? res.status : 'no answer'}): the money is back`);
    } else if ('unsure' in back || (!refused && !x.unwanted && age <= 7 * DAY)) {
      // The mint cannot tell, or the seeder has the money and may still give the receipt.
      if ('spent' in back) x.taken = true;
      if (!x.unwanted) x.next = nowSec() + Math.min(6 * 3600, 60 * 2 ** Math.min(10, Math.max(0, tries - 4)));
      if (age <= 30 * DAY) return save();
      log(`${who}: ${cost} ${o.wallet.unit} lost`);
    } else log(`${who} sold no capacity (${res ? res.status : 'no answer'}): ${cost} ${o.wallet.unit} lost`);
    s.order = undefined;
    s.refused = (s.refused ?? 0) + 1;
    const until = nowSec() + ('back' in back ? Math.min(600 * 2 ** (s.refused - 1), policy.restSec) : policy.restSec);
    // It kept the money: no endorsement. It only refused: nothing is bought for a while, and it is tested as long as it is on the list.
    if (!('back' in back) && s.retained) drop(id, s, 'it took money and gave no receipt');
    else if (usable(s)) s.fullUntil = Math.max(s.fullUntil ?? 0, until);
    else s.restUntil = Math.max(s.restUntil, until);
    save();
  }

  /** What a key of this video brings in, and so the most a segment may cost. */
  const keyPrice = (v: RetainedVideo) => v.live?.price ?? (v.manifest.segments.length ? Math.min(...v.manifest.segments.map((x) => x.price)) : 0);
  const mostFor = (v: RetainedVideo) => Math.min(policy.maxPrice, keyPrice(v));
  const days = (v: RetainedVideo) => (v.live ? Math.min(1, policy.days) : policy.days);

  /** Pay it for more, written down as `s.order`. 'later': it cannot sell now, and another may have its place; 'wait': the money is short, or nothing is to be bought. */
  async function buyAhead(v: RetainedVideo, id: string, s: Seller, sk: Uint8Array): Promise<'paid' | 'later' | 'wait'> {
    const r = s.retained;
    const first = v.live ? policy.liveSegments : policy.firstSegments;
    const left = usable(s) ? r!.left : 0;
    const used = r ? 1 - Math.max(0, r.left) / Math.max(1, r.bought) : 0;
    // What it should hold, less what it still has. (Its time running out with enough left: a few, which make all of it good for longer.)
    const stock = !r ? first : used >= 0.75 ? (s.delivered >= policy.minDelivered ? r.bought * 2 : r.bought) : Math.min(r.bought, Math.max(Math.ceil(first / 4), 2 * (s.delivered - r.from)));
    const wanted = !r ? first : Math.max(stock - left, Math.ceil(first / 4), Math.ceil(days(v) / s.price));
    let segments = Math.floor(Math.min(wanted, policy.maxSegments, first - left + (s.gain ?? 0) / 1000 / s.price));
    // Not tested for tickets since the last purchase: no more than the first time. (Whoever takes tickets and gives nothing would be paid ever more before a test finds it.)
    // But as much as viewers use in a few minutes, or where they are many no test would ever have the time to come.
    if (r && !s.checked) segments = Math.min(segments, Math.max(first, Math.ceil((TEST_TIME * (r.bought - Math.max(0, r.left))) / Math.max(1, s.lasted ?? nowSec() - r.at))));
    if (segments < 1) return 'wait';
    // Whose address is it, and has it room? (An offer may name another's. One that does not say is asked with the order.)
    const says = await fetch(`${s.url}/capacity`, { redirect: 'error', signal: AbortSignal.timeout(5_000) })
      .then(async (x) => (x.ok ? (JSON.parse(new TextDecoder().decode(await readAtMost(x, 10_000))) as { seller?: string; price?: number; room?: number }) : undefined))
      .catch(() => undefined);
    if (says?.seller !== undefined && says.seller !== id) {
      log(`${s.name ?? id.slice(0, 8)} offers another seeder's address`);
      s.restUntil = nowSec() + policy.restSec;
      return 'later';
    }
    if (typeof says?.room === 'number') segments = Math.min(segments, Math.floor(says.room));
    // No room, or its new offer is on its way.
    if (segments < 1 || (typeof says?.price === 'number' && says.price > s.price)) {
      s.fullUntil = nowSec() + Math.round(1800 * (0.5 + Math.random()));
      return 'later';
    }
    // What the budget and the wallet allow now, if that is less; but no crumbs.
    const kind = known(s) || s.proven ? 'known' : 'first';
    const least = Math.min(segments, Math.max(1, Math.ceil(first / 4)));
    const money = (n: number) => Math.floor(n / s.price);
    if (money(o.wallet.balance - 4) < least) {
      tell('wallet', `the agent's wallet holds ${o.wallet.balance} ${o.wallet.unit}, too little to buy capacity: nothing more is bought until money is put in`);
      return 'wait';
    }
    segments = Math.min(segments, money(o.wallet.balance - 4), money(allowed(kind) - 2));
    if (segments < least) return 'wait';
    const amount = segments * s.price;
    const row = reserve(amount + 2, kind);
    if (!row) return 'wait';
    const paid = await o.wallet.pay(amount).catch((e: Error) => void log(`no money for ${s.name ?? id.slice(0, 8)}: ${e.message}`));
    settle(row, paid?.cost ?? 0);
    if (!paid) return 'wait';
    // (For at most a day per unit paid: seeders keep nothing longer for so little.)
    s.order = {
      id: randomBytes(16).toString('hex'), seller: id, contentId: v.manifest.contentId, manifestSha256: v.manifestSha256, sources: v.sources.slice(0, 8), ticketKey: ticketPublic(sk),
      segments, price: s.price, until: nowSec() + Math.round(Math.min(days(v), amount) * DAY), token: paid.token, cost: paid.cost, tries: 0, at: nowSec(), row, ...(s.restUntil > nowSec() && { unwanted: true }), // (it may have failed its tests meanwhile)
    };
    return 'paid';
  }

  /** The bonus of a finished run (`over`: a stream has ended, and with it the run): sent, or sent again (the seeder takes the money of one id once). */
  async function payBonus(contentId: string, s: Seller, id: string, save: () => void, over = false) {
    if (!s.bonus) {
      const whole = Math.floor((s.loyal?.earned ?? 0) / 1000);
      // (In parts, if it is more than the budget has today; but no crumbs.)
      const amount = Math.floor(Math.min(whole, allowed('bonus') - 2));
      if (!s.retained || !s.loyal || whole < 1 || (!over && nowSec() - s.loyal.since < policy.bonusDays * DAY)) return;
      if (amount < Math.max(1, Math.min(whole, (policy.budgetPerDay * BONUS_PART) / 4)) || o.wallet.balance < amount + 4) return tell(`bonus:${contentId}:${id}`, `${s.name ?? id.slice(0, 8)} is owed a bonus of ${whole} ${o.wallet.unit}: it waits for ${o.wallet.balance < amount + 4 ? 'money in the wallet' : 'room in the day’s budget'}`);
      const row = reserve(amount + 2, 'bonus');
      if (!row) return; // owed: when the budget allows
      const paid = await o.wallet.pay(amount).catch(() => undefined);
      settle(row, paid?.cost ?? 0);
      if (!paid) return;
      s.bonus = { id: randomBytes(16).toString('hex'), seller: id, contentId, amount, token: paid.token, cost: paid.cost, tries: 0, row, at: nowSec() };
      s.loyal = { since: amount < whole ? s.loyal.since : nowSec(), earned: s.loyal.earned - amount * 1000 };
    }
    const x = s.bonus;
    x.at ??= nowSec();
    if ((x.next ?? 0) > nowSec()) return;
    x.tries++;
    save(); // the money is written down before it goes
    const { cost: _cost, tries, row: _row, at: _at, next: _next, ...payment } = x;
    const res = await post(`${s.url}/capacity/bonus`, JSON.stringify(payment));
    if (res?.status === 200) {
      s.bonusPaid = (s.bonusPaid ?? 0) + x.amount;
      s.bonus = undefined;
      log(`${s.name ?? id.slice(0, 8)}: a loyalty bonus of ${x.amount} ${o.wallet.unit}`);
    } else if ((res && res.status < 500) || nowSec() - x.at > 7 * DAY) {
      log(`${s.name ?? id.slice(0, 8)} did not take its bonus (${res ? res.status : 'no answer'})`);
      giveUp(s, id, 'bonus');
      save();
      // (Still earned: offered again when the next one is due.)
      if ((await takeBack(x.id)) === 'back' && s.loyal && !over) Object.assign(s.loyal, { since: nowSec(), earned: s.loyal.earned + x.amount * 1000 });
    } else x.next = nowSec() + (tries < 5 ? 0 : Math.min(6 * 3600, 60 * 2 ** Math.min(10, tries - 5))); // (away: sent again for a week)
    save();
  }

  /**
   * The tickets it served for, each checked and counted once. An honest
   * seeder checks each before it serves and takes none twice, so one that
   * shows a bad one, or one it has shown before, is dropped. A page of them,
   * and the place in the list, are written down together. 'all': its list was
   * read to the end; 'none': it could not be read.
   */
  async function collect(contentId: string, id: string, s: Seller, sk: Uint8Array, key: number, save: () => void): Promise<'all' | 'more' | 'none' | 'silent'> {
    const signal = AbortSignal.any([stopping.signal, AbortSignal.timeout(COLLECT_MS)]);
    const url = `${s.url}/capacity/tickets/${contentId}`;
    for (let page = 0; page < PAGES; page++) {
      let res: Response;
      let raw: Uint8Array | undefined;
      try {
        res = await fetch(`${url}?after=${s.cursor}`, { headers: headers('GET', url), redirect: 'error', signal });
        raw = res.ok ? await readAtMost(res, 4 << 20) : undefined;
      } catch (e) {
        if (page) return 'more'; // (a long list, and no time for all of it: it can be read)
        throw e;
      }
      if (!raw) return res.status >= 500 && res.status !== 503 ? 'silent' : 'none';
      const got = JSON.parse(new TextDecoder().decode(raw)) as { tickets: ServedTicket[] };
      if (!Array.isArray(got.tickets)) return 'none';
      if (!got.tickets.length) return 'all';
      const good: { t: ServedTicket; was: 'new' | 'test' | 'before' }[] = [];
      const here = new Set<string>();
      for (const t of got.tickets) {
        const nonce = String(t?.nonce);
        const had = seen.get(`${contentId}:${id}:${nonce}`);
        if (t?.n !== s.cursor + good.length + 1 || had === 1 || here.has(nonce) || !checkOwnTicket(t, sk, { creator: me, seller: id })) break;
        here.add(nonce);
        good.push({ t, was: had === 3 ? 'before' : ownTest(nonce) ? 'test' : 'new' });
        if (good.length % 50 === 0) await new Promise((r) => setImmediate(r)); // (3 ms each)
      }
      if (stopped || !s.retained) return 'none';
      db.atomic(() => {
        const keep = nowSec() + 2 * 365 * DAY;
        for (const { t, was } of good) {
          s.cursor++;
          s.retained!.left--;
          seen.put(`${contentId}:${id}:${t.nonce}`, 1, keep);
          // The oldest purchase is used up first; what a delivery leaves the creator is reckoned at the price paid for it.
          while (s.lots?.length && s.lots[0]!.left < 1) s.lots.shift();
          const paid = s.lots?.[0]?.price ?? parseReceipt(s.retained!.receipt)!.price;
          if (s.lots?.length) s.lots[0]!.left--;
          if (was === 'test') s.testing = Math.max(0, (s.testing ?? 0) - 1);
          if (was !== 'new') continue; // (our own, or in our records already)
          pending.put(`${contentId}:${id}:${t.nonce}`, { nonce: t.nonce, sig: t.sig });
          s.delivered++;
          s.unusedTimes = undefined;
          s.gain = (s.gain ?? 0) + Math.max(0, Math.round((key - paid) * 1000));
          if (s.loyal) s.loyal.earned += Math.max(0, Math.min(paid * policy.bonusPct * 10, (key - paid) * 1000)); // (thousandths)
        }
        if (good.length < got.tickets.length) drop(id, s, 'it showed a ticket that is not one, or not for the first time');
        save();
      });
      if (good.length < got.tickets.length) return 'none';
    }
    return 'more';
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
    const out = new Map<string, Offered & { delivered: number; proven?: true; why: string }>();
    const failing = new Set<string>();
    for (const [other, st] of states()) {
      if (other === contentId) continue;
      for (const [id, s] of Object.entries(st.sellers)) {
        if (s.restUntil > nowSec() || s.away || s.saysUsed || s.order?.taken) failing.add(id);
        if (!s.retained || s.moved || s.offerUntil <= nowSec() || s.delivered < policy.minDelivered || s.recent.length < policy.minTests || passRate(s) < policy.minPass || speed(s) > policy.maxMs || s.price > mostFor(v)) continue;
        const delivered = (out.get(id)?.delivered ?? 0) + s.delivered;
        out.set(id, { id, name: s.name, url: s.url, price: s.price, offerUntil: s.offerUntil, keys: s.keys, delivered, proven: true, why: `${delivered} segments delivered for this creator's other videos` });
      }
    }
    const own = [...out.values()].sort((a, b) => b.delivered - a.delivered);
    const others = trusted
      .filter((x) => !out.has(x.seller) && x.price > 0 && x.price <= mostFor(v) && x.unit === v.manifest.unit)
      .map((x) => ({ id: x.seller, name: x.name, url: x.url, price: x.price, offerUntil: nowSec() + 3600, delivered: 0, proven: undefined, why: `retained by ${endorsed.get(x.seller) ?? 1} trusted creator(s)` }));
    return [...own, ...others].filter((x) => !failing.has(x.id) && deliveredBy(x.id) >= (failedNew.has(x.id) ? failedNew.get(x.id)! + Math.max(1, policy.minDelivered) : 0) && !avoid.has(`${contentId}:${x.id}`) && (endorsed.get(x.id) ?? 0) >= policy.minEndorsements);
  }

  const by = `${me}:${createHash('sha256').update(o.ticketSk).digest('hex').slice(0, 16)}`;
  /** One copy of each video's state: the tests and the rounds go on at the same time, and both write to it. */
  const inMemory = new Map(videosDb.all());
  for (const st of inMemory.values()) for (const s of Object.values(st.sellers)) s.busy = s.paying = undefined; // (no test survives a restart)
  const states = () => [...inMemory];
  function stateOf(contentId: string): VideoState {
    const st: VideoState = inMemory.get(contentId) ?? { by, seq: 0, recordedAt: nowSec(), sellers: {}, listedAt: 0 };
    inMemory.set(contentId, st);
    if (st.by && st.by !== by) {
      // The creator has new keys. The seeders know the old ones: what they were paid ahead under those is left to run
      // out, their tests still count, and they are paid anew. The record starts again, and names the one before.
      if (st.head) st.after = { creator: st.by.split(':')[0]!, head: st.head };
      for (const [id, s] of Object.entries(st.sellers)) {
        for (const what of ['order', 'bonus'] as const) if (s[what]) giveUp(s, id, what);
        Object.assign(s, { retained: undefined, lots: undefined, unused: undefined, testing: undefined, saysUsed: undefined, cursor: 0, tests: 0, passed: 0, times: [], bought: 0, bonusPaid: undefined });
      }
      for (const [k] of pending.all()) if (k.startsWith(`${contentId}:`)) pending.delete(k);
      unsent.delete(`list:${contentId}`);
      Object.assign(st, { seq: 0, head: undefined, sums: undefined, sending: undefined, refusals: undefined, sendAt: undefined, listed: undefined, listedAt: 0, resumed: undefined, recordedAt: nowSec() });
    }
    st.by = by;
    return st;
  }

  /** The names in these addresses, looked up together: which of them may be asked. */
  async function askable(xs: Offered[]): Promise<Offered[]> {
    const ok = await Promise.all(xs.map((x) => mayAsk(x.url, local)));
    return xs.filter((_, i) => ok[i]);
  }
  /**
   * Nobody used what was bought from it last, and it is not yet time to buy
   * again: a week later for one that viewers did use before (half a day for a
   * stream, whose capacity lasts a day), else three months (a day); each time
   * in a row that nobody comes, twice as long.
   */
  function resting(v: RetainedVideo, s: Seller): boolean {
    if (!s.unused) return false;
    const first = s.delivered >= Math.max(1, policy.minDelivered) ? (v.live ? 0.5 : 7) : v.live ? 1 : QUIET_DAYS;
    return nowSec() - s.unused < Math.min(QUIET_DAYS, first * 2 ** ((s.unusedTimes ?? 1) - 1)) * DAY;
  }
  /**
   * A video whose seeders all ran out unused: until when no other is tested
   * or paid for it. Each further one waits twice as long, so that offers
   * under ever new names do not live on a video nobody watches.
   */
  function quietUntil(v: RetainedVideo, st: VideoState): number {
    const all = Object.values(st.sellers);
    const unused = all.filter((s) => resting(v, s) && !usable(s)).map((s) => s.unused!);
    const over = unused.length + all.filter(usable).length - policy.maxSeeders;
    return unused.length && over >= 0 ? Math.max(...unused) + (v.live ? 2 : 14) * DAY * 2 ** Math.min(over, 5) : 0;
  }
  /** Never bought from: its place may go to another. */
  const tried = (s: Seller) => !s.known && !s.order && !s.paying;
  const forget = (contentId: string, st: VideoState, id: string, sec: number) => {
    delete st.sellers[id];
    if (sec) avoid.put(`${contentId}:${id}`, 1, nowSec() + Math.max(1, Math.round(sec)));
  };

  /** Find who offers it. Nothing here is signed: it could be any viewer. */
  async function look(v: RetainedVideo, endorsed: Map<string, number>) {
    const contentId = v.manifest.contentId;
    const st = stateOf(contentId);
    const save = () => videosDb.put(contentId, st);
    // (Those known already are asked for by name too: a relay shows only so many, the newest first, and offers are free to post.)
    const known = Object.keys(st.sellers).slice(0, 200);
    const asked = await o.relays.query([{ kinds: [KIND.seedOffer], '#d': [v.manifestSha256] }, ...(known.length ? [{ kinds: [KIND.seedOffer], authors: known, '#d': [v.manifestSha256] }] : [])]);
    const found = asked.events;
    st.looked = asked.errors.size < o.relays.urls.length;
    const offers: Offered[] = [];
    for (const ev of found) {
      const x = parseSeedOffer(ev);
      if (!x || x.manifestSha256 !== v.manifestSha256 || x.unit !== v.manifest.unit || x.mint !== o.wallet.mintUrl || !(x.price > 0 && x.price <= mostFor(v)) || !plainAddress(x.url)) continue;
      const keys = Object.fromEntries([...pinsFromTags(ev.tags, pinScope(ev))].map(([origin, k]) => [defaultGateway(origin), k]));
      offers.push({ id: x.seller, name: x.name, url: x.url, price: x.price, offerUntil: x.expires, ...(Object.keys(keys).length && { keys }) });
    }
    const elsewhere = offers.filter((x) => st.sellers[x.id] && st.sellers[x.id]!.url !== x.url);
    const moved = new Set(await askable(elsewhere));
    for (const x of offers) {
      const s = st.sellers[x.id];
      if (!s || (x.url !== s.url && !moved.has(x))) continue;
      if (x.url !== s.url) {
        // Another address: what it passed at the old one says nothing of this one. (What it failed stays with it, or whoever fails would only need a new one each time.)
        const paid = !!(s.retained || s.order || s.bonus);
        // (Tested there at once; but whoever moves again within hours waits as long as for any test: they are paid out of the budget.)
        const nextTest = nowSec() - (s.movedAt ?? 0) < DAY / 4 ? Date.now() / 1000 + gap() * often(v) : 0;
        Object.assign(s, { ...(!paid && { recent: [] }), nextTest, moved: paid, movedAt: nowSec(), here: undefined, away: undefined, unread: undefined });
        log(`${s.name ?? x.id.slice(0, 8)} has a new address: tested again`);
      }
      Object.assign(s, { url: x.url, price: x.price, offerUntil: x.offerUntil, name: x.name, keys: x.keys ?? (x.url === s.url ? s.keys : undefined) });
    }
    // Places for new ones: held a day at most, freed by a failure, and given at random (first those trusted creators retain).
    for (const [id, s] of Object.entries(st.sellers)) {
      if (tried(s) && !s.busy && (s.offerUntil <= nowSec() || nowSec() - s.added > DAY)) forget(contentId, st, id, 0);
      // One that was retained long ago, with nothing left to record.
      else if (s.known && !s.retained && !s.order && !s.bonus && !s.tests && !s.bought && !s.bonusPaid && s.offerUntil < nowSec() - 30 * DAY && !resting(v, s)) forget(contentId, st, id, 0);
    }
    let places = 4 * policy.maxSeeders - Object.values(st.sellers).filter(tried).length;
    // (As many names are looked up as there are places, twice at most: offers under dead names are free, and hold up nobody else.)
    const others = shuffled(offers.filter((x) => !st.sellers[x.id] && !avoid.has(`${contentId}:${x.id}`))).sort((a, b) => (endorsed.get(b.id) ?? 0) - (endorsed.get(a.id) ?? 0));
    for (let i = 0; i < 2 && places > 0 && others.length; i++)
      for (const x of await askable(others.splice(0, places))) {
        st.sellers[x.id] ??= newSeller(x);
        places--;
      }
    save();
  }

  const often = (v: RetainedVideo) => (v.live ? Math.min(1, 1800 / Math.max(1, policy.testEverySec)) : 1);

  /**
   * The next test of a seeder that passed the last one. On average there is one for every TEST_USE segments that viewers use, since tests use up what was bought
   * for them; but no more often than usual, and IDLE times less often at most. The time is drawn by lot, and anew with each TEST_USE segments (`settleVideo`), so
   * that a test is as likely at any moment as at any other: a seeder knows when its tickets were read and when it was used last, and could serve only then.
   */
  function planByUse(v: RetainedVideo, s: Seller) {
    const [used, took] = [s.delivered - (s.paceFrom ?? 0), nowSec() - (s.paceAt ?? s.retained!.since)];
    // (As fast as the last ones; or as these now, if they take longer already, reckoned as if one more viewer came now, for half as many. None yet: rarely.)
    const pace = s.pace === undefined ? Infinity : Math.max(s.pace, (TEST_USE * took) / (used + TEST_USE / 2));
    // (A stream may be over in an hour or two. And one that failed one of the last is looked at more closely.)
    const times = Math.min(v.live ? 4 : IDLE, pace / Math.max(1, policy.testEverySec * often(v))) * (s.recent.every((x) => x.ok) ? 1 : 0.25);
    Object.assign(s, { byUse: true, nextTest: Date.now() / 1000 + gap() * often(v) * Math.max(1, times) });
  }
  /** A test that fell due while there could be none does not come at once: it would be known for one. */
  function putOff(v: RetainedVideo, s: Seller) {
    if (s.nextTest >= Date.now() / 1000) return;
    if (s.byUse && s.retained) planByUse(v, s);
    else s.nextTest = Date.now() / 1000 + gap() * often(v);
  }

  /** Test whoever is due, all at once. This has its own times: what the creator signs, and when, says nothing about the next test. */
  async function testDue(v: RetainedVideo) {
    const contentId = v.manifest.contentId;
    const sk = ticketSecret(o.ticketSk, contentId);
    const st = stateOf(contentId);
    if (v.live?.ended || stopped) return;
    await Promise.all(
      Object.entries(st.sellers).map(async ([id, s]) => {
        if (s.away && s.retained) {
          // Off the list. While its list of tickets cannot be read, a test would cost and say nothing (that is tried in every round). Then it is asked
          // whether it sells the video, which costs nothing: it may be going through its files still. (No test: it knows that it is looked at now.)
          if (s.busy || s.unread) return;
          s.busy = true;
          const back = await sells(v, id, s).finally(() => (s.busy = undefined));
          // (No answer because the way there is down: its day has not begun.)
          if (!back && !(await relayUp(v.manifest.keyServer)) && s.away) s.away = nowSec();
          if (stopped || !back || s.unread) return;
          s.away = undefined;
          putOff(v, s);
          return;
        }
        if (s.busy || Date.now() / 1000 < s.nextTest || nowSec() < s.restUntil || (!s.retained && s.offerUntil <= nowSec())) return;
        // (Tests are for buying: none are paid for where nothing will be bought for now.)
        if (!usable(s) && (resting(v, s) || (!s.delivered && nowSec() < quietUntil(v, st)))) return;
        // All is used that it was paid for: a test would be bought with a token, as hardly any viewer buys, and says nothing of
        // how it serves tickets. It waits for the next purchase, and comes at a random moment of its use (`place`).
        if (s.retained && !s.moved && s.retained.left < 1 && s.recent.length >= Math.max(1, policy.minTests) && passRate(s) >= policy.minPass) return;
        s.busy = true;
        const t = await test(v, id, s, sk, mostFor(v)).finally(() => (s.busy = undefined));
        if (stopped || st.sellers[id] !== s) return;
        // The first tests come sooner, so that a new seeder, or one at a new address, is not kept waiting for days.
        // (A stream may be over in an hour or two: its seeders are tested every half hour at least, on average.)
        const early = s.recent.length < policy.minTests || !!s.moved;
        s.nextTest = Date.now() / 1000 + gap() * (early ? 0.1 : 1) * often(v);
        s.byUse = undefined;
        if (t === 'used') return void (s.saysUsed ??= nowSec());
        // (What it did counts also if it went away meanwhile: or whoever holds a request until its list is asked for, and refuses both, has never failed.)
        if (t === 'skip' || (t === 'absent' && s.invited && !s.retained)) {
          s.skips = (s.skips ?? 0) + 1;
          if (tried(s) && s.skips >= 5) forget(contentId, st, id, Math.min(3600, policy.restSec));
          return;
        }
        s.skips = undefined;
        if (typeof t === 'object' && t.ok && t.tickets && !s.moved) s.checked = s.servesTickets = true;
        count(id, s, t === 'absent' || t === 'away' ? { ok: false, ms: 0 } : t);
        if (typeof t === 'object' && t.ok && t.tickets && s.retained && !early) planByUse(v, s);
        if (s.moved && s.here! >= Math.max(1, policy.minTests)) s.moved = s.here = undefined;
        // Never bought from: its place goes to another.
        if (tried(s) && (s.restUntil > nowSec() || !s.recent.some((x) => x.ok))) forget(contentId, st, id, policy.restSec);
      }),
    );
    if (!stopped) videosDb.put(contentId, st);
  }

  /** Count, choose, pay, and publish: signed, and so after all tests of the round. */
  async function settleVideo(v: RetainedVideo, endorsed: Map<string, number>, slow: Set<string>) {
    const contentId = v.manifest.contentId;
    const sk = ticketSecret(o.ticketSk, contentId);
    const st = stateOf(contentId);
    const save = () => videosDb.put(contentId, st);
    const each = (f: (id: string, s: Seller) => Promise<void>) =>
      Promise.all(Object.entries(st.sellers).map(([id, s]) => f(id, s).catch((e: Error) => log(`${s.name ?? id.slice(0, 8)}, for "${v.manifest.title}": ${e.message}`))));
    const over = !!v.live?.ended;
    await loadPast(v, st);
    await each(async (id, s) => {
      if (s.moved) {
        // Nothing signed goes to the new address yet; but its money does not wait for ever.
        if (s.order) await place(v, s, id, save);
        if (s.bonus && s.offerUntil < nowSec() - DAY) await takeBack(giveUp(s, id, 'bonus'));
        return;
      }
      if (s.order && over) return void (await takeBack(giveUp(s, id, 'order'))); // (nothing more is to be had for it)
      if (slow.has(id)) return; // it let another video of this round wait already
      const t0 = Date.now();
      if (s.order) await place(v, s, id, save);
      const read = s.retained && readPast.has(v.manifestSha256) ? await collect(contentId, id, s, sk, keyPrice(v), save).catch(() => 'silent' as const) : undefined;
      if (Date.now() - t0 > 10_000) slow.add(id);
      if (s.retained && s.retained.left < 1) s.lasted ??= nowSec() - s.retained.at;
      // Viewers have used so many more (or the first ones): a test that goes by that is planned anew. (It does not come now: the seeder knows that its tickets were read.)
      const used = s.delivered - (s.paceFrom ?? 0);
      if (s.retained && used >= (s.pace === undefined ? 1 : TEST_USE)) {
        Object.assign(s, { pace: (TEST_USE * (nowSec() - (s.paceAt ?? s.retained.since))) / Math.max(used, TEST_USE / 2), paceAt: nowSec(), paceFrom: s.delivered });
        if (s.byUse) planByUse(v, s);
      }
      // Its tickets must show that all is used. (Until they were read it is not on the list, and nothing is held against it.)
      if (s.saysUsed && read === 'all' && s.retained && s.retained.left > 0) count(id, s, { ok: false, ms: 0 });
      if (read === 'all' || !s.retained) s.saysUsed = undefined;
      // It does not show them: that is a failed test too, every few hours.
      if (s.saysUsed && nowSec() - s.saysUsed > SHOW_SEC) (s.saysUsed = nowSec()), count(id, s, { ok: false, ms: 0 });
      // No answer: switched off, perhaps for a moment. Off the list at once; back with all it was paid for when it answers
      // and sells the video (`testDue`), and dropped after a day.
      // (Its list of tickets is read in every round, tests are rare: that is where an outage shows first. While the list can be read, a failed test counts.)
      if (read === 'silent' && s.retained && (await lineUp(v.manifest.keyServer))) (s.away ??= nowSec()), (s.unread = true);
      else if (read && read !== 'silent') {
        // (Its list can be read again: it has a day from now to sell the video again, too. With nothing left it is not asked: its next purchase is tested.)
        if (s.away && s.unread) s.away = s.retained && s.retained.left < 1 ? undefined : nowSec();
        s.unread = undefined;
      }
      if (s.away && nowSec() - Math.max(s.away, began) > DAY) drop(id, s, 'away for a day', true);
      if (s.retained && !usable(s) && idle(s) && !s.unused) {
        // (Nobody could use what was not on the list.)
        if (s.saysUsed || s.away) drop(id, s, 'its time ran out while it could not be used', !s.saysUsed);
        else (s.unused = nowSec()), (s.unusedTimes = (s.unusedTimes ?? 0) + 1);
      }
      if (s.retained && !usable(s) && s.offerUntil <= nowSec() - DAY && st.looked && !over) s.retained = s.loyal = s.lots = undefined;
    });
    save();
    if (over) {
      // Over: nothing more is bought or tested. The bonus is paid, and what was delivered goes on the record now.
      await each(async (id, s) => {
        if (!s.moved && (s.bonus || s.loyal)) await payBonus(contentId, s, id, save, true);
      });
      await record(v, st, sk, true).catch((e: Error) => tell(`record:${contentId}`, `the record of "${v.manifest.title}": ${e.message}`));
      await publishList(v, st, sk);
      // (For an hour: seeders may still show tickets of the last viewers.)
      st.overAt ??= nowSec();
      if (nowSec() - st.overAt > 3600 && !st.sending && !Object.values(st.sellers).some((s) => s.order || s.bonus || (s.loyal?.earned ?? 0) >= 1000) && ![...pending.all()].some(([k]) => k.startsWith(`${contentId}:`))) st.settled = true;
      return save();
    }

    st.overAt = st.settled = undefined; // (on air again, if it was over)
    // Bonuses that are due come before new purchases, which would take the budget of every day.
    await each(async (id, s) => {
      if (!s.moved && !s.away && (s.bonus || s.loyal)) await payBonus(contentId, s, id, save);
    });

    // Who qualifies, the best first: price against how likely it is to fail, which passed tests and endorsements lower.
    const good = Object.entries(st.sellers)
      .filter(([id, s]) => {
        const e = endorsed.get(id) ?? 0;
        return !s.moved && !s.away && s.offerUntil > nowSec() && s.restUntil <= nowSec() && s.price <= mostFor(v) && s.recent.length >= Math.max(1, policy.minTests - e) && passRate(s) >= policy.minPass && speed(s) <= policy.maxMs && e >= policy.minEndorsements && !(s.fullUntil! > nowSec() && !usable(s));
      })
      .map(([id, s]) => {
        const passed = s.recent.filter((t) => t.ok).length;
        const e = 5 * (endorsed.get(id) ?? 0);
        const fail = failureChance([{ checks: s.recent.length + e, failures: s.recent.length - passed, firstSeen: 0, lastSeen: 0 }], { failure: 0.2, weight: 5 });
        return { id, s, score: effectivePrice(s.price, fail) * (s.retained ? 0.8 : 1) }; // (kept for being a little worse: no flapping)
      })
      .sort((a, b) => a.score - b.score);
    if (good.length < policy.maxSeeders && nowSec() - Date.parse(v.manifest.createdAt) / 1000 < policy.newVideoDays * DAY)
      for (const x of proven(contentId, v, endorsed)) {
        if (good.length >= policy.maxSeeders) break;
        if (good.some((g) => g.id === x.id) || !(await mayAsk(x.url, local))) continue;
        const had = st.sellers[x.id];
        if (had && (had.recent.length || had.retained || had.order || had.invited || had.restUntil > nowSec())) continue; // judged by what it does here
        const s = (st.sellers[x.id] = { ...newSeller(x), ...(had && { nextTest: had.nextTest }), invited: true, ...(x.proven && { proven: true }) });
        log(`${s.name ?? x.id.slice(0, 8)} asked to hold "${v.manifest.title}", new: ${x.why}`);
        good.push({ id: x.id, s, score: 0 });
      }
    // The best first; one that cannot sell now leaves its place to the next.
    let places = policy.maxSeeders;
    for (const { id, s } of good) {
      if (places <= 0 || stopped) break;
      const r = s.retained;
      const enough = !!r && r.left > r.bought / 4 && r.until - nowSec() > 0.1 * (r.until - r.at);
      // It ran out and no viewer used it: not bought again for long. Its place is free, but on a video nobody watches not at once (`quietUntil`).
      if (!s.order && !usable(s) && resting(v, s)) continue;
      if (!r && !s.order && !s.delivered && nowSec() < quietUntil(v, st)) continue;
      // (Nor does one hold a place that is not on the list: it has the money and is silent about the receipt, puts an order off time and again, or says that all is used.)
      if (!s.order?.taken && !(s.order && s.order.tries >= 5) && !s.saysUsed) places--;
      if (s.order || enough || (r && idle(s) && (usable(s) || !s.unused)) || s.fullUntil! > nowSec()) continue;
      try {
        s.paying = true;
        const did = slow.has(id) ? 'later' : await buyAhead(v, id, s, sk).finally(() => (s.paying = undefined));
        if (did === 'later' && !usable(s)) places++;
        save(); // the money is written down before it goes
        if (s.order) await place(v, s, id, save);
      } catch (e) {
        log(`${s.name ?? id.slice(0, 8)}, for "${v.manifest.title}": ${(e as Error).message}`);
      }
      save();
    }
    await record(v, st, sk).catch((e: Error) => tell(`record:${contentId}`, `the record of "${v.manifest.title}": ${e.message}`));
    await publishList(v, st, sk);
    save();
  }

  // ---- what is published

  /** Signed, with the work these relays ask for (NIP-13), if any does. */
  async function signed(t: { kind: number; content: string; tags: string[][] }, at = now()): Promise<NostrEvent> {
    const bits = await workFor(t.kind);
    if (!bits) return sign({ ...t, created_at: at }, o.nostrSk);
    const m = await mineSliced({ ...t, pubkey: me, created_at: at }, bits, { signal: stopping.signal });
    return sign({ kind: m.kind, created_at: m.created_at, tags: m.tags, content: m.content }, o.nostrSk);
  }
  /** What the relays ask (their NIP-11 documents), and what one asked for when it refused; asked again every five minutes: a relay may ask only while it is nearly full. */
  const work = new Map<number, { bits: Promise<number>; until: number }>();
  const asked = new Map<number, number>();
  /** Those that every relay refused for want of work, and nobody has therefore. */
  const cheap = new Set<string>();
  async function workFor(kind: number) {
    let w = work.get(kind);
    if (!w || w.until < Date.now()) work.set(kind, (w = { bits: powFor(kind, o.relays.urls).catch(() => 0), until: Date.now() + 300_000 }));
    return Math.min(24, Math.max(await w.bits, asked.get(kind) ?? 0));
  }

  /**
   * To every relay; those that did not take it get it again later. True if
   * any has it. `keep`: it must not be lost (a record): a relay that refused
   * it is asked again too, after ever longer.
   */
  async function send(key: string, ev: NostrEvent, keepSec: number, keep = false): Promise<boolean> {
    cheap.delete(ev.id);
    const got = [...(await o.relays.publish(ev))];
    for (const [, r] of got) {
      const bits = r.ok ? 0 : powAsked(r.message);
      if (bits) asked.set(ev.kind, Math.max(asked.get(ev.kind) ?? 0, Number(bits)));
    }
    if (got.length && got.every(([, r]) => !r.ok && powAsked(r.message) > 0)) cheap.add(ev.id);
    const missing = got.filter(([, r]) => !r.ok && (keep || !/^(blocked|invalid|restricted|pow|auth-required):/.test(r.message))).map(([url]) => url);
    if (missing.length) unsent.put(key, { ev, missing, tries: 0, at: nowSec() + 1 }, nowSec() + keepSec);
    else unsent.delete(key);
    return got.some(([, r]) => r.ok);
  }
  async function sendAgain() {
    const due = unsent.all().filter(([, x]) => (x.at ?? 0) <= nowSec()).sort((a, b) => (a[1].at ?? 0) - (b[1].at ?? 0)).slice(0, 20);
    for (const [key, x] of due) {
      if (stopped) return;
      const got = await o.relays.publish(x.ev);
      const missing = x.missing.filter((url) => got.get(url)?.ok === false);
      const tries = (x.tries ?? 1) + 1;
      if (missing.length) unsent.put(key, { ev: x.ev, missing, tries, at: nowSec() + Math.min(6 * 3600, 2 ** Math.min(tries, 15)) }, x.ev.created_at + 30 * DAY);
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
  /** Files that no mirror took, and how often. */
  const lostFiles = new Map<string, number>();
  /** Each published file is kept for 90 days and looked for once a day: sent again where a mirror has lost it. */
  async function keepFiles() {
    const sha = filesDue.all().filter(([, at]) => at <= nowSec()).sort((a, b) => a[1] - b[1])[0]?.[0]; // (whichever waited longest)
    if (!sha) return;
    const f = files.get(sha); // (one at a time: together they may be hundreds of megabytes)
    if (!f) return filesDue.delete(sha);
    const ok = await upload(f.sources, new Uint8Array(Buffer.from(f.data, 'base64')), sha);
    const times = ok ? 0 : (lostFiles.get(sha) ?? 0) + 1;
    if (times) lostFiles.set(sha, times);
    else lostFiles.delete(sha);
    filesDue.put(sha, nowSec() + (ok ? DAY : Math.min(DAY, 600 * 2 ** (times - 1))), nowSec() + 90 * DAY);
  }

  /** Videos whose records on the relays were read since this program started. */
  const readPast = new Set<string>();
  /**
   * What the relays have of this creator's own records of a video. Read once
   * after every start: the folder may have been lost, or an older copy of it
   * put back. If they know of more than we do, the chain goes on from there,
   * and the tickets counted in those records are not counted again. With no
   * memory of the video at all, all relays must answer before the next record
   * is made (`resumed`); after a day without that, one is enough.
   */
  async function loadPast(v: RetainedVideo, st: VideoState) {
    if (readPast.has(v.manifestSha256) && st.resumed) return;
    const { events, errors } = await o.relays.query([{ kinds: [KIND.deliveryRecord], authors: [me], '#x': [v.manifestSha256] }]);
    st.waitingSince ??= nowSec();
    if (errors.size >= o.relays.urls.length) return;
    const mine = events.flatMap((ev) => {
      const r = ev.pubkey === me ? parseRecord(ev) : undefined;
      return r && r.manifestSha256 === v.manifestSha256 ? [{ id: ev.id, r }] : [];
    });
    const last = mine.reduce<(typeof mine)[number] | undefined>((a, x) => (!a || x.r.seq > a.r.seq ? x : a), undefined);
    if (last && last.r.seq >= st.seq) {
      log(`the record of "${v.manifest.title}" goes on from number ${last.r.seq}, found on the relays`);
      for (const { r } of mine.filter((x) => x.r.seq >= st.seq)) await readTickets(v, r);
      // (What was counted since then and not published stays: it goes into the next record.)
      Object.assign(st, { seq: last.r.seq + 1, head: last.id, sending: undefined, recordedAt: Math.max(last.r.to, st.recordedAt), sums: last.r.before && addUp(last.r.before, last.r.sellers) });
    }
    readPast.add(v.manifestSha256);
    if (!errors.size || st.seq > 0 || nowSec() - st.waitingSince >= DAY) st.resumed = true;
    videosDb.put(v.manifest.contentId, st);
  }
  /** The tickets behind one of our own records, from the mirrors: counted already. */
  async function readTickets(v: RetainedVideo, r: StatRecord) {
    const contentId = v.manifest.contentId;
    for (const s of r.sellers) {
      if (!s.tickets) continue;
      const most = s.delivered * 80;
      for (const m of v.sources) {
        const b = await fetch(`${m.replace(/\/$/, '')}/${s.tickets}`, { signal: AbortSignal.timeout(15_000) }).then((x) => (x.ok ? readAtMost(x, most) : undefined)).catch(() => undefined);
        const ts = b && createHash('sha256').update(b).digest('hex') === s.tickets ? unpackTickets(b) : undefined;
        if (!ts) continue;
        db.atomic(() => {
          for (const t of ts) {
            const k = `${contentId}:${s.seller}:${t.nonce}`;
            if (!seen.has(k)) seen.put(k, 3, nowSec() + 2 * 365 * DAY);
            pending.delete(k);
          }
        });
        break;
      }
    }
  }

  /** The next record of the chain, if anything happened and it is time; the tickets behind it go to the mirrors first. */
  async function record(v: RetainedVideo, st: VideoState, sk: Uint8Array, last = false) {
    const contentId = v.manifest.contentId;
    // The next one is made only when some relay has this one: with a lost record in between, the history would not add up.
    const flush = async () => {
      const ev = st.sending!;
      const ok = await send(`record:${ev.id}`, ev, 30 * DAY, true);
      if (ok) Object.assign(st, { sending: undefined, refusals: undefined, sendAt: undefined });
      else {
        unsent.delete(`record:${ev.id}`); // (sent again from here)
        // Signed again with the work, or it would be refused for ever, and all records after it wait. (Not if some relay
        // may have it, its answer lost: there would be two of one number.)
        if (cheap.delete(ev.id) && st.head === ev.id) {
          const worked = await signed({ kind: ev.kind, content: ev.content, tags: ev.tags.filter((t) => t[0] !== 'nonce') }, ev.created_at);
          Object.assign(st, { sending: worked, head: worked.id });
        }
        st.refusals = (st.refusals ?? 0) + 1;
        st.sendAt = nowSec() + Math.min(6 * 3600, 2 ** Math.min(st.refusals - 1, 15));
        if (st.refusals === 8) log(`no relay takes the record of "${v.manifest.title}": tried again now and then`);
      }
      return ok;
    };
    if (st.sending && ((st.sendAt ?? 0) > nowSec() || !(await flush()))) return;
    if (!last && nowSec() - st.recordedAt < policy.recordEverySec) return;
    // Only those the creator paid at some time: anyone can post an offer and be tested.
    const mine = new Map<string, [string, Ticket][]>();
    for (const [k, t] of pending.all()) {
      const [c, id] = k.split(':') as [string, string];
      if (c !== contentId || typeof t.nonce !== 'string' || typeof t.sig !== 'string') continue;
      if (!mine.has(id)) mine.set(id, []);
      mine.get(id)!.push([k, t]);
    }
    const some = Object.entries(st.sellers)
      .filter(([id, s]) => (s.known || mine.has(id)) && (mine.has(id) || s.tests || s.bought || s.bonusPaid))
      .sort(([a], [b]) => (mine.get(b)?.length ?? 0) - (mine.get(a)?.length ?? 0))
      .slice(0, IN_RECORD);
    if (!some.length || !st.resumed) return;
    const sellers: SellerPeriod[] = [];
    const counts: { s: Seller; tests: number; passed: number; times: number; bought: number; bonus: number }[] = [];
    for (const [id, s] of some) {
      const ts = mine.get(id) ?? [];
      let tickets: string | undefined;
      if (ts.length) {
        const file = packTickets(ts.map(([, t]) => t));
        tickets = createHash('sha256').update(file).digest('hex');
        if (!(await upload(v.sources, file, tickets))) return tell(`files:${contentId}`, `no mirror takes the file of tickets for "${v.manifest.title}": no new record of it until one does`); // (no numbers without what backs them)
        files.put(tickets, { data: Buffer.from(file).toString('base64'), sources: v.sources }, nowSec() + 90 * DAY);
        filesDue.put(tickets, nowSec() + DAY, nowSec() + 90 * DAY);
      }
      // (Tests go on meanwhile: what comes in from here on goes into the next record.)
      counts.push({ s, tests: s.tests, passed: s.passed, times: s.times.length, bought: s.bought, bonus: s.bonusPaid ?? 0 });
      sellers.push({ seller: id, delivered: ts.length, ...(tickets && { tickets }), tests: s.tests, passed: s.passed, ...(s.times.length && { medianMs: median(s.times)! }), bought: s.bought, ...(s.bonusPaid && { bonus: s.bonusPaid }) });
    }
    const to = Math.max(nowSec(), st.recordedAt);
    const before = st.seq === 0 ? [] : st.sums;
    const ev = await signed(recordTemplate(
      { v: 1, contentId, manifestSha256: v.manifestSha256, ticketKey: ticketPublic(sk), seq: st.seq, ...(st.head && { prev: st.head }), from: st.recordedAt, to, sellers, ...(before && { before }), ...(st.seq === 0 && st.after && { after: st.after }) },
      !!v.live,
    ));
    Object.assign(st, { sending: ev, seq: st.seq + 1, head: ev.id, recordedAt: to, ...(before && { sums: addUp(before, sellers) }) });
    for (const c of counts) Object.assign(c.s, { tests: c.s.tests - c.tests, passed: c.s.passed - c.passed, times: c.s.times.slice(c.times), bought: c.s.bought - c.bought, bonusPaid: (c.s.bonusPaid ?? 0) - c.bonus || undefined });
    db.atomic(() => {
      videosDb.put(contentId, st);
      for (const [id] of some) for (const [k] of mine.get(id) ?? []) pending.delete(k);
    });
    await flush();
  }

  async function publishList(v: RetainedVideo, st: VideoState, sk: Uint8Array) {
    // One asked for its work elsewhere has made no offer for this video yet: its keys as its server gives them (as for the creator's mirrors).
    await Promise.all(Object.values(st.sellers).map(async (s) => {
      if (v.live?.ended || s.moved || !usable(s) || Object.keys(s.keys ?? {}).length) return;
      const gateway = defaultGateway(new URL(s.url).origin);
      const keys = await fetchGatewayPins(gateway).catch(() => undefined);
      if (keys?.length) s.keys = { [gateway]: keys };
    }));
    const retained = (v.live?.ended ? [] : Object.entries(st.sellers))
      .filter(([, s]) => !s.moved && !s.away && !s.saysUsed && !s.order?.taken && s.retained && s.retained.left > 0 && s.retained.until > nowSec())
      .map(([seller, s]) => ({ seller, ...(s.name && { name: s.name.slice(0, 60) }), url: s.url, since: s.retained!.since, receipt: s.retained!.receipt }));
    // (Of a stream it is paid when the stream is over.)
    const bonus = policy.bonusPct > 0 ? { pct: policy.bonusPct, days: v.live ? 0 : policy.bonusDays } : undefined;
    // Their OHTTP keys, from their own offers: for a stream, a viewer's page reads no offers, and could not reach them otherwise.
    const pins = retained.flatMap((r) => pinTags(r.url, st.sellers[r.seller]!.keys?.[defaultGateway(new URL(r.url).origin)] ?? []));
    const now = JSON.stringify([retained, ...(bonus && retained.length ? [bonus] : []), pins.map((t) => t[2])]);
    if (now === (st.listed ?? '[[],[]]') && (nowSec() - st.listedAt < 6 * 3600 || !retained.length)) return;
    // (Later than the last one, also within one second: a relay keeps the newer.)
    const at = Math.max(nowSec(), st.listedAt + 1);
    const ev = await signed(retainerListTemplate({ contentId: v.manifest.contentId, manifestSha256: v.manifestSha256, ticketKey: ticketPublic(sk), retained, ...(bonus && { bonus }) }, !!v.live && !v.live.ended, pins), at);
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
  /** The videos of the last round: whose seeders are tested. */
  let current: RetainedVideo[] = [];
  /** A few at once: one slow seeder, or one video with many, does not hold up the others. */
  const forAll = async (what: (v: RetainedVideo) => Promise<void>) => {
    const queue = [...current];
    await Promise.all(Array.from({ length: VIDEOS_AT_ONCE }, async () => {
      for (let v = queue.shift(); v && !stopped; v = queue.shift()) await what(v).catch((e: Error) => log(`retainers for "${v!.manifest.title}": ${e.message}`));
    }));
  };
  async function round(withTests: boolean) {
    if (stopped) return;
    db.prune();
    await readPolicy().catch((e: Error) => log(`the policy cannot be read (${e.message}): the last good one stays`));
    const endorsed = await endorsements();
    // (Streams first: their viewers are there now. Otherwise at random: when the budget is short, not always the same one goes without.)
    current = shuffled(await o.videos()).sort((a, b) => Number(!!b.live && !b.live.ended) - Number(!!a.live && !a.live.ended));
    // Of the streams that are over, those with something to settle.
    current = current.filter((v) => !v.live?.ended || (inMemory.has(v.manifest.contentId) && !inMemory.get(v.manifest.contentId)!.settled));
    await forAll(async (v) => (v.live?.ended ? undefined : look(v, endorsed)));
    if (withTests) await tested();
    // Orders of videos that have left the folder: a day is time enough to be taken.
    for (const [contentId, st] of states()) {
      if (current.some((v) => v.manifest.contentId === contentId)) continue;
      for (const [id, s] of Object.entries(st.sellers)) if (s.order && nowSec() - s.order.at > DAY) giveUp(s, id, 'order');
      videosDb.put(contentId, st);
    }
    for (const [id] of owed.all()) if (!stopped) await takeBack(id);
    const slow = new Set<string>();
    await forAll((v) => settleVideo(v, endorsed, slow));
    if (!stopped) await sendAgain();
    if (!stopped) await keepFiles();
  }
  const testing = new Set<Promise<unknown>>();
  const tested = () => {
    const all = Promise.all(current.map((v) => testDue(v).catch((e: Error) => log(`tests for "${v.manifest.title}": ${e.message}`))));
    testing.add(all);
    return all.finally(() => testing.delete(all));
  };
  /** Never while one runs: a round, with the tests that are due. */
  const tick = () => (running = running.catch(() => undefined).then(() => round(true)));
  // Two clocks, each at random moments: rounds, in which the creator signs its requests, and tests. If a test never came
  // right after a round, a seeder would know when it is safe to cheat.
  const timers = new Set<NodeJS.Timeout>();
  const every = (ms: number, what: () => Promise<unknown> | void) => {
    if (stopped) return;
    const t = setTimeout(() => {
      timers.delete(t);
      void Promise.resolve().then(what).catch((e: Error) => log(`retainers: ${e.message}`)).finally(() => every(ms, what));
    }, ms * Math.min(3, Math.max(0.02, -Math.log(1 - Math.random()))));
    t.unref();
    timers.add(t);
  };
  const checkMs = o.checkMs ?? 60_000;
  if (checkMs) {
    every(checkMs, () => (running = running.catch(() => undefined).then(() => round(false))));
    every(checkMs / 4, () => void tested()); // (not waited for: one takes as long as a viewer watches)
  }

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
      stopping.abort();
      for (const t of timers) clearTimeout(t);
      await running.catch(() => undefined);
      await Promise.all([...testing]).catch(() => undefined);
      lease.release();
      db.close();
    },
  };
}
