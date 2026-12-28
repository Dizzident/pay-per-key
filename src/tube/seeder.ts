import { noEndSlashes } from '../lib/end-slashes.ts';
import { existsSync } from 'node:fs';
import { pendingAtMint, refusedByMint, tokenProofs, onceMintAnswers } from '../lib/keysets.ts';
import { Resting, restMs } from '../lib/mint-manners.ts';
import { httpAuth } from '../lib/http-auth.ts';
import { fetchAllowed, mayAsk, plainAddress, saysPrivate } from './address.ts';
import { NO_CAPACITY, startCapacity, type NotTaken } from './capacity.ts';
import { createServer, type Server } from 'node:http';
import { mkdir, readFile, rm, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setMaxListeners } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { PaymentRequest, getTokenMetadata, serializeProofs, type Proof } from '@cashu/cashu-ts';
import { startChannelReceiver, type ChannelStats } from '../lib/channel-receiver.ts';
import { FromDisk, endWith } from '../lib/from-disk.ts';
import { ChannelPayer } from '../lib/channel-payer.ts';
import { fileStore, fileWalletAt } from '../lib/file-store.ts';
import { ViewerWallet } from '../lib/viewer-wallet.ts';
import { LIVE_WINDOW, liveStaleSeconds, verifyLiveEnd, verifyLiveEntry, verifyLiveStart, type LiveStart, type LiveWindow, type Signed } from '../lib/live.ts';
import { levelCount, segmentAt, verifyManifest, type SignedManifest } from '../lib/manifest.ts';
import { KIND, now, parseSeedOffer, parseStorageRequest, pubkeyOf, seedOfferEvent, storageBidEvent, storageOfferEvent, tagValue, tagValues, type NostrEvent, type RelayPool, publishWorked } from './nostr.ts';
import { loadPrice } from '../lib/market.ts';
import { readAtMost } from './backup.ts';
import { startStorage } from './storage.ts';
import { StateDb, deterministicWallet } from '../lib/state-db.ts';
import { InFlight, endConnections } from '../lib/in-flight.ts';
import { Wallet } from '@cashu/cashu-ts';
import { DemandBook } from './demand.ts';
import { attachOhttpGateway } from '../lib/ohttp-gateway.ts';
import { pinTags } from '../lib/ohttp.ts';

/** Most tokens, and most proofs, redeemed in one mint swap (mints cap a swap's inputs). */
const BATCH_TOKENS = 64;
const BATCH_PROOFS = 256;

export interface SeederOptions {
  name: string;
  /** Where fetched blobs are kept while seeding. */
  dir: string;
  port?: number;
  host?: string;
  /** Nostr key that signs this seeder's offers. */
  nostrSk: string;
  /** Serve an Oblivious HTTP gateway (RFC 9458) so viewers buy segments through a relay without showing their address. Default true. */
  ohttp?: boolean;
  /** Show everyone the exact counts in /stats (a demonstration, a test): whoever reads them often sees when, and perhaps what, somebody watches. */
  openStats?: boolean;
  /** secp256k1 key channels to this seeder are locked to. */
  channelSk: string;
  mintUrl: string;
  unit?: string;
  /** Price per encrypted segment served. */
  price: number;
  relays: RelayPool;
  /**
   * Start seeding a video once "wanted" notes within `wantWindowSec` weigh
   * this much. A note counts only with `wantPow` bits of NIP-13 work, and
   * weighs 1 at that level (more for more work, up to 4); see demand.ts.
   */
  wantThreshold?: number;
  wantWindowSec?: number;
  /** Least proof of work (bits) for a wanted note to count (default 18; 0 counts notes without work, as before D8). */
  wantPow?: number;
  /**
   * Most copies made on notes alone, not yet proven by a sale, held at once
   * (default 2). Further notes wait until one sells or is dropped, so faked
   * demand for many videos cannot fill the seeder.
   */
  maxUnproven?: number;
  /**
   * Drop a video after this long without a sale. Notes keep a video only
   * while it is selling; one copied on notes that sells nothing in this long
   * is dropped, and its threshold is raised (demand.ts).
   */
  idleSec?: number;
  /** Offers lapse after this long unless refreshed (refreshed while the video is wanted or selling). */
  offerTtlSec?: number;
  /** Upload capacity: segments served per second, past which it answers 503 busy (before any payment). */
  perSecond?: number;
  /**
   * Most it charges per segment. Between `price` (its floor) and this, the
   * price follows demand: requests per second over capacity, over the last
   * 30 s (needs perSecond). For two minutes after a change the previous
   * price is still accepted, so buyers who have not yet seen the new offer
   * are not refused.
   */
  priceCeiling?: number;
  /** Most segments sold ahead to creators at once (default 100,000; 0 sells none). */
  maxPrepaid?: number;
  /** Most videos held at once (the least recently useful one is dropped). */
  maxVideos?: number;
  checkMs?: number;
  /** Where earnings (ecash proofs) are appended. */
  earningsFile?: string;
  /**
   * Working capital: the seeder may buy a video's segments from other seeders
   * (paying them per segment, like a viewer) when the free sources are busy.
   * Its own earnings are added to this wallet, so selling funds buying.
   */
  wallet?: ViewerWallet;
  /** Most it will spend copying one video from other seeders (default: what selling it once to 2 viewers brings in). */
  maxUpstreamPerVideo?: number;
  /** Give up fetching a video after this long (default 60 s). */
  fetchTimeoutSec?: number;
  /** Copy videos that viewers flag as wanted (default true). A storage-only host sets this false. */
  seedOnDemand?: boolean;
  /**
   * Also sell storage: anyone may pay to have pieces kept here (backups),
   * checked and paid once per period. Offers are announced on the relays.
   */
  storage?: { pricePerGBMonth: number; ceilingPerGBMonth?: number; capacityBytes?: number; periodSec: number; graceSec?: number; maxBytes?: number };
  log?: (msg: string) => void;
}

interface Seeded {
  manifestSha256: string;
  title: string;
  /** cipherSha256 / manifest sha -> on-disk file. */
  blobs: Set<string>;
  bytes: number;
  since: number;
  lastUseful: number;
  sales: number;
  earned: number;
  offeredUntil: number;
  /** Copied because of notes (not seeded on request): on probation until it sells. */
  onDemand: boolean;
  lastSale: number;
  /** Paid for ahead, and not all here yet: what is there is served, the rest is fetched. */
  partial?: boolean;
  /** A live stream, followed as it is made (docs/LIVE.md): since when it is over (unix ms), once it is. */
  /** `ended`: the creator signed that it is over; `held`: the segments here, the oldest first; `follow`: follow it again. */
  live?: { over?: number; ended?: boolean; held: { sha: string; bytes: number }[]; follow: () => void };
}
/** Of a live stream, only the newest segments are kept: its viewers are near the end of it. */
const LIVE_KEEP = 60;
const LIVE_KEEP_BYTES = 512 << 20;
/** The mint was not asked: whatever went wrong came before. */
class NotSent extends Error {}
/** For a video paid for ahead: longest wait for a source to begin its answer, and for the whole of one file. */
const HEAD_MS = 5_000;
const FILE_MS = 30_000;
/** How long a stream's last segments are still served after it is over. */
const LIVE_LINGER_MS = 600_000;

export interface SeederStats extends ChannelStats {
  wantsSeen: number;
  /** Notes ignored for too little proof of work. */
  wantsIgnored: number;
  /** Copies made on notes that sold nothing (each raises that video's threshold). */
  unsoldCopies: number;
  fetched: number;
  segmentsSold: number;
  bytesServed: number;
  /** Paid to other seeders for copies. */
  spentUpstream: number;
  segmentsBought: number;
  /** Requests refused for want of payment. */
  unpaid: number;
  /** Segments sold for a fresh ecash token, redeemed at the mint before serving (included in segmentsSold). */
  tokenPayments: number;
  /** Tokens refused: another mint or unit, too little after the mint's fee, malformed, or refused by the mint (spent already). */
  tokensRefused: number;
  /** Segments served again for a token already redeemed (its answer was lost). */
  repeats: number;
  /** Segments served for tickets, against capacity bought ahead (not in segmentsSold). */
  prepaidServed: number;
  busy: number;
  earned: number;
  dropped: number;
}

