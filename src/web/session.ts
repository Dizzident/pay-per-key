import { decodePaymentRequest } from '@cashu/cashu-ts';
import { requestTicket, ticketHeader, type Ticket } from '../lib/tickets.ts';
import type { SeederBook } from './seeder-book.ts';
import { bytesToHex, hexToBytes } from '../lib/iso.ts';

/** SHA-256 with the browser's native WebCrypto (5x faster than JS on megabyte segments, off the main thread). */
const sha256Hex = async (data: ArrayBuffer | Uint8Array): Promise<string> => bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource)));
import { binary, missingFor, prepayLocked, spendAmounts, spendFromPurse, type PrepaidPurse } from '../lib/locked.ts';
import { levelCount, segmentAt, type Manifest, type SegmentEntry } from '../lib/manifest.ts';
import type { TakeBack, ViewerWallet } from '../lib/viewer-wallet.ts';
import { ChannelRefused, ShortOfFunds, StartLost, startGone, ViewingEnded, unanswered, type ChannelPayer, type ChannelWant } from '../lib/channel-payer.ts';
import { bundleAt, channelStart, startCapacity, type Bundle, type ChannelStart } from '../lib/min-buy.ts';
import { holdViewing } from '../lib/viewing-lock.ts';
import { agentClock, buyKeyFromAgents, prepayAgent, releaseKeyPrice, termsAt, type AgentPurse, type ReleaseBuyer, type ReleaseTerms } from '../lib/release.ts';

/** Verified encrypted bytes of one segment at one quality level. */
type Cipher = { index: number; level: number; bytes: ArrayBuffer };

/**
 * A channel's capacity: always CHANNEL_SEGMENTS items at the price, however
 * much of the video is left. Its funding (seen by the mint) and its capacity
 * (signed in the give-away) then say nothing about the video's length or
 * how far into it the viewer is, and nothing about the viewer's budget or
 * balance (the budget is enforced key by key; what is not used comes back
 * at the close). It was "the rest of the video, at most 16" until
 * 2026-12-22: that narrowed a viewing cut short to fewer videos than online
 * mode does (test/linkability.test.ts, "amounts (a)"). A wallet that cannot
 * fund a whole channel pays that viewing per key (ChannelPayer), as an
 * online viewer does; it opens no smaller channel.
 *
 * 16: a viewing cut short gives what is left in its channel to the creator
 * (give-away.ts), so this is the most a closed tab costs, in keys. Smaller
 * channels mean a channel opening (one mint swap) every 16 keys of a long
 * video; measured against a slow mint through OHTTP, that adds no
 * rebuffering compared with 64 (scripts/bench-channel-size.ts, CHANNELS.md).
 */
export const CHANNEL_SEGMENTS = 16;
export const channelCapacity = (price: number, max = CHANNEL_SEGMENTS) => max * price;

/**
 * A viewing that paid by channel and cannot fund its next one stops, as an online viewer who runs out does: it does
 * not go on in per-key tokens, which would show the key server a balance threshold (review R9). Rare: its first
 * channel opened only once the wallet could fund all it might need; this is money spent elsewhere since.
 */
const SHORT_MIDWAY = 'not enough in the wallet for this viewing\'s next payment channel';

/** Every source was busy (none refused or tampered): worth waiting and trying again. */
class BusyError extends Error {}
/** Seeders paid by token that may cost one viewing money for nothing before it pays none by token (see `badSeeders`). */
const MAX_BAD_SEEDERS = 2;
/**
 * Time limits for a seeder paid by token: its answer (the free check, the
 * paid request's headers), and the segment's bytes once it answered 200.
 * Without them a seeder that never answers held the segment up to undici's
 * 300 s, past the 45 s of patience.
 */
const SEEDER_ANSWER_MS = 15_000;
/**
 * The time limit of a paid seeder request, its answer and its bytes
 * together. The seeder redeems the token before it sends anything, and
 * through OHTTP the answer comes only once the whole segment has been
 * relayed, so giving up early loses the price (review-dec3 6). 15 s, plus
 * the segment's size at the slowest rate waited for: 1 Mbit/s, or 500 kbit/s
 * through a relay (`relayed`), the size from the segment's duration and its
 * rendition's average bitrate (5 Mbit/s if the manifest does not say).
 * At least 30 s, at most 280 s (undici gives up at 300).
 */
const SEEDER_PAID_MIN_MS = 30_000;
const SEEDER_PAID_MAX_MS = 280_000;
const SEEDER_RATE_BPS = 1_000_000;
const SEEDER_RATE_RELAYED_BPS = 500_000;
const ASSUMED_BITRATE = 5_000_000;
/** For asking again with a token already redeemed: long enough for the bytes, short enough not to hold the viewing's one token slot. */
const SEEDER_REPEAT_MS = 30_000;
/** How long a seeder still knows a token it redeemed (five minutes, seeder.ts), less some for the way. */
const SEEDER_REMEMBERS_MS = 270_000;
/** A take-back at the mint, and a question about a token's state (NUT-07). */
const TAKE_BACK_MS = 30_000;
/** What `timed` throws when the time is up (the work may still finish). */
class TimeLimit extends Error {}
/**
 * Once a paid seeder's bytes have begun, they must keep coming: at least
 * 64 KiB in each 10 s (about 52 kbit/s, far below the rate waited for), or
 * the seeder is treated as one whose time ran out. Through OHTTP the body
 * comes at once with the answer, so this only bites a direct seeder that
 * drips its bytes to hold the viewing's one token slot (review-dec4).
 */
const DRIP_WINDOW_MS = 10_000;
const DRIP_MIN_BYTES = 64 * 1024;
class TooSlow extends Error {}
class TooMuch extends Error {}
/** Most taken for a segment of so many seconds: 100 Mbit/s, between 8 and 64 MB. Whoever sends more is not sending that segment. */
const mostBytes = (seconds: number) => Math.min(64, Math.max(8, seconds * 12.5)) * 2 ** 20;
async function readSteadily(res: Response, most: number): Promise<ArrayBuffer> {
  if (!res.body) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let inWindow = 0;
  let stalled = false;
  const watch = setInterval(() => {
    if (inWindow < DRIP_MIN_BYTES) (stalled = true), void reader.cancel().catch(() => undefined);
    inWindow = 0;
  }, DRIP_WINDOW_MS);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (stalled) throw new TooSlow(`the bytes came too slowly (${size} bytes, less than ${DRIP_MIN_BYTES / 1024} KiB in ${DRIP_WINDOW_MS / 1000} s)`);
      if (done) break;
      chunks.push(value);
      size += value.length;
      if (size > most) {
        void reader.cancel().catch(() => undefined);
        throw new TooMuch(`more bytes than the segment can have (${Math.round(size / 2 ** 20)} MB)`);
      }
      inWindow += value.length;
    }
  } finally {
    clearInterval(watch);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) out.set(c, at), (at += c.length);
  return out.buffer;
}
/** A take-back within TAKE_BACK_MS: what the wallet says, or (time up) "unsure" and the take-back still `underWay`. */
async function takeBackWithin(takeBack: () => Promise<TakeBack>): Promise<{ r: TakeBack; underWay?: Promise<TakeBack> }> {
  const attempt = takeBack().catch((e: Error): TakeBack => ({ unsure: e.message }));
  try {
    return { r: await timed(() => attempt, TAKE_BACK_MS, 'the mint did not answer') };
  } catch (e) {
    return { r: { unsure: (e as Error).message }, underWay: attempt };
  }
}
/** `run(signal)`, abandoned (and aborted) after `ms`. */
async function timed<T>(run: (signal: AbortSignal) => Promise<T>, ms: number, what: string): Promise<T> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(ac.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => (ac.abort(), reject(new TimeLimit(`${what}${what ? ' ' : ''}in ${Math.round(ms / 1000)} s`))), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export type SegmentState = 'pending' | 'fetching' | 'paying' | 'verified' | 'failed';

export type SessionEvent =
  | { type: 'segment'; index: number; state: SegmentState; detail?: string; ms?: number }
  | { type: 'prepaid'; count: number; amount: number }
  /** A payment channel to the creator was opened (one mint swap); keys are now paid by signature. */
  | { type: 'channel'; capacity: number }
  /** One attempt to fetch an encrypted segment from a mirror (ok: it matched the manifest hash); `paid`, to a seeder, `how`. */
  | {
      type: 'mirror';
      index: number;
      url: string;
      ok: boolean;
      detail?: string;
      paid?: number;
      busy?: boolean;
      how?: 'channel' | 'token' | 'ticket';
      /** About an earlier attempt's token, taken back later (a request to the mint for this viewing, as a payment is): no new attempt. */
      later?: boolean;
    }
  /** The free mirrors were busy: the app may tell seeders there is demand. */
  | { type: 'busy'; index: number }
  | { type: 'ledger' }
  /** A request to the mint for this viewing, other than a payment (a key's token taken back). */
  | { type: 'at-mint' }
  /** The sponsoring site declined (budget, policy); the viewer pays from here on. */
  | { type: 'sponsor-declined'; reason: string }
  /** Keys are being bought as shares from release agents (the creator's key server is unreachable, or the viewer prefers agents). */
  | { type: 'release'; reason: string; threshold: number; agents: number }
  | { type: 'stopped'; reason: string };

export interface SessionOptions {
  /**
   * A live stream (lib/live.ts): its segments arrive while it plays (extend()),
   * and how many are left is unknown, so the budget alone bounds what is
   * reserved or prepaid.
   */
  live?: boolean;
  budget: number;
  mode: 'online' | 'locked' | 'channel';
  /**
   * Asked before the viewer's own first payment for a video or stream with a minimum to start (lib/min-buy.ts), before
   * the key server is asked anything: may this much be spent, for good? It may take as long as the viewer does.
   * `byChannel`: a stream with a minimum is sold by channel only, and this viewing pays another way: yes means a channel
   * for this viewing. Absent: the budget alone decides, and nothing is switched.
   */
  approveStart?: (amount: number, byChannel: boolean) => Promise<boolean>;
  /** Channel state (mode 'channel'); falls back to per-segment tokens if the key server offers no channels. */
  channels?: ChannelPayer;
  /** Keys to prepay with each channel signature (1: sign every key; 0: a whole channel, 16 keys, at once). */
  aheadSegments?: number;
  /**
   * Channels used by this session pay for nothing else (ChannelWant.scope).
   * Default: a fresh scope per session, i.e. per viewing (GAPS V2).
   */
  channelScope?: string;
  /**
   * Most keys per channel, for measurements only (scripts/bench-channel-size.ts).
   * The app always uses CHANNEL_SEGMENTS: every viewer the same, since a
   * different size would set a viewer apart.
   */
  channelSegments?: number;
  onEvent: (e: SessionEvent) => void;
  /**
   * Where the encrypted bytes of a segment can be fetched, in order of
   * preference. Mirrors are interchangeable because every segment is checked
   * against its hash in the signed manifest. Default: the segment's path
   * relative to the manifest URL.
   */
  sources?: (index: number, level: number) => string[];
  /**
   * Paid seeders holding this video (cheapest first): tried when no free
   * source could serve a segment. Their bytes are checked like any mirror's.
   * In channel mode a seeder is paid through a payment channel, per segment;
   * in `online` mode, with `seedTokens`, by a fresh ecash token per segment
   * (so is, with `seedTokens`, a seeder that has no channel for now).
   */
  seeders?: () => { url: string; price: number }[];
  /** What this device remembers of seeders: which to pay first, and which not at all. */
  seederBook?: SeederBook;
  /** Seeders the creator bought capacity from (docs/RETAINERS.md), from its signed list: they serve a segment for a ticket. */
  retained?: { /** The Nostr key that signed the list. */ creator: string; ticketKey: string; sellers: { seller: string; url: string }[] };
  /** Pays seeders (channel mode). */
  seedPayer?: ChannelPayer;
  /**
   * Mode `online`: buy a segment no free source can serve from a paid seeder
   * with a fresh ecash token, as keys are bought (the seeder's 402 first, a
   * token for its price and the mint's fee for taking it in, no DLEQ, taken
   * back if refused). Never a channel. Off: such a segment waits for a free
   * source (review R4). What it shows the mint: docs/SEEDING.md.
   */
  seedTokens?: boolean;
  /** Requests go through an OHTTP relay: a seeder paid by token is given twice the time (see SEEDER_PAID_MIN_MS). */
  relayed?: boolean;
  /** How long to keep retrying a segment whose sources are all busy (buffering) before giving up. Default 45 s. */
  patienceMs?: number;
  /**
   * A site that pays for this viewing (e.g. ad-supported): asked first for each
   * key. Returns the key it bought, or undefined to let the viewer pay.
   */
  sponsor?: (index: number) => Promise<{ key: ArrayBuffer; paid: number; credited: number } | { refused: string }>;
  /** The site that referred this viewing, credited a commission by the creator's key server where the creator allows it. */
  referral?: { pubkey: string; percent: number };
  /**
   * Release agents holding shares of this video's keys (lib/release.ts), from
   * terms signed by the video's author: used when the creator's key server is
   * unreachable, or always with `prefer`.
   */
  release?: { terms: ReleaseTerms; author: string; prefer?: boolean };
}

/**
 * Browser-side purchasing of segment keys. Everything the viewer needs to trust
 * is checked here, before hls.js is handed a key:
 *   - the encrypted segment matches the signed manifest (else: nothing is paid),
 *   - the 402 price matches the manifest and fits the budget,
 *   - the key decrypts the segment to the plaintext hash in the manifest (else: stop).
 * Keys are cached, so seeking back or re-watching never pays twice.
 */
export class KeySession {
  readonly keys = new Map<number, ArrayBuffer>();
  /** Keys that came with another one, in a bundle (lib/min-buy.ts): paid for, and each checked when its segment is here. */
  private readonly paidFor = new Map<number, ArrayBuffer>();
  /** The viewer has made a first payment for this video, or agreed to it. */
  private begun = false;
  /** Verified encrypted segments, by index. */
  /** Verified encrypted segments, by `${level}:${index}`. */
  readonly ciphers = new Map<string, ArrayBuffer>();
  /** How long each segment's download took, ms (of the request that brought it), for the player's choice of quality. */
  private fetchTimes = new Map<string, number>();
  /**
   * The quality level being played (0: main rendition; see manifest.segmentAt).
   * All levels share each segment's key, so a key is bought once whatever the level.
   */
  level = 0;
  spent = 0;
  /** Paid to seeders for encrypted bytes (included in `spent`). */
  bandwidth = 0;
  /**
   * Mint fees for buying segments from seeders by token: the fee each token
   * carries for its redemption, the swap that made it, and the swap that took
   * back one a seeder turned away. Counted from what left the wallet, and
   * included in `spent` (so in the budget), not in `bandwidth`.
   */
  seedFees = 0;
  /**
   * Seeders never paid by token again in this viewing: one kept a token and
   * served nothing (twice, if the time ran out: see `lostTo`), served bytes
   * that do not match the manifest, or answered 200 and stopped. A seeder is
   * anyone who posts an offer, and each attempt is a fresh token: at most one
   * price lost to each, two to a slow one, as a channel's re-signed balance
   * is lost once (review-dec 1). A token the mint could not be asked about
   * is not held against the seeder (review-dec3 4), nor one spent while a
   * take-back of ours may have been carried out (review-dec4 6).
   */
  private badSeeders = new Set<string>();
  /**
   * Seeders that kept a token and gave nothing usable for it in this viewing,
   * blamed or not: one whose answer had not all come within the time limit
   * (`paidLimitMs`) may have been sending it still, so the first time it is
   * only backed off, as one that turns a token away is (review-dec3 6).
   * After MAX_BAD_SEEDERS of them and of `heldBy`, no more seeder tokens in
   * this viewing (channel mode opens at most two seeder channels).
   */
  private lostTo = new Set<string>();
  /**
   * Seeders whose token the mint says is PENDING (put into a Lightning
   * payment, which a take-back never does): counted towards the cap at once,
   * and not paid again, while the take-back is tried again; blamed if it
   * then reads spent, let go if it comes back (review-dec4 1).
   */
  private heldBy = new Set<string>();
  /**
   * Seeders whose 402 asked for a token and which then turned it away (503,
   * 404, 400) without redeeming it: each take-back costs two swaps' fees. Not
   * sent another token for that segment, and backed off for the viewing, 30 s
   * doubling with each further one (review-dec 5).
   */
  private turnedAway = new Map<string, { segments: Set<number>; until: number; times: number }>();
  /**
   * One seeder token at a time in the viewing: the next waits for the last
   * one's outcome, so the deny-list and its cap are known before another
   * token goes out, even for segments bought at once and seeders offered in
   * a new order on each call (review-dec2 7).
   */
  private tokenTurn: Promise<unknown> = Promise.resolve();
  private lastSeeder?: string;
  /** Seeders we opened channels to for this video: at most 2, so money is not scattered over many channels. */
  private seederChannels = new Set<string>();
  /** Delivery tickets not used yet, by the seeder (its key) they are for: in this page only. */
  private tickets = new Map<string, Ticket[]>();
  /** Retained seeders not asked before this (ms), how often each did not answer, and the last one that served. */
  private ticketRest = new Map<string, number>();
  private noAnswer = new Map<string, number>();
  /** Retained seeders that said "busy" to so many tickets in a row. */
  private busyRow = new Map<string, number>();
  private lastRetained?: string;
  /** Seeders paid by channel that have served a segment in this viewing. */
  private servedHere = new Set<string>();
  /** The turn of the others: one purchase at a time. */
  private channelTurn: Promise<unknown> = Promise.resolve();
  /** Paid by the sponsoring site rather than the viewer. */
  sponsored = 0;
  /** Commission credited to the referring site, in millisats. */
  commissionMsat = 0;
  private sponsorDeclined = false;
  stopped?: string;
  purse?: PrepaidPurse;
  readonly startBalance: number;
  private readonly startLocked: number;
  private inflight = new Map<number, Promise<ArrayBuffer>>();
  private cipherInflight = new Map<string, Promise<ArrayBuffer>>();
  private readonly urlIndex = new Map<string, { index: number; level: number }>();
  private queue: Promise<unknown> = Promise.resolve();
  private releaseBuyer?: ReleaseBuyer;
  /**
   * The key server's terms from its first 402 (price, unit, channel support).
   * Later keys in channel mode skip the 402 round trip and pay at once: half
   * the requests, one round trip less per key. A refusal clears it.
   */
  private terms?: { price: number; channels: boolean };
  /** This viewing's channels (to the key server and to seeders): opened for it, settled at its end. */
  readonly scope: string;
  /** Seeders that had no channel for this viewing (ChannelRefused). */
  private readonly noChannelAt = new Set<string>();
  /** Why the key server's channel was refused (ChannelRefused): this viewing pays per key instead. */
  channelRefused?: string;
  /**
   * This viewing's Web Lock (lib/viewing-lock.ts), taken before its first
   * channel payment and let go once it has settled (or with the page): while
   * it is held, "Close all" in any tab leaves this viewing's channels alone.
   */
  private live?: Promise<() => void>;
  /**
   * The viewing is being settled (it ended, or the viewer left): no key is
   * bought from here on. Set before its channels close, so a purchase that
   * would have run after the close cannot open a new channel and leave it
   * open with the viewer's money in it (found by the channel browser smoke
   * at the merge, 2026-12-23).
   */
  private ending = false;
  /** Some key of this viewing was paid through a channel: it never switches to per-key tokens after that (review R9). */
  private paidByChannel = false;

  constructor(
    readonly manifest: Manifest,
    readonly manifestUrl: string,
    readonly wallet: ViewerWallet,
    readonly opts: SessionOptions,
  ) {
    this.scope = opts.channelScope ?? crypto.randomUUID();
    this.startBalance = wallet.balance;
    this.startLocked = opts.channels?.lockedRemaining ?? 0;
    for (let l = 0; l < levelCount(manifest); l++) manifest.segments.forEach((_, i) => this.urlIndex.set(this.segmentUrl(i, l), { index: i, level: l }));
  }

  /** What this viewing has cost so far, fees included. Money still unspent in a channel is not counted: it comes back on close. */
  get cost() {
    return this.startBalance + this.startLocked - this.wallet.balance - (this.opts.channels?.lockedRemaining ?? 0);
  }

  /** Unspent money waiting in channels (returned when they close). */
  get inChannels() {
    return this.opts.channels?.lockedRemaining ?? 0;
  }

  /** Segments from `index` to the end: unknown for a live stream. */
  private left(index: number) {
    return this.opts.live ? Number.POSITIVE_INFINITY : this.manifest.segments.length - index;
  }

  /** A live stream's next segment, its entry checked (lib/live.ts): known from here on, as if it had been in the manifest. */
  extend(seg: SegmentEntry) {
    if (!this.opts.live) throw new Error('only a live stream grows');
    this.manifest.segments[seg.index] = seg;
    this.urlIndex.set(this.segmentUrl(seg.index, 0), { index: seg.index, level: 0 });
  }

  /** The URL the HLS playlist uses for a segment (requests for it are answered by fetchCipher). */
  segmentUrl(index: number, level = 0) {
    return new URL(segmentAt(this.manifest, level, index)!.uri, this.manifestUrl).href;
  }

  indexForSegmentUrl(url: string): { index: number; level: number } | undefined {
    return this.urlIndex.get(url);
  }

  /**
   * The encrypted bytes of a segment, from the first source whose bytes match
   * the manifest hash. A mirror that is down, refuses, or serves altered data
   * is skipped; nothing is ever paid for unverified bytes.
   */
  fetchCipher(index: number, level = this.level): Promise<ArrayBuffer> {
    const k = `${level}:${index}`;
    const done = this.ciphers.get(k);
    if (done) return Promise.resolve(done);
    let p = this.cipherInflight.get(k);
    if (!p) {
      p = this.fetchPatiently(index, level);
      this.cipherInflight.set(k, p);
      p.finally(() => this.cipherInflight.delete(k)).catch(() => {});
    }
    return p;
  }

  /** How long this segment's download took, ms, if it has been fetched. */
  fetchTime(index: number, level = this.level): number | undefined {
    return this.fetchTimes.get(`${level}:${index}`);
  }

  /** A segment already fetched at any level (to check a key without fetching more). */
  private anyCipher(index: number): { level: number; bytes: ArrayBuffer } | undefined {
    for (let l = 0; l < levelCount(this.manifest); l++) {
      const b = this.ciphers.get(`${l}:${index}`);
      if (b) return { level: l, bytes: b };
    }
    return undefined;
  }

  /** Busy everywhere is not a failure: buffer, retry with backoff (seeders may be on their way). */
  private async fetchPatiently(index: number, level: number): Promise<ArrayBuffer> {
    const until = Date.now() + (this.opts.patienceMs ?? 45_000);
    for (let tries = 0; ; tries++) {
      try {
        return await this.fetchFromMirrors(index, level);
      } catch (e) {
        if (!(e instanceof BusyError) || this.stopped || Date.now() > until) throw e;
        this.opts.onEvent({ type: 'segment', index, state: 'fetching', detail: 'every source is busy: buffering' });
        await new Promise((r) => setTimeout(r, Math.min(4000, 300 * 2 ** Math.min(tries, 4)) * (0.5 + Math.random())));
      }
    }
  }

  private async fetchFromMirrors(index: number, level: number): Promise<ArrayBuffer> {
    const seg = segmentAt(this.manifest, level, index);
    if (!seg) throw new Error(`no segment ${index}`);
    const sources = this.opts.sources?.(index, level) ?? [this.segmentUrl(index, level)];
    let tampered = false;
    let busy = false;
    for (const url of sources) {
      const attempt = (ok: boolean, detail?: string) => this.opts.onEvent({ type: 'mirror', index, url, ok, detail });
      const t0 = performance.now();
      try {
        const res = await fetch(url);
        if (!res.ok) {
          if (res.status === 503) busy = true;
          this.opts.onEvent({ type: 'mirror', index, url, ok: false, detail: `${res.status} ${res.headers.get('X-Reason') ?? res.statusText}`.trim(), busy: res.status === 503 });
          continue;
        }
        const bytes = await res.arrayBuffer();
        const took = performance.now() - t0;
        if ((await sha256Hex(bytes)) !== seg.cipherSha256) {
          tampered = true;
          attempt(false, 'bytes do not match the manifest hash');
          continue;
        }
        attempt(true);
        this.fetchTimes.set(`${level}:${index}`, took);
        this.ciphers.set(`${level}:${index}`, bytes);
        return bytes;
      } catch (e) {
        attempt(false, `unreachable (${(e as Error).message})`);
      }
    }
    // A seeder the creator paid ahead: before any the viewer would pay.
    if (this.opts.retained && !this.ending && !this.stopped) {
      const got = await this.segmentByTicket(index, level, seg.cipherSha256);
      if (got instanceof ArrayBuffer) return got;
      if (got === 'busy') busy = true;
    }
    if (busy) this.opts.onEvent({ type: 'busy', index });
    const freeBusy = busy;
    busy = false;
    // No free source: buy the bytes from a seeder. In channel mode by channel, which the viewer chose knowing what
    // a channel links; in "Per segment" mode only with a fresh token per segment (seedTokens), never a channel (review R4).
    const payer = this.opts.mode === 'channel' ? this.opts.seedPayer : undefined;
    const byTokens = this.opts.mode === 'online' && !!this.opts.seedTokens;
    // Stay with a seeder that served us (in channel mode its channel is already open), else the given order. Nothing
    // once the viewing has ended: a segment asked for as the viewer leaves opens no channel and pays nothing (review R7).
    const offered = (payer || byTokens) && !this.stopped && !this.ending ? (this.opts.seeders?.() ?? []) : [];
    const inOrder = this.opts.seederBook?.order(offered, this.opts.retained?.sellers.map((x) => x.url)) ?? offered;
    const ordered = [...inOrder.filter((x) => x.url === this.lastSeeder), ...inOrder.filter((x) => x.url !== this.lastSeeder)];
    let unpaid: string | undefined;
    for (const sd of ordered) {
      if (this.spent + sd.price > this.opts.budget) break;
      const url = `${sd.url}/${seg.cipherSha256}`;
      // (A seeder with no channel for now is paid as in "Per segment" mode, if the viewer has allowed that: seedTokens.)
      if (byTokens || (this.opts.seedTokens && this.noChannelAt.has(sd.url))) {
        let got: Awaited<ReturnType<KeySession['segmentByToken']>>;
        const t0 = performance.now();
        try {
          got = await this.segmentByToken(index, level, sd.url, url, sd.price, seg.cipherSha256);
        } catch (e) {
          if (e instanceof ViewingEnded) throw e;
          unpaid = (e as Error).message;
          this.opts.onEvent({ type: 'mirror', index, url, ok: false, detail: `could not pay: ${unpaid}` });
          continue;
        }
        if (got instanceof ArrayBuffer) {
          this.lastSeeder = sd.url;
          this.opts.seederBook?.served(sd.url);
          this.fetchTimes.set(`${level}:${index}`, performance.now() - t0); // (its payment included: the seeder redeems before it serves)
          this.ciphers.set(`${level}:${index}`, got);
          return got;
        }
        if (got === 'skip') {
          unpaid = this.opts.seederBook?.refuses(sd.url) ?? unpaid;
          if (this.tookForNothing() >= MAX_BAD_SEEDERS) unpaid = `two seeders took money for nothing in this viewing: no more seeders are paid until the next`;
          continue;
        }
        if (this.lastSeeder === sd.url) this.lastSeeder = undefined;
        // Busy only from a free check (503, or 404 while it copies): no money moved. A seeder that took or turned
        // away a token is not "busy": waiting for it would only pay it again (review-dec 1).
        if (got === 'busy') busy = true;
        if (got === 'tampered') tampered = true;
        continue;
      }
      // One that has served nothing in this viewing yet is tried with one segment at a time, however many are wanted at
      // once, so that a fake is paid for one.
      const got = await (this.servedHere.has(sd.url)
        ? this.segmentByChannel(payer!, index, level, sd, url, seg.cipherSha256)
        : (this.channelTurn = this.channelTurn.catch(() => undefined).then(() => this.segmentByChannel(payer!, index, level, sd, url, seg.cipherSha256))));
      if (got instanceof ArrayBuffer) return got;
      if (got === 'busy') busy = true;
      if (got === 'tampered') tampered = true;
      if (got === 'refused' && this.opts.seedTokens && this.noChannelAt.has(sd.url)) busy = true; // (asked again, with a token)
      if (got === 'skip') {
        unpaid = this.opts.seederBook?.refuses(sd.url) ?? unpaid;
        if (this.tookForNothing() >= MAX_BAD_SEEDERS) unpaid = `two seeders took money for nothing in this viewing: no more seeders are paid until the next`;
      }
    }
    if (busy) this.opts.onEvent({ type: 'busy', index });
    if ((busy || freeBusy) && !tampered) throw new BusyError(`every source for segment ${index} is busy`);
    throw new Error(tampered ? 'mirror served tampered data (nothing paid)' : unpaid ? `could not pay a seeder for segment ${index}: ${unpaid}` : `no mirror could serve segment ${index} (nothing paid)`);
  }

  /** One segment from a paid seeder by payment channel (mode `channel`): paid once at most for bytes that do not come or do not match. */
  private async segmentByChannel(payer: ChannelPayer, index: number, level: number, sd: { url: string; price: number }, url: string, cipherSha256: string): Promise<ArrayBuffer | 'busy' | 'tampered' | 'refused' | 'skip'> {
    if (!this.mayPay(sd.url, index)) return 'skip';
    const note = (ok: boolean, detail?: string, more: { busy?: boolean; paid?: number } = {}) => this.opts.onEvent({ type: 'mirror', index, url, ok, ...(detail && { detail }), ...more, ...(more.paid && { how: 'channel' as const }) });
    const lost = `lost ${sd.price} ${this.manifest.unit}`;
    try {
      if (!payer.hasRoom(sd.url, sd.price, this.scope)) {
        if (this.seederChannels.size >= 2 && !this.seederChannels.has(sd.url)) return 'skip'; // wait for ours instead
        // Ask before opening a channel (a mint swap, money locked until it closes): free, and a busy seeder says so.
        const probe = await timed((signal) => fetch(url, { signal }), SEEDER_ANSWER_MS, 'no answer');
        void probe.body?.cancel();
        if (probe.status !== 402) {
          note(false, `${probe.status} ${probe.headers.get('X-Reason') ?? ''}`.trim(), { busy: probe.status === 503 });
          return probe.status === 503 || probe.status === 404 ? 'busy' : 'refused'; // 404: it advertised the video and is still copying it
        }
        // Anyone can post an offer with this address and a price too low: no channel for it, and nobody's loss.
        const asks = Number(/^\d+/.exec(probe.headers.get('X-PPK-Price') ?? '')?.[0] ?? 0);
        if (asks > sd.price) {
          note(false, `it asks ${asks} ${this.manifest.unit}, not the ${sd.price} of this offer`);
          return 'refused';
        }
      }
      // The same size as any channel (its unused money is tied up until it closes).
      const capacity = channelCapacity(sd.price, this.opts.channelSegments);
      await this.holdLive();
      if (this.ending) throw new ViewingEnded();
      const t0 = performance.now();
      const { res, opened } = await payer.buy(sd.url, url, sd.price, { capacity, lifetime: 3600, scope: this.scope }, {}, this.paidLimitMs(index, level));
      if (opened) this.seederChannels.add(sd.url);
      if (!res.ok) {
        note(false, `${res.status} ${(await res.text()).slice(0, 200)}`, { busy: res.status === 503 });
        if (this.lastSeeder === sd.url) this.lastSeeder = undefined;
        // (One that has a channel opened and then sells nothing cost the fees of opening it: counted, not blamed.)
        if (opened && !this.servedHere.has(sd.url)) this.opts.seederBook?.lost(sd.url, false);
        return res.status === 503 || res.status === 404 ? 'busy' : 'refused';
      }
      this.spent += sd.price;
      this.bandwidth += sd.price;
      let bytes: ArrayBuffer;
      try {
        bytes = await readSteadily(res, mostBytes(segmentAt(this.manifest, level, index)!.duration));
      } catch (e) {
        // Too slow, or cut off. The first time it may be the line: backed off. Then it is not paid again.
        const again = this.lostTo.has(sd.url);
        this.lostMoneyTo(sd.url, again);
        const wait = this.backOff(sd.url, index);
        note(false, `${(e as Error).message} (${lost}); ${again ? 'not paying it again in this viewing' : `not paying it for ${wait} s`}`, { paid: sd.price });
        return 'refused';
      }
      if ((await sha256Hex(bytes)) !== cipherSha256) {
        this.lostMoneyTo(sd.url, true);
        note(false, `bytes do not match the manifest hash (${lost}); not paying it again in this viewing`, { paid: sd.price });
        return 'tampered';
      }
      this.lastSeeder = sd.url;
      this.servedHere.add(sd.url);
      this.opts.seederBook?.served(sd.url);
      note(true, undefined, { paid: sd.price });
      this.fetchTimes.set(`${level}:${index}`, performance.now() - t0);
      this.ciphers.set(`${level}:${index}`, bytes);
      return bytes;
    } catch (e) {
      if (e instanceof ViewingEnded) throw e;
      if (unanswered.has(e as Error)) {
        // It has the payment and sent nothing: spent, and lost, as when its bytes stop.
        this.spent += sd.price;
        this.bandwidth += sd.price;
        const again = this.lostTo.has(sd.url);
        this.lostMoneyTo(sd.url, again);
        const wait = this.backOff(sd.url, index);
        note(false, `no answer to a payment: ${(e as Error).message} (${lost}); ${again ? 'not paying it again in this viewing' : `not paying it for ${wait} s`}`, { paid: sd.price });
        return 'refused';
      }
      if ((e as Error).name === 'TimeoutError') this.backOff(sd.url, index);
      if (e instanceof ChannelRefused) this.noChannelAt.add(sd.url);
      note(false, `could not pay: ${(e as Error).message}`);
      return 'refused';
    }
  }

  /** Seeders that took a token for nothing in this viewing, or hold one in a payment under way. */
  private tookForNothing() {
    return new Set([...this.lostTo, ...this.heldBy]).size;
  }

  /** It took money for this and gave nothing usable; `blamed`: not paid again in this viewing, nor for a while on this device. */
  private lostMoneyTo(seeder: string, blamed: boolean) {
    this.lostTo.add(seeder);
    if (blamed) this.badSeeders.add(seeder);
    if (this.lastSeeder === seeder) this.lastSeeder = undefined;
    this.opts.seederBook?.lost(seeder, blamed);
  }

  /** Not again for this segment, and not for a while for any. Returns how long (s). */
  private backOff(seeder: string, index: number) {
    const t = this.turnedAway.get(seeder) ?? { segments: new Set<number>(), until: 0, times: 0 };
    t.segments.add(index);
    t.until = Date.now() + 30_000 * 2 ** Math.min(t.times++, 6);
    this.turnedAway.set(seeder, t);
    return Math.round((t.until - Date.now()) / 1000);
  }

  /** May this seeder be paid for this segment now (review-dec 1 and 5)? */
  private mayPay(seeder: string, index: number) {
    if (this.opts.seederBook?.refuses(seeder)) return false;
    if (this.badSeeders.has(seeder) || this.heldBy.has(seeder) || this.tookForNothing() >= MAX_BAD_SEEDERS) return false;
    const t = this.turnedAway.get(seeder);
    return !t || (!t.segments.has(index) && Date.now() >= t.until);
  }

  /**
   * One segment from a paid seeder for a fresh ecash token (mode `online`,
   * `seedTokens`), one token at a time in the viewing (`tokenTurn`).
   */
  private segmentByToken(index: number, level: number, seeder: string, url: string, offer: number, cipherSha256: string): Promise<ArrayBuffer | 'busy' | 'tampered' | 'refused' | 'skip'> {
    const run = this.tokenTurn.then((): Promise<ArrayBuffer | 'busy' | 'tampered' | 'refused' | 'skip'> | 'skip' =>
      this.mayPay(seeder, index) ? this.buyByToken(index, level, seeder, url, offer, cipherSha256) : 'skip',
    );
    this.tokenTurn = run.catch(() => undefined);
    return run;
  }

  /**
   * As a key is bought: first the free check, whose 402 says what to pay (a
   * NUT-18 request: price, mint, unit) and whose 503 or 404 says busy or not
   * held yet, so no token is made in vain; then a token for the price and the
   * mint's fee for taking it in (ViewerWallet.pay: fresh, no DLEQ), sent
   * through the same fetch as everything else (OHTTP in the app). Never more
   * than the seeder's signed offer, which is the same for every viewer.
   * Refused: the token is taken back (a swap), and the seeder is sent no
   * other token for this segment and backed off for the viewing. Taken
   * anyway (it cannot be taken back), or paid for bytes that do not match:
   * the price is lost, and the seeder is never paid again in this viewing.
   * What left the wallet is counted in `spent`, fees included.
   */
  private async buyByToken(index: number, level: number, seeder: string, url: string, offer: number, cipherSha256: string): Promise<ArrayBuffer | 'busy' | 'tampered' | 'refused'> {
    const unit = this.manifest.unit;
    const note = (ok: boolean, detail: string | undefined, more: { busy?: boolean; paid?: number } = {}) => this.opts.onEvent({ type: 'mirror', index, url, ok, detail, ...more, ...(more.paid && { how: 'token' as const }) });
    let probe: Response;
    try {
      probe = await timed((signal) => fetch(url, { signal }), SEEDER_ANSWER_MS, 'no answer');
    } catch (e) {
      note(false, `unreachable (${(e as Error).message})`);
      return 'refused';
    }
    void probe.body?.cancel();
    if (probe.status !== 402) {
      note(false, `${probe.status} ${probe.headers.get('X-Reason') ?? ''}`.trim(), { busy: probe.status === 503 });
      return probe.status === 503 || probe.status === 404 ? 'busy' : 'refused'; // 404: it offered the video and is still copying it
    }
    let price: number;
    try {
      const pr = decodePaymentRequest(probe.headers.get('X-Cashu') ?? '');
      price = pr.amount?.toNumber() ?? NaN;
      if (pr.unit !== unit || (pr.mints && !pr.mints.includes(this.wallet.mintUrl))) {
        note(false, 'asks for a token at another mint or in another unit');
        return 'refused';
      }
    } catch {
      note(false, 'takes only payment channels');
      return 'refused';
    }
    if (!(price > 0) || price > offer) {
      note(false, `asks ${price} ${unit}, more than its offer of ${offer}`);
      return 'refused';
    }
    if (this.spent + price > this.opts.budget) {
      note(false, `budget of ${this.opts.budget} ${unit} reached`);
      return 'refused';
    }
    if (this.ending) throw new ViewingEnded();
    const { token, cost, takeBack } = await this.wallet.pay(price);
    const paidAt = Date.now();
    // From here the token is out, and every way this ends is accounted for (review-dec2 1): bytes that match, or the
    // token taken back, or the seeder blamed and never paid again in this viewing, or the token tried again later.
    let res: Response | undefined;
    let bytes: ArrayBuffer | undefined;
    let error = '';
    let slow = false;
    const ask = async (limitMs: number) => {
      res = bytes = undefined;
      slow = false;
      try {
        await timed(
          async (signal) => {
            res = await fetch(url, { headers: { 'X-Cashu': token }, signal });
            if (res.status === 200) bytes = await readSteadily(res, mostBytes(segmentAt(this.manifest, level, index)!.duration));
            else error = `${res.status} ${await res.text().catch(() => '')}`.trim();
          },
          limitMs,
          'no answer',
        );
      } catch (e) {
        slow = e instanceof TimeLimit || e instanceof TooSlow;
        const r = res as Response | undefined;
        error = r ? `${r.status}, but ${e instanceof TimeLimit ? `the bytes did not all come ${(e as Error).message.replace(/^no answer /, '')}` : (e as Error).message}` : `no answer (${(e as Error).message})`;
      }
    };
    await ask(this.paidLimitMs(index, level));
    if (bytes && (await sha256Hex(bytes)) === cipherSha256) {
      this.spent += cost;
      this.bandwidth += price;
      this.seedFees += cost - price;
      note(true, undefined, { paid: price });
      return bytes;
    }
    const badBytes = !!bytes;
    if (badBytes) error = 'bytes do not match the manifest hash';
    const cut = (res as Response | undefined)?.status === 200 && !bytes && !slow; // answered 200, then the bytes stopped
    const { r: tb, underWay } = await takeBackWithin(takeBack);
    // The mint says the seeder has the money, and its bytes never came: the answer may have been lost on the way. So the
    // same token is sent once more, for the same segment (SEEDING.md, "Asking again"). Only now: a token the seeder has
    // not redeemed comes back instead, and is never sent twice. Not if wrong bytes came, or the right ones too slowly.
    if ('spent' in tb && !badBytes && !(slow && res) && !this.ending) {
      const first = { res, error, slow };
      await ask(Math.min(this.paidLimitMs(index, level), SEEDER_REPEAT_MS));
      if (bytes && (await sha256Hex(bytes)) === cipherSha256) {
        this.spent += cost;
        this.bandwidth += price;
        this.seedFees += cost - price;
        note(true, `its first answer was lost (${first.error}): asked again with the same token, not paid twice`, { paid: price });
        return bytes;
      }
      ({ res, error, slow } = first); // judged by its first answer
      bytes = undefined;
    }
    if ('back' in tb) {
      const fees = cost - tb.back;
      this.spent += fees;
      this.seedFees += fees;
    } else {
      // The seeder has it, or the mint cannot tell now: counted as paid (a later take-back undoes it).
      this.spent += cost;
      this.bandwidth += price;
      this.seedFees += cost - price;
    }
    const pending = 'unsure' in tb && !!tb.pending;
    if (pending) (this.heldBy.add(seeder), this.opts.seederBook?.held());
    // The whole line was down, say: once it is back and the mint says "spent", the seeder is asked again, while it still knows the token.
    const askLate = async () => {
      if (badBytes || this.ending || this.ciphers.has(`${level}:${index}`) || Date.now() - paidAt > SEEDER_REMEMBERS_MS) return false;
      await ask(Math.min(this.paidLimitMs(index, level), SEEDER_REPEAT_MS));
      if (!bytes || (await sha256Hex(bytes)) !== cipherSha256) return false;
      this.ciphers.set(`${level}:${index}`, bytes);
      return true;
    };
    // `ours`: this take-back may have been carried out (its answer lost); one still under way is judged by its result.
    if ('unsure' in tb) this.takeBackLater(takeBack, { cost, price, index, url, seeder, ours: !tb.idle && !underWay, held: pending, slow: slow && !this.lostTo.has(seeder) }, underWay, askLate);
    const money =
      'back' in tb
        ? `token taken back (${cost - tb.back} ${unit} in mint fees)`
        : 'spent' in tb
          ? `the seeder kept the token (lost ${price} ${unit})`
          : pending
            ? `the mint says the token is in a payment under way (PENDING): counted as lost to this seeder, which is not paid again while it holds it; trying to take it back for a few minutes, then while this page is open`
            : `the token could not be taken back yet (${tb.noRoom ? 'no room on this device to write the take-back down: kept in this page only, so closing it loses it' : tb.idle ? 'the mint has not taken it in' : 'the mint did not answer'}): trying again for a few minutes, then while this page is open`;
    const paid = 'back' in tb ? {} : { paid: price };
    // Blamed: bytes that do not match, or a 200 whose bytes stopped; or the token kept with nothing usable in return,
    // except when the time ran out (the bytes may still have been coming: backed off the first time, blamed the second).
    const again = this.lostTo.has(seeder);
    const blamed = badBytes || cut || ('spent' in tb && (!slow || again));
    if (blamed || 'spent' in tb) this.lostMoneyTo(seeder, blamed);
    if (blamed) {
      note(false, `${error}; ${money}; not paying it again in this viewing`, paid);
      return badBytes ? 'tampered' : 'refused';
    }
    // Turned away, too slow (once), or no answer, with the token back or not settled yet: not the seeder's fault as far
    // as can be told. Not again for this segment, and not for a while for any (a seeder that invites tokens and refuses
    // them all costs one take-back per segment at most).
    const wait = this.backOff(seeder, index);
    note(false, `${error}; ${money}; not sending it another for this segment, nor any for ${wait} s`, paid);
    return 'refused';
  }

  /** The time limit for a paid seeder request, its bytes included (see SEEDER_PAID_MIN_MS). */
  private paidLimitMs(index: number, level: number) {
    const seconds = segmentAt(this.manifest, level, index)?.duration ?? 10;
    const bitrate = (level === 0 ? this.manifest.video?.bandwidth : this.manifest.renditions?.[level - 1]?.bandwidth) || ASSUMED_BITRATE;
    const ms = SEEDER_ANSWER_MS + ((seconds * bitrate) / (this.opts.relayed ? SEEDER_RATE_RELAYED_BPS : SEEDER_RATE_BPS)) * 1000;
    return Math.min(SEEDER_PAID_MAX_MS, Math.max(SEEDER_PAID_MIN_MS, ms));
  }

  /**
   * A token that could not be taken back yet: counted as paid meanwhile, and
   * tried again at 1 or 2, 10, 30, 60 and 120 s (every 10 s for the first two
   * minutes while the line is down), then every 30 minutes while
   * the page is open (first the take-back still under way, if any). Its
   * proofs live only in this page, so closing it first loses them (as a key
   * token's take-back does); with no room to write a take-back down, it
   * waits here for room. Spent at the mint: the seeder's doing only if every
   * take-back of ours is known to have done nothing (`ours`: one may have
   * been carried out, its answer lost: review-dec4 6); then blamed, as at
   * once. `held`: the seeder holds it PENDING (heldBy), until it comes back
   * or reads spent. Each try is a request to the mint for this viewing: an
   * event with `paid` before and after it, which the app stamps as it does
   * the viewing's payments, so no scheduled sweep or check comes within 10
   * minutes of it (review-dec3 10).
   */
  private takeBackLater(
    takeBack: () => Promise<TakeBack>,
    t: { cost: number; price: number; index: number; url: string; seeder: string; ours: boolean; held: boolean; slow: boolean },
    underWay?: Promise<TakeBack>,
    askLate?: () => Promise<boolean>,
  ) {
    const unit = this.manifest.unit;
    const tries = [t.held || t.ours ? 2_000 : 1_000, 10_000, 30_000, 60_000, 120_000];
    const stamp = (detail?: string) => this.opts.onEvent({ type: 'mirror', index: t.index, url: t.url, ok: false, paid: t.price, how: 'token', later: true, ...(detail && { detail }) });
    const letGo = () => void (t.held && (this.heldBy.delete(t.seeder), this.opts.seederBook?.settled()), (t.held = false));
    let noRoomSaid = false;
    /** The mint could not even be asked: the line is down, perhaps for a minute only. Then every 10 s for the first two minutes. */
    let silent = t.ours;
    const since = Date.now();
    const settle = (r: TakeBack, k: number) => {
      if ('back' in r) {
        letGo();
        // Undo "paid" and count the fees of making and taking back.
        this.spent -= r.back;
        this.bandwidth -= t.price;
        this.seedFees += t.price - r.back;
        stamp(`token taken back after all (${t.cost - r.back} ${unit} in mint fees)`);
        this.opts.onEvent({ type: 'ledger' });
        return;
      }
      if ('spent' in r) {
        if (askLate) {
          // (Until it has answered, it still counts as holding the money: not paid again meanwhile, and judged as such after.)
          const ask = askLate;
          askLate = undefined;
          return void ask().then((got) => (got ? (letGo(), stamp('the line was down: the segment was asked for again with the same token, not paid twice')) : settle(r, k)), () => settle(r, k));
        }
        const wasHeld = t.held;
        letGo();
        if (t.ours) return stamp(`the token was spent, perhaps by a take-back of ours whose answer was lost: "Take it back" may return it`);
        this.lostMoneyTo(t.seeder, !t.slow || wasHeld);
        // (Its time ran out, the first time: backed off already, not blamed, as when the mint answers at once. Round 5.
        // Not one that put the token into a payment meanwhile.)
        if (t.slow && !wasHeld) return stamp(`the seeder redeemed the token after all, too slow to send what it was for (lost ${t.price} ${unit})`);
        return stamp(`the seeder redeemed the token after all (lost ${t.price} ${unit}); not paying it again in this viewing`);
      }
      silent = !r.idle && !r.pending;
      if (!r.idle) t.ours = true;
      if (r.pending && !t.held) this.heldBy.add(t.seeder), this.opts.seederBook?.held(), (t.held = true);
      else if (!r.pending && r.idle && t.held) letGo(); // no longer in a payment: it may still come back
      if (r.noRoom && !noRoomSaid) {
        noRoomSaid = true;
        stamp(`no room on this device to write the take-back down: the token (${t.price} ${unit}) is kept in this page only, and tried again while it is open; closing it loses it`);
      } else stamp();
      attempt(k + 1);
    };
    const attempt = (k: number) => {
      const timer = setTimeout(
        async () => {
          stamp();
          const { r, underWay } = await takeBackWithin(takeBack);
          if (underWay) void underWay.then((late) => settle(late, k));
          else settle(r, k);
        },
        Math.min(tries[k] ?? 30 * 60_000, silent && Date.now() - since < 120_000 ? 10_000 : Infinity),
      );
      (timer as { unref?: () => void }).unref?.();
    };
    if (underWay) void underWay.then((late) => settle(late, -1));
    else attempt(0);
  }

  /**
   * This viewing's open channels (to the key server and to seeders), oldest
   * first for each payer, with the payer holding each and what is left in it
   * for items not bought yet (0: full; it stays open until its receiver
   * closes it).
   */
  viewingChannels(): { channelId: string; payer: ChannelPayer; left: number }[] {
    const out: { channelId: string; payer: ChannelPayer; left: number }[] = [];
    for (const p of new Set([this.opts.channels, this.opts.seedPayer])) if (p) for (const id of p.openIn(this.scope)) out.push({ channelId: id, payer: p, left: p.valueLeft(id) });
    return out;
  }

  /**
   * The end of this viewing: close every channel opened for it (its scope),
   * to the key server and to any seeder, including one whose offer has
   * since been dropped, and take the change back.
   */
  async settleChannels(): Promise<{ closed: number; returned: number; later: number; peers: string[] }> {
    const out = { closed: 0, returned: 0, later: 0, peers: [] as string[] };
    // No purchase starts from here on. Each payer's settle of this viewing goes on its queue now, before anything a
    // next viewing asks for, so nothing of this viewing happens after the next has begun (review R8); the payer
    // refuses this viewing's purchases from this call on (one already on its queue runs first, and is closed with it).
    this.ending = true;
    const runs = [...new Set([this.opts.channels, this.opts.seedPayer])].filter((p): p is ChannelPayer => !!p).map((p) => p.settle(undefined, { scope: this.scope }));
    for (const run of runs) run.catch(() => undefined); // each is awaited below
    try {
      for (const run of runs) {
        const r = await run;
        out.closed += r.closed;
        out.returned += r.returned;
        out.later += r.later ?? 0;
        out.peers.push(...r.peers);
      }
    } finally {
      // Settled (or tried to: what is left is for "Close all"): the viewing is over.
      const live = this.live;
      this.live = undefined;
      if (live) (await live)();
    }
    return out;
  }

  /**
   * What this viewing may still spend on keys from `index` on: the rest of
   * the video, as far as its budget goes. Its first channel opens only if the
   * wallet can fund every channel that takes (ChannelWant.total, review R9).
   */
  private viewingTotal(index: number, price: number) {
    const keys = Math.min(this.left(index), Math.floor(Math.max(0, this.opts.budget - this.spent) / price));
    return Math.max(1, keys) * price;
  }

  private channelWant(index: number, price: number, start: ChannelStart | undefined): ChannelWant {
    const usual = channelCapacity(price, this.opts.channelSegments);
    const capacity = start ? startCapacity(this.manifest, start, usual, this.opts.live ? price : undefined) : usual;
    const total = this.viewingTotal(index, price);
    return { capacity, lifetime: 3600, ahead: this.ahead(price, capacity), scope: this.scope, total: Math.max(total, start?.need ?? 0), ...(start && { start, most: this.opts.budget - this.spent }) };
  }
  /** What the key costs by channel now, for good: with a minimum, that at first, and then nothing until it is used up. */
  private channelCost(index: number, price: number, start: ChannelStart | undefined): number {
    return start && this.opts.channels ? this.opts.channels.costOf(this.manifest.keyServer, price, this.channelWant(index, price, start)) : price;
  }

  /** Hold this viewing's lock (once): before any of its channels can exist. */
  private holdLive() {
    if (this.ending) return Promise.reject(new ViewingEnded()); // settled: its lock is not taken again (review R7)
    return (this.live ??= holdViewing(this.scope));
  }

  /**
   * The page goes with this viewing not settled (a give-away, or a crash):
   * let its lock go, so "Close all" may take its channels as left over. A
   * browser does this itself as the page goes; this is for Node, where a
   * test or script that models a page load has no page to lose.
   */
  pageGone() {
    const live = this.live;
    this.live = undefined;
    void live?.then((release) => release());
  }

  /**
   * How much to sign for at a time: `aheadSegments` keys, at most the
   * channel. Not capped by the budget: the steps would then show the key
   * server what is left of it (a lasting setting that sets a viewer apart).
   * The budget is still kept key by key; credit signed past it is unused
   * and comes back at the close (a key server that keeps it is cheating,
   * as with any credit signed ahead).
   */
  private ahead(price: number, capacity: number) {
    const n = this.opts.aheadSegments ?? 1;
    return Math.max(price, Math.min(n === 0 ? capacity : n * price, capacity));
  }

  keyUrl(index: number) {
    return `${this.manifest.keyServer}/content/${this.manifest.contentId}/key/${index}`;
  }

  indexForKeyUrl(url: string): number | undefined {
    const m = /\/content\/([0-9a-f]{32})\/key\/(\d+)$/.exec(url);
    return m && m[1] === this.manifest.contentId ? Number(m[2]) : undefined;
  }

  stop(reason: string) {
    if (this.stopped) return;
    this.stopped = reason;
    this.opts.onEvent({ type: 'stopped', reason });
  }

  /** Buy (or return the cached) key for a segment. Purchases are serialised. */
  buyKey(index: number): Promise<ArrayBuffer> {
    const cached = this.keys.get(index);
    if (cached) return Promise.resolve(cached);
    let p = this.inflight.get(index);
    if (!p) {
      p = this.queue.then(() => this.purchase(index));
      this.queue = p.catch(() => {});
      this.inflight.set(index, p);
      p.finally(() => this.inflight.delete(index)).catch(() => {});
    }
    return p;
  }

  /** Does this key decrypt the segment to the plaintext hash in the signed manifest? */
  private async keyMatches(key: ArrayBuffer, cipher: Cipher): Promise<boolean> {
    const { iv, plainSha256 } = segmentAt(this.manifest, cipher.level, cipher.index)!;
    try {
      const k = await crypto.subtle.importKey('raw', key, 'AES-CBC', false, ['decrypt']);
      const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: hexToBytes(iv) }, k, cipher.bytes);
      return (await sha256Hex(plain)) === plainSha256;
    } catch {
      return false;
    }
  }

  /**
   * With each key bought, a delivery ticket if the creator retains seeders
   * (lib/tickets.ts). Asked for with every purchase, whether one will be used
   * or not, so asking says nothing about where the viewer gets its bytes.
   */
  private askTickets(n: number): { headers: Record<string, string>; open?: (answer: string) => void } {
    // (At most 50, the same for everybody: they go in a header.)
    const all = Array.from({ length: Math.min(n, 50) }, () => this.askTicket());
    if (all.length === 1 || !all[0]!.open) return all[0]!;
    return { headers: { 'X-PPK-Blind': all.map((t) => t.headers['X-PPK-Blind']).join(',') }, open: (answer) => answer.split(',').forEach((a, i) => all[i]?.open?.(a)) };
  }
  private askTicket(): { headers: Record<string, string>; open?: (answer: string) => void } {
    const { creator, ticketKey: key, sellers } = this.opts.retained ?? {};
    if (!creator || !key || !sellers?.length) return { headers: {} };
    // For one of them at random, which the server cannot see; not one that failed here, if there is another.
    const good = sellers.filter((x) => !this.badSeeders.has(x.url));
    const from = good.length ? good : sellers;
    const { seller } = from[Math.floor(Math.random() * from.length)]!;
    const t = requestTicket({ creator, seller });
    return {
      headers: { 'X-PPK-Blind': t.blinded },
      open: (answer) => {
        const got = answer ? t.open(answer, key) : undefined;
        // (Signed with another key: a mark this server would know again. It is thrown away. Tickets are asked for as
        // before: a viewer that stopped would be marked by that.)
        if (got) this.tickets.set(seller, [...(this.tickets.get(seller) ?? []), got]);
      },
    };
  }

  /** One segment from a seeder the creator retains, for a ticket: no money moves. */
  private async segmentByTicket(index: number, level: number, cipherSha256: string): Promise<ArrayBuffer | 'busy' | undefined> {
    let busy = false;
    const { creator, ticketKey, sellers = [] } = this.opts.retained ?? {};
    const inOrder = sellers.map((x) => ({ ...x, r: x.url === this.lastRetained ? -1 : Math.random() })).sort((a, b) => a.r - b.r);
    for (const { seller, url: seeder } of inOrder) {
      if (this.badSeeders.has(seeder) || (this.ticketRest.get(seeder) ?? 0) > Date.now()) continue;
      const mine = this.tickets.get(seller) ?? [];
      // Any of them: the newest would point to the purchase just made.
      const t = mine.splice(Math.floor(Math.random() * mine.length), 1)[0];
      if (!t) continue;
      const url = `${seeder}/${cipherSha256}`;
      const note = (ok: boolean, detail?: string, isBusy = false) => this.opts.onEvent({ type: 'mirror', index, url, ok, ...(detail && { detail }), ...(isBusy && { busy: true }), how: 'ticket' });
      const t0 = performance.now();
      try {
        const res = await fetch(url, { headers: { 'X-PPK-Ticket': ticketHeader(t, ticketKey!, creator!) }, signal: AbortSignal.timeout(this.paidLimitMs(index, level)) });
        if (!res.ok) {
          void res.body?.cancel();
          note(false, `${res.status} ${res.headers.get('X-Reason') ?? ''}`.trim(), res.status === 503);
          if (res.status === 503 || res.status === 404) busy = true;
          // The creator paid it for just this. Three times in a row, and its tickets are better asked for at another.
          // ("Not here" counts the same: it was to hold all of it. Of a stream, its newest segment may be a moment away: half.)
          const row = (this.busyRow.get(seeder) ?? 0) + (res.status === 404 && this.opts.live ? 0.5 : 1);
          this.busyRow.set(seeder, row);
          if (row >= 3) this.badSeeders.add(seeder);
          if (res.status !== 400) mine.push(t); // not taken
          this.ticketRest.set(seeder, Date.now() + (res.status === 503 ? 2_000 : res.status === 404 && this.opts.live ? 500 : 30_000)); // (a stream's newest segment may be a moment away)
          continue;
        }
        const bytes = await readSteadily(res, mostBytes(segmentAt(this.manifest, level, index)!.duration));
        if ((await sha256Hex(bytes)) !== cipherSha256) {
          this.badSeeders.add(seeder);
          note(false, 'bytes do not match the manifest hash; not used again in this viewing');
          continue;
        }
        this.lastRetained = seeder;
        this.busyRow.delete(seeder);
        note(true);
        this.fetchTimes.set(`${level}:${index}`, performance.now() - t0);
        this.ciphers.set(`${level}:${index}`, bytes);
        return bytes;
      } catch (e) {
        const times = (this.noAnswer.get(seeder) ?? 0) + 1;
        this.noAnswer.set(seeder, times);
        if (times >= 2 || e instanceof TooMuch) this.badSeeders.add(seeder);
        this.ticketRest.set(seeder, Date.now() + 30_000);
        note(false, `no segment (${(e as Error).message})${this.badSeeders.has(seeder) ? '; not used again in this viewing' : ''}`);
      }
    }
    return busy ? 'busy' : undefined;
  }

  private async purchase(index: number): Promise<ArrayBuffer> {
    if (this.stopped) throw new Error(this.stopped);
    if (this.ending) throw new ViewingEnded();
    const seg = this.manifest.segments[index];
    if (!seg) throw new Error(`no segment ${index}`);
    const emit = (state: SegmentState, detail?: string, ms?: number) => this.opts.onEvent({ type: 'segment', index, state, detail, ms });
    const fail = (reason: string): never => {
      emit('failed', reason);
      this.stop(`segment ${index}: ${reason}`);
      throw new Error(reason);
    };
    const t0 = performance.now();

    // 1. Encrypted bytes from any mirror, checked before paying.
    emit('fetching');
    // Any quality level checks the key (they share it): use one already fetched, else the current one.
    let cipher: Cipher;
    try {
      const have = this.anyCipher(index);
      const level = have?.level ?? this.level;
      cipher = { index, level, bytes: have?.bytes ?? (await this.fetchCipher(index, level)) };
    } catch (e) {
      return fail((e as Error).message);
    }

    // Left while the segment was fetched: pay for nothing more.
    if (this.ending) throw new ViewingEnded();
    // Its key came with another one's, paid for and not checked yet.
    const had = this.paidFor.get(index);
    if (had) {
      this.paidFor.delete(index);
      if (!(await this.keyMatches(had, cipher))) return fail('a key bought together with others is wrong; no more is paid');
      this.keys.set(index, had);
      emit('verified', 'already paid, with the keys before it', performance.now() - t0);
      return had;
    }
    // 2a. A sponsoring site may buy the key for us. Its key is checked exactly
    // like one we bought, so a site cannot slip us anything else.
    emit('paying');
    if (this.opts.sponsor && !this.sponsorDeclined) {
      const s = await this.opts.sponsor(index).catch((e: Error) => ({ refused: e.message }));
      if ('refused' in s) {
        this.sponsorDeclined = true;
        this.opts.onEvent({ type: 'sponsor-declined', reason: s.refused });
      } else {
        if (!(await this.keyMatches(s.key, cipher))) return fail('the sponsoring site sent a wrong key');
        this.sponsored += s.paid;
        this.commissionMsat += s.credited;
        this.keys.set(index, s.key);
        this.opts.onEvent({ type: 'ledger' });
        emit('verified', `paid by the site (${s.paid} ${this.manifest.unit})`, performance.now() - t0);
        return s.key;
      }
    }

    // 2b. HTTP 402 challenge, or release agents if the key server is unreachable (or preferred).
    const rel = this.opts.release;
    const unit = this.manifest.unit;
    /** With a minimum to start: what the first payment is, or by token the keys that are sold together. */
    const start = channelStart(this.manifest, index, this.opts.live ? seg.price : undefined);
    const bundle = start && !this.opts.live ? bundleAt(this.manifest, index) : undefined;
    // (Not when agents are preferred: they sell key by key, whatever the minimum. The key server is asked nothing before the viewer's yes.)
    if (start && !this.begun && !rel?.prefer) {
      const byChannel = !!this.opts.live && this.opts.mode !== 'channel';
      const needs = `this stream has a minimum of ${start.need} ${unit} to start, and is sold by payment channel only`;
      if (byChannel && (!this.opts.approveStart || !this.opts.channels)) return fail(needs);
      if (this.opts.approveStart) {
        if (!(await this.opts.approveStart(start.need, byChannel))) return fail(`not started: its minimum of ${start.need} ${unit} was not agreed to`);
        if (this.stopped) throw new Error(this.stopped);
        if (this.ending) throw new ViewingEnded();
        this.opts.budget = Math.max(this.opts.budget, this.spent + start.need);
      }
      if (byChannel) this.opts.mode = 'channel';
      this.begun = true;
    }
    // Channel mode, terms already known: pay straight away, no 402 round trip.
    const byChannel = this.opts.mode === 'channel' && !!this.opts.channels && !this.channelRefused;
    const ticket = this.askTicket();
    const known = this.terms;
    if (known?.channels && known.price <= seg.price && this.opts.mode === 'channel' && this.opts.channels && !this.channelRefused && !rel?.prefer && this.spent + this.channelCost(index, known.price, start) <= this.opts.budget) {
      const ref = this.opts.referral;
      const refHeaders: Record<string, string> = ref && ref.percent > 0 ? { 'X-PPK-Referrer': ref.pubkey, 'X-PPK-Commission': String(ref.percent) } : {};
      const price = known.price;
      let r: Awaited<ReturnType<NonNullable<SessionOptions['channels']>['buy']>> | undefined;
      try {
        await this.holdLive();
        if (this.ending) throw new ViewingEnded();
        r = await this.opts.channels.buy(this.manifest.keyServer, this.keyUrl(index), price, this.channelWant(index, price, start), { ...refHeaders, ...ticket.headers });
      } catch (e) {
        if (e instanceof ViewingEnded) throw e;
        this.spent += startGone(e);
        if (e instanceof ShortOfFunds && this.paidByChannel) return fail(SHORT_MIDWAY);
        if (e instanceof StartLost) return (this.spent += e.amount), fail(e.message);
        if (e instanceof ChannelRefused) this.channelRefused = e.message;
        // Key server down: with release agents, take the full path below (it routes around it); else stop, as before.
        else if (!rel) return fail(`could not pay through a channel: ${(e as Error).message}`);
        r = undefined;
      }
      if (r) {
        if (r.opened) this.opts.onEvent({ type: 'channel', capacity: r.opened.capacity });
        this.paidByChannel = true;
        this.spent += start ? r.cost : price;
        if (r.res.status === 200) return this.accept(index, r.res, price, cipher, t0, 'by channel signature', ticket.open);
        this.terms = undefined;
        return fail(`key server refused the channel payment (${r.res.status}: ${await r.res.text()})`);
      }
      this.terms = undefined;
    }
    const challenge = rel?.prefer ? undefined : await fetch(this.keyUrl(index)).catch(() => undefined);
    if (rel && (!challenge || challenge.status >= 500))
      return this.viaAgents(index, cipher, t0, rel.prefer ? 'preferred' : challenge ? `the key server answered ${challenge.status}` : 'the key server is unreachable').catch((e: Error) => fail(e.message));
    if (!challenge) return fail('the key server is unreachable');
    if (challenge.status !== 402) return fail(`expected 402, got ${challenge.status}`);
    const pr = decodePaymentRequest(challenge.headers.get('X-Cashu') ?? '');
    const asked = pr.amount?.toNumber() ?? NaN;
    if (!(asked >= 0) || asked > (start?.need ?? seg.price)) return fail(`asked ${asked} ${pr.unit}, manifest says ${start?.need ?? seg.price}`);
    // (By channel one key at a time, from the first payment.)
    const price = start && byChannel ? seg.price : asked;
    if (pr.unit !== this.manifest.unit || (pr.mints && !pr.mints.includes(this.wallet.mintUrl))) return fail('payment request for another mint or unit');
    if (this.spent + (byChannel ? this.channelCost(index, price, start) : price) > this.opts.budget) return fail(`budget of ${this.opts.budget} ${this.manifest.unit} reached`);
    this.terms = { price: start ? seg.price : price, channels: !!challenge.headers.get('X-PPK-Channels') };

    const ref = this.opts.referral;
    const refHeaders: Record<string, string> = ref && ref.percent > 0 ? { 'X-PPK-Referrer': ref.pubkey, 'X-PPK-Commission': String(ref.percent) } : {};

    // 3a. A payment channel: one signature, no mint call (one swap the first time, to open it).
    if (this.opts.mode === 'channel' && this.opts.channels && !this.channelRefused && challenge.headers.get('X-PPK-Channels')) {
      let res: Response | undefined;
      let cost = price;
      try {
        await this.holdLive();
        if (this.ending) throw new ViewingEnded();
        const r = await this.opts.channels.buy(this.manifest.keyServer, this.keyUrl(index), price, this.channelWant(index, price, start), { ...refHeaders, ...ticket.headers });
        res = r.res;
        if (start) cost = r.cost;
        if (r.opened) this.opts.onEvent({ type: 'channel', capacity: r.opened.capacity });
        this.paidByChannel = true;
      } catch (e) {
        if (e instanceof ViewingEnded) throw e;
        this.spent += startGone(e);
        if (e instanceof ShortOfFunds && this.paidByChannel) return fail(SHORT_MIDWAY);
        if (e instanceof StartLost) return (this.spent += e.amount), fail(e.message);
        // Refused for privacy (nothing spent): pay this viewing per key instead.
        if (!(e instanceof ChannelRefused)) return fail(`could not pay through a channel: ${(e as Error).message}`);
        this.channelRefused = e.message;
      }
      if (res) {
        this.spent += cost; // signed over: the key server can claim it whatever happens next
        if (res.status !== 200) return fail(`key server refused the channel payment (${res.status}: ${await res.text()})`);
        return this.accept(index, res, price, cipher, t0, 'by channel signature', ticket.open);
      }
    }

    // (Refused a channel, or none offered: a stream with a minimum has no other way, and a video's keys go in bundles, so
    // what was asked for one key by channel is not what a token pays.)
    if (start && this.opts.live) return fail(`this stream has a minimum to start and is sold by payment channel only${this.channelRefused ? `: ${this.channelRefused}` : ', and its key server offers none now'}`);
    return this.byToken(index, seg, asked, bundle, pr, challenge, cipher, t0, refHeaders, fail);
  }

  /** The key by ecash token, or with a minimum to start its whole bundle, at `price`. */
  private async byToken(index: number, seg: SegmentEntry, price: number, bundle: Bundle | undefined, pr: ReturnType<typeof decodePaymentRequest>, challenge: Response, cipher: Cipher, t0: number, refHeaders: Record<string, string>, fail: (reason: string) => never): Promise<ArrayBuffer> {
    const keys = bundle ? bundle.to - bundle.from : 1;
    if (this.spent + price > this.opts.budget) return fail(`budget of ${this.opts.budget} ${this.manifest.unit} reached`);
    const ticket = this.askTickets(keys);
    // 3b. Pay: a prepaid locked proof if the creator accepts them, else a fresh bearer token. Not for a
    // stream: a batch is prepaid for the rest of what is watched, and a stream has no rest to bound it (its
    // unused proofs, locked to the creator, would be lost: review M1). The app pays a stream by channel.
    let token: string | undefined;
    if (this.opts.mode === 'locked' && !this.opts.live && pr.nut10?.kind === 'P2PK') {
      const creatorPubkey = pr.nut10.data;
      if (this.purse && this.purse.creatorPubkey !== creatorPubkey) this.purse = undefined;
      const held = this.purse?.proofs.reduce((t, p) => t + p.amount.toNumber(), 0) ?? 0;
      /** What may still be locked: what is locked already has left the wallet. */
      const free = this.opts.budget - this.spent - held;
      // The locktime counts from the key server's clock (its Date header), not this device's.
      const now = Date.parse(challenge.headers.get('Date') ?? '') / 1000;
      if (bundle) {
        // A few proofs for each bundle, not one for each key: they go in a header. A jump to a larger one locks what is missing.
        const lacks = missingFor(this.purse, price);
        const amounts = [...lacks];
        const sum = () => amounts.reduce((x, y) => x + y, 0);
        if (sum() > free) return fail(`budget of ${this.opts.budget} ${this.manifest.unit} reached`);
        let ahead = keys;
        if (!held) for (let b = bundleAt(this.manifest, bundle.to); b && !this.keys.has(b.from) && sum() + b.price <= free; b = bundleAt(this.manifest, b.to)) amounts.push(...binary(b.price)), (ahead += b.to - b.from);
        if (amounts.length) {
          const more = await prepayLocked(this.wallet, { creatorPubkey, count: amounts.length, price: 0, amounts, lockSeconds: 3600, now });
          this.purse = this.purse ? { ...this.purse, proofs: [...this.purse.proofs, ...more.proofs] } : more;
          this.opts.onEvent({ type: 'prepaid', count: ahead, amount: sum() });
        }
        token = spendAmounts(this.purse!, price);
      } else {
        if (!this.purse?.proofs.length) {
          const affordable = Math.floor((this.opts.budget - this.spent) / Math.max(price, 1));
          const count = Math.max(1, Math.min(this.left(index), affordable));
          this.purse = await prepayLocked(this.wallet, { creatorPubkey, count, price, lockSeconds: 3600, now });
          this.opts.onEvent({ type: 'prepaid', count, amount: count * price });
        }
        token = spendFromPurse(this.purse, price);
      }
    }
    // (A locked proof cannot be taken back before its locktime: counted as spent.)
    let cost = price;
    let takeBack: (() => Promise<TakeBack>) | undefined;
    if (!token) ({ token, cost, takeBack } = await this.wallet.pay(price));
    let res: Response;
    try {
      res = await fetch(this.keyUrl(index), { headers: { 'X-Cashu': token, ...refHeaders, ...ticket.headers } });
    } catch (e) {
      // The line failed: perhaps the key server has the money, perhaps not. What it has not redeemed comes back; the rest is spent.
      this.spent += price;
      if (takeBack) await this.takeBackKeyToken(takeBack, price, cost);
      return fail(`no answer from the key server to a payment (${(e as Error).message})`);
    }
    this.spent += price;
    if (res.status !== 200) {
      if (takeBack) await this.takeBackKeyToken(takeBack, price, cost);
      return fail(`key server refused payment (${res.status}: ${await res.text()})`);
    }
    return this.accept(index, res, price, cipher, t0, undefined, ticket.open, bundle);
  }

  /**
   * Take back a token that bought no key; its price is counted as spent until
   * it is here again. Tried again at growing intervals while the page is open
   * (its proofs live only in this page). The key server is not sent the same
   * token again: that it could answer only by keeping, for a while, a list of
   * who bought what.
   */
  private async takeBackKeyToken(takeBack: () => Promise<TakeBack>, price: number, cost: number, k = 0): Promise<void> {
    const { r, underWay } = await takeBackWithin(takeBack);
    const settle = (tb: TakeBack) => this.keyTokenSettled(tb, takeBack, price, cost, k);
    if (underWay) return void underWay.then(settle); // (still at the mint: judged by its own outcome)
    settle(r);
  }
  private keyTokenSettled(tb: TakeBack, takeBack: () => Promise<TakeBack>, price: number, cost: number, k: number): void {
    if ('spent' in tb) return;
    if ('back' in tb) {
      this.spent -= Math.min(price, price - (cost - tb.back));
      return this.opts.onEvent({ type: 'ledger' });
    }
    const timer = setTimeout(() => {
      this.opts.onEvent({ type: 'at-mint' });
      void this.takeBackKeyToken(takeBack, price, cost, k + 1).catch(() => undefined);
    }, [2_000, 10_000, 30_000, 60_000, 120_000][k] ?? 30 * 60_000);
    (timer as { unref?: () => void }).unref?.();
  }

  /** Buy a key as shares from release agents, each share checked only as part of the whole (the manifest hash). */
  private async viaAgents(index: number, cipher: Cipher, t0: number, reason: string): Promise<ArrayBuffer> {
    const rel = this.opts.release!;
    const t = termsAt(rel.terms, this.wallet.mintUrl);
    if (!t || t.contentId !== this.manifest.contentId || t.unit !== this.manifest.unit) throw new Error('release terms for another video, unit or mint');
    const price = releaseKeyPrice(t);
    if (this.spent + price > this.opts.budget) throw new Error(`budget of ${this.opts.budget} ${this.manifest.unit} reached`);
    if (!this.releaseBuyer) {
      const purses = new Map<string, AgentPurse>();
      this.releaseBuyer = {
        terms: t,
        author: rel.author,
        bad: new Set(),
        purseFor: async (agent) => {
          let p = purses.get(agent.pubkey);
          if (!p || !p.creatorPart.length) {
            const remaining = this.left(index);
            const affordable = Math.floor((this.opts.budget - this.spent) / Math.max(1, price));
            const count = Math.max(1, Math.min(remaining, affordable, 20));
            // The refund locktime counts from the agent's clock, read just before (as locked proofs count from the key server's).
            // An agent that does not answer that is not prepaid: the money would be locked to it, its purse (and refund key)
            // in this page only (review-dec2 5).
            const clock = await agentClock(agent);
            if (clock === undefined) return undefined;
            purses.set(agent.pubkey, (p = await prepayAgent(this.wallet, t, agent, count, 3600, clock)));
            this.opts.onEvent({ type: 'prepaid', count, amount: count * (t.sharePrice + agent.fee) });
          }
          return p;
        },
      };
      this.opts.onEvent({ type: 'release', reason, threshold: t.threshold, agents: t.agents.length });
    }
    const got = await buyKeyFromAgents(this.releaseBuyer, index, (k) => this.keyMatches(k.slice().buffer, cipher));
    this.spent += got.paid;
    const key = got.key.slice().buffer;
    this.keys.set(index, key);
    this.opts.onEvent({ type: 'ledger' });
    this.opts.onEvent({ type: 'segment', index, state: 'verified', detail: `${got.paid} ${this.manifest.unit} as ${got.shares} shares from release agents`, ms: performance.now() - t0 });
    return key;
  }

  /** 4. Check a bought key before hls.js uses it. */
  private async accept(index: number, res: Response, price: number, cipher: Cipher, t0: number, how?: string, openTicket?: (answer: string) => void, bundle: Bundle = { from: index, to: index + 1, price }): Promise<ArrayBuffer> {
    this.commissionMsat += Number(res.headers.get('X-PPK-Commission-Credited') ?? 0);
    this.opts.onEvent({ type: 'ledger' });
    const got = await res.arrayBuffer();
    const several = bundle.to - bundle.from > 1;
    const at = (i: number) => (several ? got.slice((i - bundle.from) * 16, (i - bundle.from + 1) * 16) : got);
    const key = at(index);
    if ((several && got.byteLength !== 16 * (bundle.to - bundle.from)) || !(await this.keyMatches(key, cipher))) {
      const reason = `sold a wrong key; stopped after losing ${price} ${this.manifest.unit}`;
      this.opts.onEvent({ type: 'segment', index, state: 'failed', detail: reason });
      this.stop(`segment ${index}: ${reason}`);
      throw new Error(reason);
    }
    this.keys.set(index, key);
    for (let i = bundle.from; i < bundle.to; i++) if (!this.keys.has(i)) this.paidFor.set(i, at(i));
    openTicket?.(res.headers.get('X-PPK-Ticket') ?? '');
    this.opts.onEvent({ type: 'segment', index, state: 'verified', detail: `${price} ${this.manifest.unit}${several ? ` for keys ${bundle.from} to ${bundle.to - 1}` : ''}${how ? ` ${how}` : ''}`, ms: performance.now() - t0 });
    return key;
  }
}