/**
 * A paid seeder: anyone can run one. It watches relays for "wanted" notes
 * (viewers whose free mirrors are busy), fetches the video's encrypted
 * segments when demand passes a threshold, checks every byte against the
 * creator's signed manifest, announces an offer, and sells the segments per
 * request, over payment channels or for a fresh ecash token each (redeemed at
 * the mint before it serves). When a video stops selling, the seeder drops
 * it and its offer lapses: supply follows demand. Notes count only with
 * proof of work, and only sales keep a video (demand.ts, GAPS D8).
 *
 * It never holds a decryption key: it sells ciphertext, which is worthless
 * without the creator's key server, so seeding cannot leak or pirate a video.
 */
export async function startSeeder(o: SeederOptions) {
  const log = o.log ?? (() => {});
  /** Requests and the timer's pass in flight: close() waits for them before the db closes (lib/in-flight.ts). */
  const work = new InFlight((m) => log(`${o.name}: ${m}`));
  const unit = o.unit ?? 'sat';
  const threshold = o.wantThreshold ?? 2;
  const windowMs = (o.wantWindowSec ?? 60) * 1000;
  const idleMs = (o.idleSec ?? 120) * 1000;
  const ttl = o.offerTtlSec ?? 300;
  await mkdir(o.dir, { recursive: true });

  const ownStore = o.wallet ? undefined : await fileWalletAt(join(o.dir, 'wallet.json'), o.mintUrl);
  const vw = o.wallet ?? (await onceMintAnswers(() => ViewerWallet.open(o.mintUrl, { unit, store: ownStore }), (m) => log(`${o.name}: ${m}`)));
  const payer = await ChannelPayer.load(vw, (ownStore?.beside ?? fileStore)(join(o.dir, 'channels.json')));
  const myPubkey = pubkeyOf(o.nostrSk);
  const stats: SeederStats = {
    channelsOpened: 0,
    channelPayments: 0,
    channelSignatures: 0,
    channelsClosed: 0,
    channelsBlocked: 0,
    mintRedemptions: 0,
    rejected: 0,
    wantsSeen: 0,
    wantsIgnored: 0,
    unsoldCopies: 0,
    fetched: 0,
    segmentsSold: 0,
    prepaidServed: 0,
    bytesServed: 0,
    spentUpstream: 0,
    segmentsBought: 0,
    unpaid: 0,
    tokenPayments: 0,
    tokensRefused: 0, repeats: 0,
    busy: 0,
    earned: 0,
    dropped: 0,
  };

  const db = new StateDb(join(o.dir, 'state.db'), { groupCommitMs: 2 });
  // Channel earnings come in through a wallet with deterministic secrets, so
  // a crash between the mint's answer and saving them loses nothing.
  const dw = deterministicWallet(db);
  const collector = new Wallet(o.mintUrl, { unit, ...dw.options });
  /** Each run of this program, and the counters at its end: nothing past those was sent to the mint by it. */
  const run = randomUUID();
  const runs = db.table<Record<string, number>>('runs');
  const lastRun = db.table<string>('last-run');
  const before = lastRun.get('id');
  if (before) runs.put(before, dw.counters(), now() + 120 * 86_400);
  lastRun.put('id', run);
  await onceMintAnswers(() => collector.loadMint(), (m) => log(`${o.name}: ${m}`));
  /** Earnings are the wallet's. While it holds them in memory only (its disk is full), the mint is asked for them again: a crash before it can write them loses nothing. */
  const intoWallet = async (got: Proof[]) => {
    await vw.add(got);
    if (vw.allStored) dw.markSaved();
    else dw.notSaved();
  };
  const recovered = await dw.recover(collector, new Set()).catch(() => []); // vw.add skips proofs it already holds
  if (recovered.length) {
    await intoWallet(recovered);
    log(`${o.name}: recovered ${recovered.reduce((t, p) => t + p.amount.toNumber(), 0)} ${unit} of earnings the mint had paid but we had not saved`);
  }
  let collecting: Promise<unknown> = Promise.resolve();
  /** Earnings whose answer from the mint was lost: asked for again now and then, not only at the next start. */
  const askAgain = () =>
    (collecting = collecting
      .then(async () => {
        const found = await dw.askAgain(collector, new Set());
        if (!found.length) return;
        await intoWallet(found);
        log(`${o.name}: recovered ${found.reduce((t, p) => t + p.amount.toNumber(), 0)} ${unit} of earnings whose answer from the mint was lost`);
      })
      .catch(() => undefined));
  const receiver = startChannelReceiver({
    db,
    wallet: collector,
    mintUrl: o.mintUrl,
    unit,
    privkey: o.channelSk,
    stats,
    items: 'segments',
    log: (m) => log(`${o.name}: ${m}`),
    maxLifetime: 86_400,
    collect: async (proofs, privkey) => {
      const run = collecting.then(async () => {
        stats.mintRedemptions++;
        const at = dw.counters();
        const got = await collector.receive(proofs as never, { privkey }).catch(async (e) => {
          const found = await dw.afterFailure(collector, at, e);
          if (!found.length) throw e;
          return found;
        });
        await intoWallet(got); // earnings become working capital
        return got;
      });
      collecting = run.catch(() => undefined);
      const got = await run;
      const n = got.reduce((t, p) => t + p.amount.toNumber(), 0);
      stats.earned += n;
      if (o.earningsFile) await appendFile(o.earningsFile, JSON.stringify(serializeProofs(got)) + '\n', { mode: 0o600 });
      return n;
    },
  });

  const seeded = new Map<string, Seeded>(); // manifest sha -> video
  /** blob sha -> the manifests here that list it: anyone may sign a manifest that lists another's segments. */
  const blobOwner = new Map<string, Set<string>>();
  /** Files this program wrote, by name (written down before each is made): the folder may hold others', a mirror's say. */
  const wrote = db.table<1>('files');
  const put = async (sha: string, bytes: Uint8Array) => {
    if (!wrote.has(sha) && !existsSync(join(o.dir, sha))) wrote.put(sha, 1);
    await writeFile(join(o.dir, sha), bytes);
  };
  const own = (blob: string, manifest: string) => {
    if (!blobOwner.has(blob)) blobOwner.set(blob, new Set());
    blobOwner.get(blob)!.add(manifest);
  };
  /** This manifest lists it no more; the file goes with the last one that did. */
  const disown = async (blob: string, manifest: string) => {
    const of = blobOwner.get(blob);
    of?.delete(manifest);
    if (of?.size) return;
    blobOwner.delete(blob);
    if (!wrote.has(blob)) return;
    await rm(join(o.dir, blob), { force: true });
    wrote.delete(blob);
  };
  const demandBook = new DemandBook({ threshold, windowMs, minPow: o.wantPow ?? 18 });
  const wantSources = new Map<string, { sources: Set<string>; at: number }>(); // manifest sha -> where notes said to fetch it
  const fetching = new Set<string>();
  let base = '';
  let windowStart = 0;
  let inWindow = 0;
  /** Paid requests per second over the last 30 s (served and turned away): demand. */
  const demand = new Map<number, number>();
  /**
   * `prepaid`: for a ticket, against capacity a creator bought ahead. While
   * any is owed, up to 30% of each second is kept back from other buyers, so that what
   * was paid for is there when it is asked for.
   */
  const limit = (prepaid = false) => {
    // (In step with what is owed, a minute's worth keeping back all of the 30%: one segment owed reserves next to nothing.)
    const share = prepaid || !capacity ? 0 : 0.3 * Math.min(1, capacity.owed() / (o.perSecond! * 60));
    return Math.max(1, Math.floor(o.perSecond! * (1 - share)));
  };
  const overCapacity = (prepaid = false) => {
    if (!o.perSecond) return false;
    const t = Math.floor(Date.now() / 1000);
    demand.set(t, (demand.get(t) ?? 0) + 1);
    if (t !== windowStart) [windowStart, inWindow] = [t, 0];
    if (inWindow >= limit(prepaid)) return true;
    inWindow++;
    return false;
  };
  /**
   * What tokens have bought lately: a hash of the token, and the segment. The
   * answer may be lost on its way, and the viewer cannot take a redeemed token
   * back, so the same token buys the same segment again: twice at most (it is
   * not a pass to hand around), for five minutes, in memory only.
   */
  const bought = new Map<string, { sha: string; left: number; until: number }>();
  const tokenHash = (token: string) => sha256(new TextEncoder().encode(token));
  /** Tokens being redeemed now: the same one sent again meanwhile (its first request broke off) waits for the outcome. */
  const redeeming = new Map<string, Promise<unknown>>();
  const repeatOf = (token: string, sha: string) => {
    const b = bought.get(tokenHash(token));
    if (!b || b.sha !== sha || b.left < 1 || Date.now() > b.until) return false;
    b.left--;
    return true;
  };
  const remember = (token: string, sha: string) => {
    for (const [k, b] of bought) if (Date.now() > b.until || bought.size >= 10_000) bought.delete(k); else break; // (oldest first)
    bought.set(tokenHash(token), { sha, left: 2, until: Date.now() + 300_000 });
  };
  /** Its capacity for this second is used up (asked by a free check, which does not count against it). */
  const busyNow = () => !!o.perSecond && Math.floor(Date.now() / 1000) === windowStart && inWindow >= limit();
  /** Price per segment now; it moves with demand (see priceCeiling). */
  let price = o.price;
  /** The price before the last change, accepted until `until` (ms). */
  let previous = { price: o.price, until: 0 };
  function repriceForDemand() {
    if (!o.perSecond || !o.priceCeiling || o.priceCeiling <= o.price) return false;
    const t = Math.floor(Date.now() / 1000);
    let n = 0;
    for (const [s, c] of demand) {
      if (t - s >= 30) demand.delete(s);
      else n += c;
    }
    const next = loadPrice(o.price, o.priceCeiling, n / (o.perSecond * 30));
    if (next === price) return false;
    log(`${o.name}: demand is ${(n / (o.perSecond * 30)).toFixed(2)}× capacity: price ${price} → ${next} ${unit} per segment`);
    previous = { price, until: Date.now() + 120_000 };
    price = next;
    return true;
  }

  const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

  /**
   * Tokens waiting for the mint: redeemed together in one swap as soon as the
   * swap before is done, so a seeder is not held to one token per mint round
   * trip. The mint already sees this seeder redeem each of them; together it
   * learns nothing more.
   */
  type Waiting = { proofs: Proof[]; done: (worth: number) => void; fail: (e: unknown) => void; /** Swapped alone, and told the counters it begins at. */ begin?: (at: Record<string, number>) => void };
  const waiting: Waiting[] = [];

  /** Take one token's proofs in at the mint; what they are worth to us (the mint's fee off, as for that token alone). */
  function redeem(proofs: Proof[], begin?: Waiting['begin']): Promise<number> {
    const p = new Promise<number>((done, fail) => waiting.push({ proofs, done, fail, begin }));
    collecting = collecting.then(redeemWaiting).catch(() => undefined);
    return p;
  }

  async function redeemWaiting() {
    const batch: Waiting[] = [];
    const secrets = new Set<string>();
    let n = 0;
    for (let i = 0; i < waiting.length; ) {
      const w = waiting[i]!;
      // A proof twice in one swap fails the swap: the same token sent twice at once waits for the next one.
      if (batch.length && (w.begin || batch[0]!.begin || batch.length >= BATCH_TOKENS || n + w.proofs.length > BATCH_PROOFS || w.proofs.some((x) => secrets.has(x.secret)))) {
        i++;
        continue;
      }
      waiting.splice(i, 1);
      batch.push(w);
      n += w.proofs.length;
      for (const x of w.proofs) secrets.add(x.secret);
    }
    if (!batch.length) return;
    try {
      await swapIn(batch);
    } catch (e) {
      // The mint refused the swap, so it took none of them in: one is bad (spent already, ...). Each on its own, so
      // that a bad token (or one in use elsewhere) costs the others nothing but time. Any other failure is the mint's, and theirs all alike.
      if (batch.length === 1 || !(refusedByMint(e) || pendingAtMint(e))) return void batch.forEach((w) => w.fail(e));
      for (const w of batch) await swapIn([w]).catch(w.fail);
    }
  }

  async function swapIn(batch: Waiting[]) {
    const rest = restMs(o.mintUrl);
    if (rest) throw new NotSent(new Resting(rest).message);
    stats.mintRedemptions++;
    let got: Proof[];
    const at = dw.counters();
    // (With a number for each keyset it may use, and no other: later ones are not this swap's.)
    batch[0]!.begin?.(Object.fromEntries(collector.keyChain.getKeysets().filter((k) => k.isActive && k.unit === unit).map((k) => [k.id, at[k.id] ?? 0])));
    try {
      got = await collector.receive(batch.flatMap((w) => w.proofs));
    } catch (e) {
      if (JSON.stringify(dw.counters()) === JSON.stringify(at)) throw new NotSent((e as Error).message);
      // Refused by the mint (spent already, ...): nothing came in. Anything else: the swap may have gone through.
      // Only this swap's outputs (from the counters before it): an older swap's would not be these tokens' payment.
      const found = await dw.afterFailure(collector, at, e);
      if (!found.length) throw e;
      got = found;
    }
    await intoWallet(got); // earnings become working capital
    if (o.earningsFile) await appendFile(o.earningsFile, JSON.stringify(serializeProofs(got)) + '\n', { mode: 0o600 });
    // Split over the tokens: each at its worth alone; what the shared fee saved goes with the first.
    let extra = got.reduce((t, p) => t + p.amount.toNumber(), 0);
    const worth = batch.map((w) => w.proofs.reduce((t, p) => t + p.amount.toNumber(), 0) - collector.getFeesForProofs(w.proofs).toNumber());
    for (const w of worth) extra -= w;
    batch.forEach((w, i) => w.done(worth[i]! + (i === 0 ? extra : 0)));
  }

  /**
   * A segment paid with a fresh ecash token (`X-Cashu`, NUT-24 style), as the
   * key server takes them in `online` mode: at our mint and unit, worth the
   * price after the mint's fee for taking it in (or the price before a change,
   * within its grace period), and redeemed at the mint before anything is
   * served, so a token spent already (a replay, the same token sent twice at
   * once, a double spend) is refused by the mint. It goes in through the same
   * deterministic wallet as channel earnings: a crash between the mint's
   * answer and saving loses nothing, and an answer lost on the way (a
   * timeout, a dropped connection, on a mint without NUT-19 retries) is
   * checked by asking the mint for this swap's outputs (NUT-09 restore)
   * before the token is refused: the viewer could no longer take it back.
   * Nothing of the token is written down: no list of tokens or proofs seen, no
   * log line; only the counts in `stats`, and in memory, for five minutes, a
   * hash of it, so that a lost answer can be asked for again (`bought`).
   */
  async function takeToken(token: string, exact?: number, begin?: Waiting['begin']): Promise<{ charge: number } | NotTaken> {
    const refuse = (error: string, unsure = false, notSent = false): NotTaken => (stats.tokensRefused++, { error, ...(unsure && { unsure }), ...(notSent && { notSent }) });
    let proofs: Proof[];
    let fee: number;
    try {
      const meta = getTokenMetadata(token);
      if (noEndSlashes(meta.mint) !== noEndSlashes(o.mintUrl)) return refuse(`token from another mint (this seeder takes ${o.mintUrl})`);
      if ((meta.unit ?? 'sat') !== unit) return refuse(`token in another unit (this seeder takes ${unit})`);
      proofs = await tokenProofs(collector, token);
      fee = collector.getFeesForProofs(proofs).toNumber();
    } catch {
      return refuse('malformed token');
    }
    const net = proofs.reduce((t, p) => t + p.amount.toNumber(), 0) - fee;
    // Paid at the price it last saw advertised, within the grace period after a change (as for channels).
    const charge = exact !== undefined ? (net >= exact ? exact : undefined) : net >= price ? price : Date.now() < previous.until && net >= previous.price ? previous.price : undefined;
    if (charge === undefined) return refuse(exact !== undefined ? `insufficient: ${exact} ${unit} after the mint's fee of ${fee}` : `insufficient: ${price} ${unit} per segment after the mint's fee of ${fee} for taking the token in`);
    let worth: number;
    try {
      worth = await redeem(proofs, begin);
    } catch (e) {
      return refuse(`payment rejected: ${(e as Error).message}`, !refusedByMint(e), e instanceof NotSent);
    }
    stats.earned += worth;
    if (exact === undefined) stats.tokenPayments++;
    return { charge };
  }

  /**
   * Did the mint carry out the swap that began at these counters? Its first
   * output is then signed. (Outputs are numbered, each number on disk before
   * the mint sees it and used once; if the run that made the mark used none
   * from there on, there was no swap.)
   */
  async function swapWent(mark: string): Promise<boolean> {
    const { at, by } = JSON.parse(mark) as { at: Record<string, number>; by: string };
    const until = by === run ? dw.counters() : (runs.get(by) ?? {});
    for (const [keysetId, n] of Object.entries(until)) {
      const from = at[keysetId];
      if (from !== undefined && n > from && (await collector.restore(from, 1, { keysetId })).proofs.length) return true;
    }
    return false;
  }

  /** Other seeders' live offers for a video, cheapest first. */
  async function upstreamOffers(manifestSha: string) {
    const res = await o.relays.query([{ kinds: [KIND.seedOffer], '#d': [manifestSha] }], 2000);
    return res.events
      .map((e) => parseSeedOffer(e))
      .filter((x): x is NonNullable<typeof x> => !!x && x.seller !== myPubkey && x.unit === unit && x.mint === o.mintUrl)
      .sort((a, b) => a.price - b.price);
  }

  type Sources = string[] | (() => string[]);
  /** How often each source of a video paid for ahead has failed since it last gave something. */
  const failing = new Map<string, Map<string, number>>();
  const failures = (manifest: string) => {
    if (!failing.has(manifest)) failing.set(manifest, new Map());
    return failing.get(manifest)!;
  };
  /** Our own network is one machine: then, and only then, are private addresses asked. */
  const local = () => saysPrivate(base);
  const allowed = async (urls: string[]) => {
    const ok = await Promise.all(urls.map((u) => mayAsk(u, local())));
    return urls.filter((_, i) => ok[i]);
  };

  /** The most taken from a source, which may be anyone's (a note names it): a manifest is a few KB an hour of video, a segment a few MB. */
  const MAX_MANIFEST = 8 << 20;
  const MAX_SEGMENT = 64 << 20;

  /**
   * Get a blob by hash: from the free sources (through their replication
   * lane), else bought from another seeder. Retries with backoff until the
   * deadline; checks the bytes either way. `ordered`: buyers named the
   * sources (asked for anew at each round: another buyer may bring better
   * ones). Those do not send this seeder on to other addresses, and have a
   * short time each; one that failed is asked after the others.
   */
  async function fetchBlob(sha: string, from: Sources, ctx: { deadline: number; budget: { left: number }; manifestSha: string; segments: number; ordered?: boolean }, ext = ''): Promise<Uint8Array> {
    const tooLong = new Set<string>();
    const failed = ctx.ordered ? failures(ctx.manifestSha) : new Map<string, number>();
    for (let round = 0; Date.now() < ctx.deadline && !work.stopping; round++) {
      const free = (typeof from === 'function' ? from() : from).filter((s) => !tooLong.has(s)).sort((a, b) => (failed.get(a) ?? 0) - (failed.get(b) ?? 0));
      for (const s of free) {
        const left = ctx.deadline - Date.now();
        if (left <= 0) break;
        const stop = new AbortController();
        const whole = setTimeout(() => stop.abort(), ctx.ordered ? Math.min(left, FILE_MS * 2 ** Math.min(3, failed.get(s) ?? 0)) : left);
        const head = ctx.ordered ? setTimeout(() => stop.abort(), Math.min(HEAD_MS, Math.max(500, left / 3))) : undefined;
        try {
          const res = await fetchAllowed(`${s.replace(/\/$/, '')}/${sha}${ext}`, { headers: { 'X-PPK-Replicate': '1' }, signal: AbortSignal.any([stop.signal, following.signal]) }, async (u) => !ctx.ordered && plainAddress(new URL(u).origin) && (await mayAsk(u, local())));
          clearTimeout(head);
          const bytes = res.ok ? await readAtMost(res, ext ? MAX_MANIFEST : MAX_SEGMENT) : undefined;
          if (bytes && sha256(bytes) === sha) {
            failed.delete(s);
            return bytes;
          }
          if (res.ok) log(`${o.name}: ${s} ${bytes ? 'served wrong bytes' : `sent more than a ${ext ? 'manifest' : 'segment'} can be`} for ${sha.slice(0, 8)}; ignored`);
          if (res.ok && !bytes) tooLong.add(s);
          else if (!res.ok) void res.body?.cancel();
        } catch {
          /* try the next source */
        } finally {
          clearTimeout(whole);
          clearTimeout(head);
        }
        failed.set(s, (failed.get(s) ?? 0) + 1);
      }
      // A manifest that someone paid for: after two rounds, tried again later (copyOrdered).
      if (ctx.ordered && ext && round >= 1) break;
      // The free sources are busy: buy it from a seeder that already has it.
      for (const up of ext || ctx.budget.left <= 0 ? [] : await upstreamOffers(ctx.manifestSha)) {
        if (up.price > ctx.budget.left || up.price > vw.balance + payer.lockedRemaining || !(await mayAsk(up.url, local()))) continue;
        try {
          const { res } = await payer.buy(up.url, `${up.url}/${sha}`, up.price, { capacity: up.price * ctx.segments, lifetime: 3600 });
          if (!res.ok) continue;
          ctx.budget.left -= up.price;
          stats.spentUpstream += up.price;
          stats.segmentsBought++;
          const bytes = await readAtMost(res, MAX_SEGMENT);
          if (bytes && sha256(bytes) === sha) return bytes;
          log(`${o.name}: seeder ${up.url} sold wrong bytes for ${sha.slice(0, 8)} (lost ${up.price} ${unit})`);
        } catch (e) {
          log(`${o.name}: could not buy from ${up.url}: ${(e as Error).message}`);
        }
      }
      await new Promise((r) => setTimeout(r, Math.min(4000, 300 * 2 ** Math.min(round, 4)) * (0.5 + Math.random()))); // back off, with jitter
    }
    throw new Error(work.stopping ? 'shutting down' : `no source served ${sha.slice(0, 8)} in time`);
  }

  /** The seeder's OHTTP gateway keys, pinned in its signed offers: viewers encrypt to these and no others (GAPS V1). */
  /** Aborted at close: live streams are followed no more, and no source of a copy is waited for. */
  const following = new AbortController();
  setMaxListeners(0, following.signal);
  let gateway: Awaited<ReturnType<typeof attachOhttpGateway>> | undefined;
  const ohttpTags = async () => (gateway ? pinTags(base, await gateway.pins()) : []);

  async function publishOffer(v: Seeded, until: number) {
    v.offeredUntil = until;
    await publishWorked(o.relays, seedOfferEvent({ name: o.name, manifestSha256: v.manifestSha256, url: base, price, unit, mint: o.mintUrl, expires: until }, o.nostrSk, await ohttpTags()), o.nostrSk);
  }

  /** Held now, and may go for another: not paid for ahead, and, where it is to go for an order, not selling either. */
  const evictable = (forOrder: boolean) => [...seeded.values()].filter((v) => !capacity.holds(v.manifestSha256) && !(forOrder && Date.now() - v.lastSale < idleMs));
  async function makeRoom(forOrder = false) {
    while (seeded.size >= (o.maxVideos ?? 20)) {
      const oldest = evictable(forOrder).sort((a, b) => a.lastUseful - b.lastUseful)[0];
      if (!oldest) throw new Error('every video held was paid for ahead');
      await drop(oldest, 'making room');
    }
  }

  /** Hold a live stream: only for a creator that paid ahead. Followed in the background until it is over. */
  async function seedLive(sha: string, raw: Uint8Array, signed: Signed<LiveStart>, sources: Sources) {
    const check = verifyLiveStart(signed);
    if (!check.ok) throw new Error(`start record rejected: ${check.reason}`);
    if (check.value.unit !== unit) throw new Error(`stream priced in ${check.value.unit}, this seeder sells in ${unit}`);
    // (Anyone can sign a start record: what it names is asked under the same rules as an order's sources.)
    if (!plainAddress(check.value.keyServer) || !(await mayAsk(check.value.keyServer, local()))) throw new Error('no key server to follow');
    if (!capacity.holds(sha)) throw new Error('a live stream is held only when paid for ahead');
    await makeRoom(true);
    const follow = () => {
      if (v.live!.ended) return;
      v.live!.over = undefined;
      void work.track(followLive(v, check.value, () => capacity.videos().find((x) => x.manifest === sha)?.sources ?? (typeof sources === 'function' ? sources() : sources))).catch((e: Error) => log(`${o.name}: "${v.title}": ${e.message}`)).finally(() => void (v.live!.over ??= Date.now()));
    };
    const v: Seeded = { manifestSha256: sha, title: check.value.title, blobs: new Set([sha]), bytes: raw.length, since: Date.now(), lastUseful: Date.now(), sales: 0, earned: 0, offeredUntil: 0, onDemand: false, lastSale: 0, live: { held: [], follow } };
    await put(sha, raw);
    seeded.set(sha, v);
    own(sha, sha);
    log(`${o.name}: following "${v.title}", live`);
    follow();
  }

  /**
   * Copy each segment as the creator shows its entry, every entry checked
   * against the start record; the oldest go. A creator that is offline for a
   * while is asked again, less and less often, for as long as segments are
   * owed; only its signed end, or that nothing is owed any more, ends it.
   */
  async function followLive(v: Seeded, start: LiveStart, sources: Sources) {
    const { held } = v.live!;
    let next: number | undefined;
    let total = Infinity;
    let newest = Date.now();
    const going = () => !work.stopping && seeded.get(v.manifestSha256) === v;
    let complained = false;
    while (going() && (next ?? 0) < total) {
      const quiet = Date.now() - newest;
      if (quiet > 3000 * liveStaleSeconds(start)) {
        if (!capacity.holds(v.manifestSha256) || total !== Infinity) return void log(`${o.name}: "${v.title}" stopped without ${total === Infinity ? 'saying so' : 'its last segments'}`);
        if (!complained) log(`${o.name}: "${v.title}" shows nothing new; asked again now and then`);
        complained = true;
      } else complained = false;
      const began = Date.now();
      let w: LiveWindow | undefined;
      try {
        const res = await fetch(`${start.keyServer.replace(/\/$/, '')}/live/${start.streamId}${next === undefined ? '' : `?from=${next}`}`, { redirect: 'error', signal: AbortSignal.any([following.signal, AbortSignal.timeout(10_000)]) });
        const bytes = res.ok ? await readAtMost(res, 1 << 20) : undefined;
        w = bytes && (JSON.parse(new TextDecoder().decode(bytes)) as LiveWindow);
      } catch {
        // no answer this time: asked again below
      }
      for (const e of (Array.isArray(w?.entries) ? w.entries : []).slice(0, LIVE_WINDOW)) {
        const ok = verifyLiveEntry(e, start);
        if (!ok.ok) {
          log(`${o.name}: "${v.title}": entry rejected: ${ok.reason}`);
          break;
        }
        if (next !== undefined && ok.value.index < next) continue;
        if (!going()) return;
        next = ok.value.index + 1;
        newest = Date.now();
        const sha = ok.value.cipherSha256;
        if (v.blobs.has(sha)) continue;
        // A segment that cannot be had in time is left out: viewers of it go elsewhere, and the next one matters more.
        const bytes = await fetchBlob(sha, sources, { deadline: Date.now() + Math.max(5000, start.segmentSeconds * 2000), budget: { left: 0 }, manifestSha: v.manifestSha256, segments: 0, ordered: true }).catch(() => undefined);
        if (!bytes) continue;
        if (!going()) return;
        await put(sha, bytes);
        own(sha, v.manifestSha256);
        v.blobs.add(sha);
        v.bytes += bytes.length;
        held.push({ sha, bytes: bytes.length });
        if (held.length === 1) await publishOffer(v, now() + ttl);
        while (held.length > LIVE_KEEP || (held.length > 1 && v.bytes > LIVE_KEEP_BYTES)) {
          const old = held.shift()!;
          v.blobs.delete(old.sha);
          v.bytes -= old.bytes;
          await disown(old.sha, v.manifestSha256);
        }
      }
      if (w?.end) {
        const end = verifyLiveEnd(w.end, start);
        if (end.ok) (total = end.value.segments), (v.live!.ended = true);
        else log(`${o.name}: "${v.title}": end record rejected: ${end.reason}`);
      }
      // (Always a pause: a key server that keeps saying there is more is not asked without end.)
      const rest = total !== Infinity && newest >= began ? 500 : Math.max(500, Math.min(1000, start.segmentSeconds * 250), Math.min(300_000, (Date.now() - newest) / 20));
      await sleep(Math.max(100, rest - (Date.now() - began)), undefined, { signal: following.signal }).catch(() => undefined);
    }
    if (going()) log(`${o.name}: "${v.title}" is over`);
  }

  /** A file of ours from before (another try, a restart), if it is whole. */
  const onDisk = async (sha: string): Promise<Uint8Array | undefined> => {
    const b = await readFile(join(o.dir, sha)).catch(() => undefined);
    return b && sha256(b) === sha ? b : undefined;
  };

  /** `freeOnly`: buy no segment from other seeders for it. Whoever asked for the copy could be the one selling. `begin`: waited for once its manifest is here. */
  async function seed(manifestSha: string, sources: Sources, onDemand = false, freeOnly = false, begin?: () => Promise<void>) {
    if ((seeded.has(manifestSha) && !seeded.get(manifestSha)!.partial) || fetching.has(manifestSha)) return;
    fetching.add(manifestSha);
    try {
      if (onDemand && Array.isArray(sources)) sources = await allowed(sources); // (named by notes, which are anyone's)
      const limit = (o.fetchTimeoutSec ?? 60) * 1000;
      let deadline = Date.now() + limit;
      const manifestCtx = { deadline: Date.now() + (2 * limit) / 3, budget: { left: 0 }, manifestSha, segments: 0, ordered: freeOnly };
      let raw = await onDisk(manifestSha);
      try {
        raw ??= await fetchBlob(manifestSha, sources, manifestCtx, '.json');
      } catch {
        // Seeders serve the manifest free: ask them too.
        raw = await fetchBlob(manifestSha, await allowed((await upstreamOffers(manifestSha)).slice(0, 8).map((u) => u.url)), { ...manifestCtx, deadline }, '.json');
      }
      if (begin) {
        await begin();
        deadline = Date.now() + limit;
      }
      const signed = JSON.parse(new TextDecoder().decode(raw)) as SignedManifest;
      if ((signed as unknown as Signed<LiveStart>).body?.type === 'live-start') return await seedLive(manifestSha, raw, signed as unknown as Signed<LiveStart>, sources);
      const check = verifyManifest(signed);
      if (!check.ok) throw new Error(`manifest rejected: ${check.reason}`);
      const m = check.manifest;
      if (m.unit !== unit) throw new Error(`video priced in ${m.unit}, this seeder sells in ${unit}`);
      let v = seeded.get(manifestSha);
      if (!v) {
        await makeRoom(freeOnly);
        v = { manifestSha256: manifestSha, title: m.title, blobs: new Set([manifestSha]), bytes: raw.length, since: Date.now(), lastUseful: Date.now(), sales: 0, earned: 0, offeredUntil: 0, onDemand, lastSale: 0, partial: true };
        await put(manifestSha, raw);
        // Like torrent pieces: sell each segment as soon as we have it (viewers
        // ask for a segment we lack get a 404 and try the next source).
        seeded.set(manifestSha, v);
        own(manifestSha, manifestSha);
      }
      // Every quality level (a viewer may be on any), the main one first.
      const all = Array.from({ length: levelCount(m) }, (_, l) => m.segments.map((_, i) => segmentAt(m, l, i)!)).flat();
      const price = all.length * o.price;
      const allowance = freeOnly ? 0 : (o.maxUpstreamPerVideo ?? 2 * price);
      const ctx = { deadline, budget: { left: allowance }, manifestSha, segments: all.length, ordered: freeOnly };
      for (const s of all) {
        if (v.blobs.has(s.cipherSha256)) continue;
        const here = await onDisk(s.cipherSha256);
        const bytes = here ?? (await fetchBlob(s.cipherSha256, sources, ctx));
        if (!seeded.has(manifestSha)) return; // dropped meanwhile
        if (!here) await put(s.cipherSha256, bytes);
        v.blobs.add(s.cipherSha256);
        own(s.cipherSha256, manifestSha);
        v.bytes += bytes.length;
        if (v.blobs.size === 2) await publishOffer(v, now() + ttl); // first segment in: start selling
      }
      stats.fetched++;
      v.partial = undefined;
      v.lastUseful = Math.max(v.lastUseful, Date.now()); // probation (idleSec to make a sale) starts with the whole copy
      const bought = allowance - ctx.budget.left;
      log(`${o.name}: now seeding "${m.title}" (${m.segments.length} segments, ${(v.bytes / 1024).toFixed(0)} KiB, checked against the signed manifest${bought ? `; paid ${bought} ${unit} to other seeders for the copy` : ''}) at ${o.price} ${unit} per segment`);
      void payer.settle().catch(() => undefined); // close our channels upstream: pays those seeders, returns our change
    } catch (e) {
      const v = seeded.get(manifestSha);
      // Paid for ahead: what is here stays, and the next try goes on from it (a long video takes longer than one try).
      if (v && freeOnly && v.blobs.size > 1 && capacity.holds(manifestSha)) return void log(`${o.name}: "${v.title}": ${v.blobs.size - 1} segments copied so far`);
      if (v) await drop(v, 'incomplete copy', true);
      log(`${o.name}: could not seed ${manifestSha.slice(0, 8)}: ${(e as Error).message}`);
    } finally {
      fetching.delete(manifestSha);
    }
  }

  /**
   * Copies of videos paid for ahead and not here (a new order, a restart, a
   * copy that failed): two at a time, however many orders there are, each for
   * a minute at a time. One that got something done goes on in its next turn;
   * one that got nothing is tried again after ever longer, up to a day: its
   * sources are addresses the buyer chose.
   */
  const ordered = { now: 0, looking: 0, queue: [] as string[], turn: new Map<string, number>(), failed: new Map<string, { times: number; until: number }>() };
  function copyOrdered() {
    const all = capacity.videos();
    for (const m of [ordered.failed, ordered.turn, failing]) for (const k of m.keys()) if (!all.some((x) => x.manifest === k)) m.delete(k);
    // (Whoever waited longest first; of those that never had a turn, the one most is owed of.)
    for (const x of all.sort((a, b) => (ordered.turn.get(a.manifest) ?? 0) - (ordered.turn.get(b.manifest) ?? 0))) {
      // (Whether anyone has it at all is quickly found: eight are looked for at once.)
      if (work.stopping || ordered.now >= 2 || ordered.now + ordered.looking >= 8) return;
      const f = ordered.failed.get(x.manifest);
      const had = seeded.get(x.manifest);
      if ((had && !had.partial) || fetching.has(x.manifest) || (f && f.until > Date.now())) continue;
      let here = !!had;
      if (here) ordered.now++;
      else ordered.looking++;
      ordered.turn.set(x.manifest, Date.now());
      const sources = () => capacity.videos().find((y) => y.manifest === x.manifest)?.sources ?? [];
      const [askedOf, held] = [sources().length, had?.blobs.size ?? 0];
      void work.track(
        seed(x.manifest, sources, false, true, async () => {
          if (here) return;
          here = true;
          // (First come, first served; and one of the eight until it has its turn, since it has its manifest in memory.)
          ordered.queue.push(x.manifest);
          while ((ordered.now >= 2 || ordered.queue[0] !== x.manifest) && !work.stopping) await sleep(50);
          ordered.queue.splice(ordered.queue.indexOf(x.manifest), 1);
          ordered.looking--;
          ordered.now++;
        }).finally(() => {
          if (here) ordered.now--;
          else ordered.looking--;
          const got = seeded.get(x.manifest);
          if ((got && (!got.partial || got.blobs.size > held)) || sources().length > askedOf) ordered.failed.delete(x.manifest);
          else ordered.failed.set(x.manifest, { times: (f?.times ?? 0) + 1, until: Date.now() + Math.min(86_400_000, 10_000 * 4 ** (f?.times ?? 0)) });
          copyOrdered();
        }),
      );
    }
  }

  /** Capacity creators bought ahead (capacity.ts). */
  const capacity = startCapacity({
    db, sk: o.nostrSk, unit, url: () => base, price: () => (Date.now() < previous.until ? Math.min(price, previous.price) : price), maxOwed: o.maxPrepaid ?? 100_000,
    room: (sha, owed) => {
      if (seeded.has(sha)) return seeded.get(sha)!.live?.ended ? 'this stream is over' : undefined;
      // (Of those paid for and not here, one that no source had, three times within a minute or so, holds no place.)
      const taken = new Set([...seeded.keys(), ...[...owed].filter((x) => (ordered.failed.get(x)?.times ?? 0) < 3)]).size;
      return taken - evictable(true).length < (o.maxVideos ?? 20) ? undefined : 'no room for another video';
    },
    take: async (token, amount, begin) => {
      const got = await takeToken(token, amount, (at) => begin(JSON.stringify({ at, by: run })));
      return 'error' in got ? got : undefined;
    },
    took: swapWent,
    hold: (sha) => {
      ordered.failed.delete(sha); // whoever paid now does not wait for the failures of others
      const v = seeded.get(sha);
      if (v?.live?.over) v.live.follow();
      copyOrdered();
    },
    log: (m) => log(`${o.name}: ${m}`),
  });

  async function drop(v: Seeded, why: string, failed = false) {
    seeded.delete(v.manifestSha256);
    for (const b of v.blobs) await disown(b, v.manifestSha256);
    stats.dropped++;
    if (v.onDemand && v.sales === 0 && !failed) {
      // Our own evidence says the notes were wrong: raise the bar for this video.
      stats.unsoldCopies++;
      demandBook.unsold(v.manifestSha256);
    }
    // Replace the offer with one that has already lapsed.
    await publishOffer(v, now() - 1).catch(() => undefined);
    log(`${o.name}: dropped "${v.title}" (${why}); earned ${v.earned} ${unit} from ${v.sales} segments`);
  }

  function onWant(ev: NostrEvent) {
    const sha = tagValue(ev, 'x');
    if (!sha || !/^[0-9a-f]{64}$/.test(sha)) return;
    if (Number(tagValue(ev, 'expiration') ?? Infinity) < now()) return;
    stats.wantsSeen++;
    const weight = demandBook.weigh(ev);
    if (weight === 0) {
      stats.wantsIgnored++; // no or too little proof of work: free to make, so it says nothing
      return;
    }
    const v = seeded.get(sha);
    if (v) {
      // Notes keep a video only while it sells: our own sales are the evidence.
      if (Date.now() - v.lastSale < idleMs) v.lastUseful = Date.now();
      return;
    }
    const src = wantSources.get(sha) ?? { sources: new Set<string>(), at: 0 };
    src.at = Date.now();
    for (const r of tagValues(ev, 'r')) if (/^https?:\/\//.test(r) && src.sources.size < 8) src.sources.add(r);
    wantSources.set(sha, src);
    const { total, needed } = demandBook.add(sha, ev, weight);
    if (total < needed || fetching.has(sha)) return;
    const unproven = new Set([...[...seeded.values()].filter((x) => x.onDemand && x.sales === 0).map((x) => x.manifestSha256), ...fetching]).size;
    if (unproven >= (o.maxUnproven ?? 2)) return void log(`${o.name}: ${sha.slice(0, 8)} is wanted, but ${unproven} copies made on notes have not sold yet: waiting`);
    const strikes = demandBook.strikesOf(sha);
    log(`${o.name}: notes with proof of work wanting ${sha.slice(0, 8)} weigh ${total} (needs ${needed}${strikes ? `, raised after ${strikes} unsold cop${strikes === 1 ? 'y' : 'ies'}` : ''}) and its free mirrors are busy: fetching it`);
    void work.track(seed(sha, [...src.sources], true)).catch((e: Error) => log(`${o.name}: ${e.message}`));
  }
  const unsubscribe = o.seedOnDemand === false ? () => undefined : o.relays.subscribe([{ kinds: [KIND.want], since: now() - 5 }], onWant);

  const storage = o.storage
    ? await startStorage({
        ...o.storage, dir: join(o.dir, 'storage'), unit, mintUrl: o.mintUrl, pubkey: myPubkey, pay: (h, p, item, price) => receiver.pay(h, p, item, price), log: (m) => log(`${o.name}: ${m}`),
        // Endowment periods are claimed into the seeder's wallet, like channel earnings.
        endowment: { wallet: collector, deposit: (proofs) => vw.add(proofs) },
      })
    : undefined;
  let lastStorageOffer = 0;
  let announcedPrice = 0;
  /** Re-announced every 10 minutes, or as soon as the list price moves by a tenth. */
  const announceStorage = async () => {
    if (!o.storage || !storage) return;
    const p = storage.listPrice();
    if (Date.now() - lastStorageOffer < 600_000 && Math.abs(p - announcedPrice) < announcedPrice * 0.1) return;
    lastStorageOffer = Date.now();
    announcedPrice = p;
    const maxBytes = o.storage.maxBytes ?? 512 * 1024 * 1024;
    await publishWorked(o.relays, storageOfferEvent({ name: o.name, url: base, pricePerGBMonth: p, unit, mint: o.mintUrl, periodSec: o.storage.periodSec, maxBytes }, o.nostrSk, await ohttpTags()), o.nostrSk).catch(() => undefined);
  };
  // Requests for bids: quote for one piece, as the price would be with it stored.
  const stopBids = storage
    ? o.relays.subscribe([{ kinds: [KIND.storageRequest], since: now() - 5 }], (ev) => {
        const r = parseStorageRequest(ev);
        if (!r || r.mint !== o.mintUrl || r.unit !== unit || r.respondBy < now()) return;
        const quote = storage.quote(r.pieceBytes, r.maxPricePerGBMonth);
        if (quote === undefined) return;
        const validUntil = now() + 600;
        const bid = storageBidEvent({ name: o.name, url: base, pricePerGBMonth: quote, unit, mint: o.mintUrl, periodSec: o.storage!.periodSec, maxBytes: r.pieceBytes, request: r.id, validUntil }, r.requester, o.nostrSk);
        storage.registerBid(bid.id, quote, r.pieceBytes, validUntil);
        void o.relays.publish(bid).catch(() => undefined);
      })
    : () => undefined;

  // Channels to other seeders that an earlier run left open, or whose close failed: tried now, and once an hour while nothing is copied.
  let settledAt = 0;
  async function tick() {
    if (dw.unsure()) void askAgain();
    if (!fetching.size && Date.now() - settledAt > 3_600_000 && payer.list().length) {
      settledAt = Date.now();
      void payer.settle().catch(() => undefined);
    }
    await storage?.tick();
    void announceStorage();
    if (repriceForDemand()) for (const v of seeded.values()) await publishOffer(v, now() + ttl).catch(() => undefined);
    for (const v of [...seeded.values()]) {
      if (fetching.has(v.manifestSha256)) continue; // still copying (it has its own deadline)
      // Paid for again after nothing was owed for a while: followed again, until its creator says that it is over.
      if (v.live?.over && !v.live.ended && capacity.holds(v.manifestSha256)) v.live.follow();
      if (v.live?.over && Date.now() - v.live.over > LIVE_LINGER_MS) {
        capacity.release(v.manifestSha256);
        await drop(v, 'the stream is over');
        continue;
      }
      if (Date.now() - v.lastUseful > idleMs && !capacity.holds(v.manifestSha256)) await drop(v, v.sales ? `no sales for ${Math.round(idleMs / 1000)} s` : `wanted, but nobody bought a segment in ${Math.round(idleMs / 1000)} s`);
      else if (v.offeredUntil - now() < ttl / 2) await publishOffer(v, now() + ttl).catch(() => undefined);
    }
    // Paid for ahead and not here (a restart, or a copy that failed): fetched again.
    copyOrdered();
    db.prune();
    demandBook.prune();
    for (const [sha, w] of wantSources) if (Date.now() - w.at > windowMs) wantSources.delete(sha);
  }
  /**
   * Files of videos held in an earlier run: those paid for ahead are taken up
   * again from here (seed()); of the others nothing knows any more. Only
   * files with a name such as this program gives them, and only before
   * anything new is written.
   */
  async function sweep() {
    const keep = new Set<string>();
    for (const { manifest } of capacity.videos()) {
      keep.add(manifest);
      try {
        const m = JSON.parse(await readFile(join(o.dir, manifest), 'utf8')) as SignedManifest;
        const ok = verifyManifest(m);
        if (ok.ok) for (let l = 0; l < levelCount(ok.manifest); l++) ok.manifest.segments.forEach((_, i) => keep.add(segmentAt(ok.manifest, l, i)!.cipherSha256));
      } catch {
        // not here yet, or a stream (its segments are fetched anew: the old ones are over)
      }
    }
    for (const f of wrote.keys()) if (!keep.has(f)) await rm(join(o.dir, f), { force: true }), wrote.delete(f);
  }
  await sweep().catch((e: Error) => log(`${o.name}: old files could not be removed: ${e.message}`));

  const timer = setInterval(work.job('housekeeping', tick), o.checkMs ?? 5_000);
  timer.unref();

  const server: Server = createServer(work.serve(async (req, res) => {
    const headers: Record<string, string> = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'X-PPK-Channel, X-Cashu, X-PPK-Ticket, X-PPK-Bid, Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
      'Access-Control-Expose-Headers': 'X-Reason, X-PPK-Channels, X-PPK-Price, X-Cashu',
    };
    // Nothing leaves before the state it depends on is on disk (group commit, src/lib/state-db.ts).
    const send = async (status: number, body: string | Uint8Array | FromDisk, h: Record<string, string> = {}) => {
      await db.durable();
      await endWith(res, status, { ...headers, ...(status >= 400 && typeof body === 'string' ? { 'X-Reason': body.slice(0, 200) } : {}), ...h }, body);
    };
    try {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (req.method === 'OPTIONS') return send(204, '');
      if (path.startsWith('/channel/') && (await receiver.route(req, path, send))) return;
      if (path.startsWith('/storage/') && storage && (await storage.route(req, path, send))) return;
      if (path === '/capacity' || path.startsWith('/capacity/')) return await capacity.route(req, path, new URL(req.url ?? '/', 'http://x').searchParams, send);
      if (path === '/stats') {
        // Read often, exact counts would say when a video is watched, and by the size of what was served, which. Only for whoever runs this seeder.
        const auth = o.openStats ? undefined : httpAuth(req.headers.authorization, 'GET', path, (origin) => origin === new URL(base).origin);
        const open = o.openStats || (typeof auth === 'object' && auth.pubkey === myPubkey);
        // (Nothing here says which video sold: read often, it would show when one is watched.)
        const videos = [...seeded.values()].map((v) => ({ manifestSha256: v.manifestSha256, title: v.title, bytes: v.bytes }));
        return send(200, JSON.stringify({ name: o.name, pubkey: myPubkey, price, unit, ...(open && { ...stats, held: vw.balance }), videos, storage: storage && { ...(open && storage.stats), listPrice: storage.listPrice(), capacityBytes: storage.capacity } }), { 'Content-Type': 'application/json' });
      }
      const m = /^\/([0-9a-f]{64})(\.[a-z0-9]+)?$/.exec(path);
      if (req.method === 'GET' && m) {
        const sha = m[1]!;
        const owners = [...(blobOwner.get(sha) ?? [])].filter((x) => seeded.get(x)?.blobs.has(sha));
        const v = owners.length ? seeded.get(owners[0]!) : undefined;
        if (!v) return send(404, 'not seeding this (yet)');
        const file = await FromDisk.open(join(o.dir, sha));
        if (!file) throw new Error('cannot read it now');
        let taken = false;
        const take = () => ((taken = true), file);
        try {
          // The manifest is free (it is small and lets the viewer check everything else).
          if (sha === v.manifestSha256) return send(200, take(), { 'Content-Type': 'application/json' });
          const ticket = req.headers['x-ppk-ticket'];
          if (typeof ticket === 'string') {
            // Paid for by the creator, ahead. (The same ticket gets the same segment again if its answer was lost.)
            if (!repeatOf(ticket, sha)) {
              // What is plainly no good takes nobody's place in this second.
              const no = capacity.refuse(ticket);
              if (no) return send(400, no);
              if (overCapacity(true)) return (stats.busy++, send(503, 'busy: over upload capacity'));
              const bad = capacity.spend(owners, ticket);
              if (bad) return send(bad === NO_CAPACITY ? 409 : 400, bad); // (409: the ticket is still good elsewhere)
              remember(ticket, sha);
              stats.prepaidServed++;
            }
            stats.bytesServed += file.length;
            for (const x of owners) seeded.get(x)!.lastUseful = Date.now();
            return send(200, take(), { 'Content-Type': 'video/mp2t' });
          }
          const header = req.headers['x-ppk-channel'];
          const cashu = req.headers['x-cashu'];
          const token = typeof header !== 'string' && typeof cashu === 'string' && cashu ? cashu : undefined;
          if (token) await redeeming.get(tokenHash(token));
          // Paid for already, its answer lost: owed, busy or not (it counts against the capacity all the same).
          const repeat = !!token && repeatOf(token, sha);
          if ((typeof header === 'string' || token) && overCapacity() && !repeat) {
            // Refused before the payment is looked at: the payer takes it back (a token is not redeemed).
            stats.busy++;
            return send(503, 'busy: over upload capacity');
          }
          if (typeof header !== 'string' && !token) {
            // The free check: busy says so (it counts nothing against the capacity), so no payment is made in vain.
            if (busyNow()) {
              stats.busy++;
              return send(503, 'busy: over upload capacity');
            }
            stats.unpaid++;
            // What to pay: a channel payment, or a fresh token for the price (a NUT-18 request, as the key server's).
            const request = new PaymentRequest(undefined, undefined, price, unit, [o.mintUrl], undefined, true);
            return send(402, `payment required: ${price} ${unit} per segment, by payment channel or a fresh ecash token`, { 'X-Cashu': request.toEncodedCreqA(), 'X-PPK-Channels': '/channel/info', 'X-PPK-Price': `${price} ${unit}` });
          }
          let charge = price;
          let retry = repeat;
          if (repeat) stats.repeats++;
          else if (token) {
            const h = tokenHash(token);
            const taking = takeToken(token).then((took) => ('error' in took || remember(token, sha), took));
            if (!redeeming.has(h)) redeeming.set(h, taking.catch(() => undefined).finally(() => redeeming.delete(h)));
            const took = await taking;
            if ('error' in took) return send(400, took.error);
            charge = took.charge;
          } else {
            let paid = await receiver.pay(header as string, path, sha, charge);
            if (paid.error?.startsWith('balance must cover') && Date.now() < previous.until && previous.price < price) {
              charge = previous.price; // paid at the price it last saw advertised
              paid = await receiver.pay(header as string, path, sha, charge);
            }
            if (paid.error !== undefined) return send(400, paid.error);
            retry = paid.retry;
          }
          stats.bytesServed += file.length;
          // An exact retry of the latest channel payment, or of a token's (its answer was lost), gets the bytes again, and is not a sale.
          if (!retry) {
            stats.segmentsSold++;
            v.sales++;
            v.earned += charge;
            v.lastUseful = v.lastSale = Date.now();
          }
          return send(200, take(), { 'Content-Type': 'video/mp2t' });
        } finally {
          if (!taken) await file.close();
        }
      }
      if (path === '/') return send(200, `${o.name}: paid seeder (${price} ${unit} per segment)\n`, { 'Content-Type': 'text/plain' });
      return send(404, 'not found');
    } catch (e) {
      return send(500, (e as Error).message);
    }
  }));
  await new Promise<void>((r) => server.listen(o.port ?? 0, o.host ?? '127.0.0.1', r));
  base = `http://${o.host ?? '127.0.0.1'}:${(server.address() as { port: number }).port}`;
  if (o.ohttp !== false) gateway = await attachOhttpGateway(server, { keyFile: join(o.dir, 'ohttp-gateway.key') });
  log(`${o.name}: on ${base}${o.seedOnDemand === false ? '' : `, seeding videos in demand at ${o.price} ${unit} per segment`}${o.storage ? `, storing pieces at ${o.storage.pricePerGBMonth} ${unit} per GB-month (at least 1 per ${o.storage.periodSec} s period)` : ''}`);
  await announceStorage();

  return {
    url: base,
    pubkey: myPubkey,
    /** Spendable balance (earnings plus working capital). */
    get balance() {
      return vw.balance;
    },
    stats,
    storage,
    seeding: () => [...seeded.values()].map((v) => ({ manifestSha256: v.manifestSha256, title: v.title, sales: v.sales, earned: v.earned })),
    /** Seed a video now, without waiting for demand (e.g. a creator paying to pre-seed). */
    seed: (...x: Parameters<typeof seed>) => work.track(seed(...x)),
    /** Run the housekeeping pass now (drop idle videos, refresh offers). */
    tick: () => work.track(tick()),
    /** Close every channel (to us and from us) and return the spendable balance. */
    cashOut: async () => {
      await receiver.closeAll();
      await payer.settle().catch(() => undefined);
      return vw.balance;
    },
    /** Take nothing new; wait for what is in flight (requests, closes, the timer's pass); then close the db. */
    close: async () => {
      work.stop();
      following.abort();
      unsubscribe();
      stopBids();
      clearInterval(timer);
      const listening = new Promise<void>((r) => server.close(() => r()));
      await work.drain();
      await receiver.stop();
      await work.drain();
      await collecting;
      await vw.idle();
      db.close();
      ownStore?.close();
      await endConnections(server, listening);
    },
  };
}
