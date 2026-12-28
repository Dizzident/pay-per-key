import { mintIsAway, newKeysets, tokenProofs } from './keysets.ts';
import { signBlinded, ticketSecret } from './tickets.ts';
import { startChat } from '../tube/chat.ts';
import { AUTH_WINDOW, authHeader, httpAuth } from './http-auth.ts';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { appendFile, mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { MintOperationError, P2PKBuilder, PaymentRequest, Wallet, deserializeProofs, getDecodedToken, getTokenMetadata, serializeProofs, type Proof, RateLimitError } from '@cashu/cashu-ts';
import { acceptLockedProofs, lockExpiry, secpPublicKey } from './locked.ts';
import { jsonAtMost } from './read-limit.ts';
import { sha256Hex } from './iso.ts';
import { readBytes, startChannelReceiver } from './channel-receiver.ts';
import { parsePaymentHeader } from './channel-wire.ts';
import { readRecord } from './file-store.ts';
import { StateDb } from './state-db.ts';
import { restMs } from './mint-manners.ts';
import { onceMintAnswers } from './keysets.ts';
import { MintPurse, tablesOf, type PurseMoveResult } from './mint-purse.ts';
import { noEndSlashes } from './end-slashes.ts';
import { normalizeMint } from './multi-mint.ts';
import { attachOhttpGateway } from './ohttp-gateway.ts';
import { InFlight, endConnections } from './in-flight.ts';
import { Readable } from 'node:stream';
import type { SignedManifest } from './manifest.ts';
import { bundleAt, channelStart } from './min-buy.ts';
import { LIVE_TAIL, LIVE_WINDOW, liveManifest, type LiveStart, type LiveWindow, type Signed } from './live.ts';

export interface KeyServerOptions {
  /** Root written by the packager (`<out>`), containing public/ and private/. */
  outDir: string;
  /** The mint this creator accepts ecash from (the primary one: named first, and used where only one can be). */
  mintUrl: string;
  /** With several mints: how long one must not answer, while another does, until it is taken for gone (ms, default a day). It is not offered then, and the first is not waited for at the start. */
  mintGoneMs?: number;
  /** How often mints that do not answer are looked at again (ms, default 60,000). */
  awayCheckMs?: number;
  /**
   * Further mints accepted (GAPS P6): tokens, locked proofs and channels at
   * any of them are taken, and each mint's ecash is kept and reported
   * separately (balances()).
   */
  mints?: string[];
  /**
   * The most to hold at any one mint (redeemed plus locked proofs not yet
   * redeemed). A payment that would pass it is refused and the viewer is
   * pointed at the other mints (they are listed first in the 402); new
   * channels there are refused too. With `overflow: 'move'` the excess is
   * also moved to the mint with the most room, over Lightning.
   */
  maxPerMint?: number;
  overflow?: 'refuse' | 'move';
  /** Smallest move worth its Lightning fee (default 10). */
  minMove?: number;
  /** How often to ask the mints about moves still in flight (default 30 s). */
  settleMovesMs?: number;
  unit?: string;
  port?: number;
  host?: string;
  /** Where received proofs (the creator's earnings) are appended. */
  earningsFile?: string;
  /**
   * Accept proofs P2PK-locked to this key offline and redeem them in batches
   * (Phase 2). Without it, every token is redeemed at the mint before the key
   * is released.
   */
  /** Give each key's buyer a blind-signed delivery ticket (lib/tickets.ts); the videos' ticket keys come from this secret (hex). */
  ticketSk?: string;
  locked?: { privkey: string; /** Lock keys of before a rotation: payments locked to them are still redeemed. */ retired?: string[]; minLockSeconds?: number; batchSize?: number; flushMs?: number };
  /**
   * Accept payment channels (docs/CHANNELS.md): the viewer locks funds once,
   * then pays each key with a signature; the mint sees one swap to open and one
   * to close, however many keys are bought. Uses the `locked` key as the
   * channel's receiver key unless `privkey` is given.
   */
  channels?: {
    privkey?: string;
    minLifetime?: number;
    maxLifetime?: number;
    maxCapacity?: number;
    /** Close a channel this long before its expiry (after that the viewer could take it all back). */
    closeMarginSec?: number;
    /** A full channel (every key of it sold) with no payment for this long may be closed early to raise cash for a commission payout (audit S6: only full ones). */
    idleSec?: number;
    /**
     * Sweep our part of each closed channel later, at its own random moment this many seconds after the close
     * (uniform; one channel per swap, one at a time): see ChannelReceiverOptions.sweepDelaySec. Default 10 minutes to
     * 12 hours. [0, 0] sweeps at once, as before 2026-12-23 (the mint then sees how many keys each viewer bought).
     */
    sweepDelaySec?: [min: number, max: number];
    checkMs?: number;
    /** See ChannelReceiverOptions: detecting a payer who blocks the close (ordinary channels). */
    maxUnverifiedIncrease?: number;
    checkOutputsMs?: number;
    /** Close at this balance: ordinary channels only, unless `capRerandomized`. */
    closeAbove?: number;
    capRerandomized?: boolean;
    /** Refuse ordinary channels: rerandomized only (needs a mint with NUT-03 PR #463). Default false. */
    requireRerandomized?: boolean;
    /**
     * A watchtower that closes our channels before they expire if this key
     * server is down (src/tube/watchtower.ts). Its fee for each channel is
     * paid from the purse; with no float, the channel is not watched until
     * there is (tried again at each round).
     */
    watchtower?: { url: string; accountSk: string; everyMs?: number; leadSec?: number; /** Upload a channel only once idle this long (default 60 s), or near its deadline: the tower never sees the pace. */ idleSec?: number; nearSec?: number };
  };
  /**
   * Where money-bearing state survives restarts: channels, accepted locked
   * proofs not yet redeemed, used proof secrets, the purse, commission owed.
   * Default `<outDir>/private/state.db`; ':memory:' keeps nothing.
   */
  stateFile?: string;
  /** Commit state every this many ms, one disk flush for all payments in between (responses wait for it). Default 2. */
  groupCommitMs?: number;
  /**
   * Release agents holding shares of this creator's keys (lib/release.ts): what
   * they took for us (locked to our `locked` key and theirs, with their
   * signature) is collected and redeemed this often.
   */
  releaseAgents?: { urls: () => string[]; everyMs?: number };
  /**
   * Commission credited to a referrer (a site or a curator) becomes visible,
   * and claimable, only at the next multiple of this many seconds (default an
   * hour). Without it, a referrer polling `GET /referrals/<pubkey>` would see
   * each paid key as it was bought: when someone watched, through it, to the
   * second. The commission has to reveal how much was earned, not when.
   * 0 shows credits at once.
   */
  referralEpochSec?: number;
  /**
   * Serve an Oblivious HTTP gateway (RFC 9458) at /.well-known/ohttp-gateway,
   * so viewers can buy keys through a relay without this server seeing their
   * address (lib/ohttp-gateway.ts). Default true; its key is kept in
   * `<outDir>/private/ohttp-gateway.key`.
   */
  ohttp?: boolean;
  /** TEST ONLY: fail right after the mint answers a redemption, before saving (a crash at the worst moment). */
  crashAfterMintOnce?: boolean;
  /** TEST ONLY: the mint carries the next swap out, and its answer is lost. */
  loseAnswerOnce?: boolean;
  /** Addresses it is reached by, besides its own and those its videos name (for sites' commission claims). */
  publicUrls?: string[];
  /** TEST ONLY: serve a wrong key for segments >= this index, to exercise the viewer's defences. */
  cheatFromSegment?: number;
  log?: (msg: string) => void;
}

export interface KeyServerStats {
  /** Collected from release agents (after mint fees). */
  releaseCollected: number;
  keysSold: number;
  /** Net amount actually redeemed at the mint (after mint fees). */
  earned: number;
  rejected: number;
  /** Number of mint swaps the key server made (each one counts against mint rate limits). */
  mintRedemptions: number;
  /** Locked proofs accepted offline and not yet redeemed. */
  pendingLocked: number;
  /** Referral commission credited to sites (millisats) and paid out to them (sats). */
  commissionCreditedMsat: number;
  commissionPaid: number;
  /** Payment channels opened, paid through (one signature each, no mint call) and closed. */
  channelsOpened: number;
  channelPayments: number;
  /** Schnorr signatures checked for channel payments (fewer than payments when viewers sign ahead). */
  channelSignatures: number;
  channelsClosed: number;
  channelsBlocked: number;
  /** Moves between mints (melt at one, mint at another) and what they cost. */
  mintMoves: number;
  moveFees: number;
}

/**
 * A creator's per-video referral terms, written by the publisher next to the
 * keys: the most a referring site may take (percent of each payment), and
 * optionally which sites (Nostr pubkeys) may. Missing file: no commission.
 */
export interface ContentTerms {
  commission?: { max: number; sites?: string[] };
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'X-Cashu, X-PPK-Channel, X-PPK-Referrer, X-PPK-Commission, X-PPK-Blind, Authorization, Content-Type',
  // (Date: a viewer's locked proofs count their locktime from it, not from the viewer's clock.)
  'Access-Control-Expose-Headers': 'X-Cashu, X-PPK-Channels, X-PPK-Commission-Credited, X-PPK-Ticket, Date',
};


/**
 * The creator's only online component. It never sees who the viewer is: it
 * receives a bearer ecash token in the `X-Cashu` header (NUT-24), redeems it at
 * the mint (which makes double-spends fail), and returns a 16-byte AES key.
 */
export async function startKeyServer(opts: KeyServerOptions): Promise<{ server: Server; url: string; stats: KeyServerStats; purse: () => number; balances: () => Record<string, { balance: number; pending: number }>; moveBetweenMints: (from: string, to: string, amount: number, opts?: { invoiceDescription?: string; waitMs?: number }) => Promise<PurseMoveResult>; rebalance: () => Promise<PurseMoveResult[]>; settleMoves: () => Promise<PurseMoveResult[]>; flush: () => Promise<void>; collectRelease: () => Promise<void>; closeExpiringChannels: () => Promise<void>; pendingSweeps: () => { channelId: string; due: number; amount: number }[]; checkChannelOutputs: () => Promise<void>; uploadToTower: () => Promise<void>; close: () => Promise<void> }> {
  const unit = opts.unit ?? 'sat';
  const log = opts.log ?? (() => {});
  const stateFile = opts.stateFile ?? join(opts.outDir, 'private', 'state.db');
  if (stateFile !== ':memory:') await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
  const db = new StateDb(stateFile, { groupCommitMs: opts.groupCommitMs ?? 2 });
  /**
   * One key server per state db (audit RS3): it keeps channel usage, its
   * purses and its claim chains in memory, so a second one on the same db
   * could pay what the first already paid. The lease is taken before
   * anything is read; a second key server is refused while this one runs.
   * In this process, one that no longer listens (stopped, or a crash
   * simulated in a test) counts as gone.
   */
  let httpServer: Server | undefined;
  let halt = () => {};
  let lease: Awaited<ReturnType<StateDb['takeLease']>> | undefined;
  if (stateFile !== ':memory:')
    try {
      lease = await db.takeLease('key-server', {
        alive: () => !httpServer || httpServer.listening,
        onLost: () => halt(),
      });
    } catch (e) {
      db.close();
      throw e;
    }
  /**
   * What the start has set going so far, undone if it fails (audit L1): a
   * start that throws after taking the lease (its mint unreachable, its
   * port taken) stops what it started, lets the lease go and closes the db,
   * so the next start on this db is not refused for the life of the process.
   */
  const started: (() => unknown)[] = [];
  try {
    db.prune();
    /**
     * Everything in flight (requests, timers' jobs, background work), so
     * close() can refuse new work and wait for all of it before the db closes:
     * a key server shutting down mid-write must not lose money that reached
     * the mint but not the db (test/shutdown.test.ts).
     */
    const work = new InFlight(log);
    started.push(() => work.stop());
    let crashOnce = opts.crashAfterMintOnce ?? false;
    let loseOnce = opts.loseAnswerOnce ?? false;
    const stats: KeyServerStats = { releaseCollected: 0, keysSold: 0, earned: 0, rejected: 0, mintRedemptions: 0, pendingLocked: 0, commissionCreditedMsat: 0, commissionPaid: 0, channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintMoves: 0, moveFees: 0 };
    // One purse per accepted mint (mint-purse.ts): each keeps its own ecash,
    // locked proofs and deterministic secrets. The first is the primary, with
    // the table names a single-mint key server always used.
    const hooks = {
      log,
      stats,
      onRedeemed: opts.earningsFile ? (received: Proof[]) => appendFile(opts.earningsFile!, JSON.stringify(serializeProofs(received)) + '\n', { mode: 0o600 }) : undefined,
      crashNow: () => (crashOnce ? !(crashOnce = false) : false),
      answerLost: () => (loseOnce ? !(loseOnce = false) : false),
    };
    const mintUrls = [...new Set([opts.mintUrl, ...(opts.mints ?? [])].map(normalizeMint))];
    const purses: MintPurse[] = [];
    /** Is there a mint at this address, that does more than show its /v1/info? (One that asks us to wait is; the page of whoever has the address now is not.) */
    const answers = async (url: string) => {
      if (restMs(url)) return true;
      try {
        const res = await fetch(`${url}/v1/keysets`, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) return void res.body?.cancel(), res.status === 429;
        return Array.isArray((await jsonAtMost<{ keysets?: unknown }>(res)).keysets);
      } catch {
        return false;
      }
    };
    /**
     * What is known of each mint, by its address (which one is named first may change at any start). `plain`: the tables
     * without a prefix are its (of the one a key server with a single mint had; the others' have one). `since`: it has
     * not answered since then. `answered`: it once did.
     */
    const mintsT = db.table<{ plain?: true; since?: number; answered?: true }>('mints');
    const note = (url: string, n: { plain?: true; since?: number; answered?: true }) => mintsT.put(url, { ...mintsT.get(url), ...n });
    const firstUrl = mintUrls[0]!;
    if (!mintsT.size()) {
      // (Before 2026-12-27 the first mint's were kept without its address.)
      const old = db.table<number>('first-mint');
      if (old.size()) note(firstUrl, { ...(old.has('answered') && { answered: true }), ...(old.has('since') && { since: old.get('since') }) });
    }
    let plainOf = mintsT.all().find(([, n]) => n.plain)?.[0] ?? db.table<{ record: { params: { mint: string } } }>('spilman-channels').all().map(([, r]) => normalizeMint(r.record.params.mint))[0];
    if (plainOf) note(plainOf, { plain: true });
    /** Are the tables without a prefix this mint's? Not on record in a db from before: told by the keysets of what is in them. */
    async function isPlain(url: string, noWait: boolean): Promise<boolean> {
      if (plainOf === undefined) {
        const ids = new Set(['purse', 'locked-queue'].flatMap((t) => deserializeProofs(db.table<string>(t).all().map(([, v]) => v)).map((p) => p.id)));
        let its = url === firstUrl;
        if (ids.size) {
          const w = new Wallet(url, { unit });
          await (noWait ? w.loadMint() : onceMintAnswers(() => w.loadMint(), log));
          its = (await w.keyChain.getKeysets()).some((k) => ids.has(k.id));
          if (!its && url === firstUrl) log(`error: ${db.path} holds ecash of another mint than ${url}: it is kept, and taken once that mint is named here too`);
        }
        if (its) note((plainOf ??= url), { plain: true });
      }
      return plainOf === url;
    }
    const openAt = async (url: string, noWait: boolean) => {
      const p = await MintPurse.open(db, url, { unit, primary: await isPlain(url, noWait), hooks, noWait });
      if (!mintsT.get(url)?.answered) note(url, { answered: true });
      return p;
    };
    /** Mints that are not named any more, with something of ours left: it is redeemed, and channels are closed there; nothing new is taken. */
    const holds = (url: string) => {
      const its = plainOf === url ? db : tablesOf(db, url);
      return ['purse', 'locked-queue', 'spilman-channels'].some((t) => its.table(t).size() > 0) || db.table<{ from: string; to: string; state: string }>('moves').all().some(([, m]) => (m.from === url || m.to === url) && m.state !== 'done' && m.state !== 'failed');
    };
    const leftAt = [...new Set([...mintsT.keys(), ...db.table<string>('channel-mint').all().map(([, url]) => normalizeMint(url))])].filter((url) => !mintUrls.includes(url) && holds(url));
    for (const url of leftAt) log(`the mint ${url} is not named any more: what is still there for us is taken in, and nothing new`);
    const everyMint = [...mintUrls, ...leftAt];

    /** Of several mints, those (not the first) that do not answer yet: a mint may be gone for good, and is not waited for. */
    const away = new Set<string>();
    const openIfThere = async (url: string, there: boolean) => {
      const p = there && (await openAt(url, true).catch((e) => {
        if (!mintIsAway(e)) throw e;
      }));
      if (p) away.delete(url);
      else if (!away.has(url) && url !== firstUrl) (away.add(url), log(`error: the mint ${url} does not answer: its money is not taken until it does`));
      return p || undefined;
    };
    /**
     * With several mints, one that has not answered for a day while another one did (else it may be our own line) counts
     * as gone. It is offered to nobody then, as payments locked to us are taken before it is asked. What it holds stays
     * in its tables, for when it answers again. `since` is kept in the db: a restart does not begin the day anew.
     */
    const goneMs = opts.mintGoneMs ?? 86_400_000;
    const awayCheckMs = opts.awayCheckMs ?? 60_000;
    const gone = new Set<string>();
    const isOpen = (url: string) => purses.some((p) => p.url === url);
    /** Which mints answer? And is one to be taken for gone, or for back? */
    async function look(): Promise<Map<string, boolean>> {
      const there = new Map(await Promise.all(everyMint.map(async (url) => [url, await answers(url)] as const)));
      for (const url of mintUrls) {
        const { since, ...rest } = mintsT.get(url) ?? {};
        const name = `the ${url === firstUrl ? 'first ' : ''}mint ${url}`;
        if (there.get(url)) {
          if (since !== undefined) mintsT.put(url, rest);
          if (gone.delete(url)) log(`${name} answers again: its money is taken as before`);
        } else if (mintUrls.some((u) => there.get(u))) {
          if (since === undefined) {
            note(url, { since: Date.now() });
            if (isOpen(url) || url === firstUrl) log(`error: ${name} does not answer: if it still does not in ${Math.round(goneMs / 3_600_000)} hours, its money is not taken any more until it does`);
          } else if (!gone.has(url) && Date.now() - since >= goneMs) {
            gone.add(url);
            log(`error: ${name} has not answered since ${new Date(since).toISOString()}: its money is not taken until it does (what it holds for us is kept)`);
          }
        }
      }
      return there;
    }
    // The first is waited for, a day at most. (One that never answered here, and refuses: the address or the unit is wrong, and somebody is to be told.)
    let there = new Map<string, boolean>();
    if (mintUrls.length === 1) purses.push(await openAt(firstUrl, false));
    else
      for (let i = 0; ; i++) {
        there = await look();
        const p = await openIfThere(firstUrl, there.get(firstUrl)! || !mintsT.get(firstUrl)?.answered);
        if (p) purses.push(p);
        if (p || gone.has(firstUrl)) break;
        if (i % 60 === 0) log(`waiting for the first mint, ${firstUrl}`);
        await new Promise((r) => setTimeout(r, Math.min(awayCheckMs, 1000 * 1.5 ** Math.min(i, 12))));
      }
    for (const p of await Promise.all(everyMint.slice(1).map(async (url) => openIfThere(url, there.get(url) ?? (await answers(url)))))) if (p) purses.push(p);
    /** Is this mint's money taken now? */
    const taken = (p: MintPurse) => mintUrls.includes(p.url) && !gone.has(p.url);
    const isFirst = (p: MintPurse) => p.url === firstUrl;
    /** The mint for whoever names none. */
    const mainPurse = () => purses.filter(taken).sort((a, b) => Number(isFirst(b)) - Number(isFirst(a)))[0];
    const purseAt = (mint: string) => purses.find((p) => p.url === normalizeMint(mint));
    const seenT = db.table<1>('locked-seen');
    /** Commission owed per referring site (by Nostr pubkey), and the last payout (locked to the site, so safe to show again). */
    const referrals = db.table<{ owedMsat: number; paid: number; lastPayout?: string; payouts?: string[]; pendingMsat?: number; epoch?: number }>('referrals');
    const epochSec = opts.referralEpochSec ?? 3600;
    const epochNow = () => (epochSec > 0 ? Math.floor(Date.now() / 1000 / epochSec) : 0);
    /** A referrer's record with credits from finished epochs moved into what it can see and claim. */
    const referralNow = (pubkey: string) => {
      const r = referrals.get(pubkey) ?? { owedMsat: 0, paid: 0 };
      if (r.pendingMsat && (r.epoch ?? 0) < epochNow()) {
        r.owedMsat += r.pendingMsat;
        r.pendingMsat = 0;
        referrals.put(pubkey, r);
      }
      return r;
    };
    /** Credit a referring site (millisats), in the current epoch. */
    const creditReferrer = (referrer: string, msat: number) => {
      const r = referralNow(referrer);
      if (epochSec > 0) {
        r.pendingMsat = (r.pendingMsat ?? 0) + msat;
        r.epoch = epochNow();
      } else r.owedMsat += msat;
      referrals.put(referrer, r);
      stats.commissionCreditedMsat += msat;
    };
    /**
     * The site that referred each channel's viewer, and its percent: a close
     * that keeps more than the keys sold (a viewing cut short gives the rest
     * of its channel away, maybe after the page is gone) credits the site its
     * share of that too. Written from the channel's first paid key, and held
     * only while every paid key on the channel allows it (audit S2): the
     * lowest percent seen; 0 (no share) once a key names another site or
     * none, or comes from a video whose terms exclude this site. Kept until
     * the close, and used only by a close the payer asked for (audit S6).
     */
    const channelReferral = db.table<{ referrer: string; percent: number }>('channel-referral');
    /** Auth events already accepted (by id), kept until they are too old to be accepted anyway: each is good for one claim. */
    const authSeen = db.table<1>('auth-seen');
    const lockedPubkey = opts.locked ? secpPublicKey(opts.locked.privkey) : undefined;
    /** Secrets of locked proofs already accepted, kept until their lock expires (after that they are refused anyway). */
    const seen = {
      has: (secret: string) => seenT.has(secret),
      add: (secret: string) => seenT.put(secret, 1, lockExpiry(secret) + 86_400),
    };
    const pendingCount = () => purses.reduce((t, p) => t + p.pendingCount, 0);
    stats.pendingLocked = pendingCount();
    for (const p of purses)
      if (p.balance || p.pendingCount) log(`restored from ${db.path}: ${p.balance} ${unit} in the purse at ${p.url}, ${p.pendingCount} locked proofs to redeem there`);
    if (referrals.size()) log(`restored commission owed to ${referrals.size()} sites`);
    // Moves between mints left in flight (by a crash, or a slow Lightning payment): finished as the mints settle them.
    let settling: Promise<PurseMoveResult[]> | undefined;
    const settleMoves = () =>
      (settling ??= MintPurse.resumeMoves(purses)
        .catch(() => [] as PurseMoveResult[])
        .finally(() => (settling = undefined)));
    await settleMoves();
    const movesTimer = everyMint.length > 1 ? setInterval(work.job('settling moves between mints', settleMoves), opts.settleMovesMs ?? 30_000) : undefined;
    movesTimer?.unref();
    started.push(() => movesTimer && clearInterval(movesTimer));

    // ---- exposure: how much one mint may hold (GAPS P6)
    const hasRoom = (p: MintPurse, amount = 0) => opts.maxPerMint === undefined || p.held + amount <= opts.maxPerMint;
    /** Mints to offer a payer for `amount`: those with room, least held first (without a cap: all, primary first). */
    const offerMints = (amount: number) =>
      opts.maxPerMint === undefined ? purses.filter(taken).sort((a, b) => Number(isFirst(b)) - Number(isFirst(a))).map((p) => p.url) : purses.filter((p) => taken(p) && hasRoom(p, amount)).sort((a, b) => a.held - b.held).map((p) => p.url);
    let rebalancing: Promise<PurseMoveResult[]> | undefined;
    /** Move each full mint's excess (down to half the cap) to the mint holding least, over Lightning. */
    function rebalance(): Promise<PurseMoveResult[]> {
      if (rebalancing) return rebalancing;
      rebalancing = (async () => {
        const out: PurseMoveResult[] = [];
        const max = opts.maxPerMint;
        if (max === undefined) return out;
        for (const from of purses) {
          if (from.held < max || !taken(from)) continue;
          const to = purses.filter((p) => p !== from && taken(p)).sort((a, b) => a.held - b.held)[0];
          if (!to) break;
          const amount = Math.min(from.balance - Math.floor(max / 2), max - to.held);
          if (amount < (opts.minMove ?? 10)) continue;
          out.push(await from.moveTo(to, amount).catch((e: Error) => ({ state: 'failed' as const, amount, fee: 0, detail: e.message })));
        }
        return out;
      })().finally(() => (rebalancing = undefined));
      return rebalancing;
    }
    const afterIncome = () => {
      if (opts.overflow === 'move' && opts.maxPerMint !== undefined && purses.some((p) => p.held >= opts.maxPerMint!)) work.job('moving the excess between mints', rebalance)();
    };

    /** A timer's work at each mint by itself: one that is slow or hangs holds up only its own. */
    const atEach = (what: string, fn: (p: MintPurse) => Promise<unknown>) => {
      const jobs = new Map<MintPurse, () => void>();
      return () => {
        for (const p of purses) {
          if (!jobs.has(p)) jobs.set(p, work.job(`${what} at ${p.url}`, () => fn(p)));
          jobs.get(p)!();
        }
      };
    };
    const afterRest = new Map<MintPurse, ReturnType<typeof setTimeout>>();
    started.push(() => afterRest.forEach((t) => clearTimeout(t)));
    /** Redeem queued locked proofs, one swap per mint. Must run well before their refund locktimes. */
    async function flushAt(p: MintPurse, last = false): Promise<void> {
      if (!opts.locked) return;
      await p.flushLocked([opts.locked.privkey, ...(opts.locked.retired ?? [])], last);
      // A mint that limits us is asked as soon as it may be again, before others use the limit up.
      const rest = p.pendingCount ? restMs(p.url) : 0;
      if (rest && !last && !afterRest.has(p)) {
        const t = setTimeout(() => (afterRest.delete(p), work.job('redeeming locked proofs', () => flushAt(p))()), rest + 50);
        t.unref();
        afterRest.set(p, t);
      }
      stats.pendingLocked = pendingCount();
      afterIncome();
    }
    const flush = async (last = false) => void (await Promise.all([...purses].map((p) => flushAt(p, last))));
    const flushTimer = opts.locked ? setInterval(atEach('redeeming locked proofs', (p) => flushAt(p)), opts.locked.flushMs ?? 65_000) : undefined;
    flushTimer?.unref();
    // Swaps whose answers were lost: the mint is asked again, so that the money does not wait for the next start.
    const askLost = atEach('asking for lost answers', (p) => p.recoverLost());
    // (What is written down with an end goes at its end, also if this program is never started again. A database that is
    // busy or full is tried again an hour later.)
    const prune = work.job('dropping rows that are over', async () => db.prune());
    let pruned = Date.now();
    const lostTimer = setInterval(() => {
      askLost();
      if (Date.now() - pruned > 3_600_000) ((pruned = Date.now()), prune());
    }, 15_000);
    lostTimer.unref();
    started.push(() => clearInterval(lostTimer));
    started.push(() => flushTimer && clearInterval(flushTimer));

    // ---- what release agents sold for us
    const collectedT = db.table<1>('release-collected');
    /** Agents whose payments are of no keyset known here, and how many: said when that changes. */
    const strangeAt = new Map<string, number>();
    /** At one mint: one that is slow or hangs holds up only its own. */
    async function collectAt(p: MintPurse) {
      if (!opts.releaseAgents || !opts.locked || !lockedPubkey || restMs(p.url)) return;
      for (const url of opts.releaseAgents.urls()) {
        try {
          const r = await jsonAtMost<{ proofs: string[] }>(await fetch(`${url}/release/owed/${lockedPubkey}`, { headers: { Authorization: authHeader('GET', `${url}/release/owed/${lockedPubkey}`, opts.locked.privkey) }, signal: AbortSignal.timeout(30_000) }), 8 << 20);
          const proofs = deserializeProofs(r.proofs).filter((p) => !collectedT.has(p.secret));
          if (!proofs.length) continue;
          // Each at the mint that made it, first or not (an agent keeps what it owes us while that one is away).
          const of = (x: Proof) => purses.find((q) => q.knows(x));
          // (Of a keyset that a mint has had only since it was last asked?)
          if (proofs.some((x) => !of(x))) await newKeysets(p.wallet);
          const strange = proofs.filter((x) => !of(x)).length;
          if (strange !== (strangeAt.get(url) ?? 0)) {
            strangeAt.set(url, strange);
            if (strange) log(`error: ${strange} payments from release agent ${url} are of no keyset that the mints here have (one that is away, perhaps): asked about again`);
          }
          const its = proofs.filter((x) => of(x) === p);
          if (!its.length) continue;
          const { amount, done, refused } = await p.redeemEach(its, [opts.locked.privkey, ...(opts.locked.retired ?? [])]);
          db.atomic(() => {
            // (For longer than an agent keeps them: OWED_AFTER there.)
            done.forEach((p) => collectedT.put(p.secret, 1, lockExpiry(p.secret) + 90 * 86_400));
            // What the mint refuses by itself is asked for again tomorrow.
            refused.forEach((p) => collectedT.put(p.secret, 1, Math.floor(Date.now() / 1000) + 86_400));
          });
          stats.releaseCollected += amount;
          if (refused.length) log(`error: ${refused.length} payments from release agent ${url} were refused by the mint: tried again in a day`);
          if (done.length) log(`collected ${done.length} payments for key shares from release agent ${url}: +${amount} ${unit}`);
        } catch (e) {
          log(`error: collecting from release agent ${url}: ${(e as Error).message}`);
        }
      }
    }
    const collectRelease = async () => void (await Promise.all([...purses].map(collectAt)));
    const releaseTimer = opts.releaseAgents ? setInterval(atEach('collecting from release agents', collectAt), opts.releaseAgents.everyMs ?? 60_000) : undefined;
    releaseTimer?.unref();
    started.push(() => releaseTimer && clearInterval(releaseTimer));

    // ---- payment channels (shared with any service that sells per request)
    const channelSk = opts.channels ? (opts.channels.privkey ?? opts.locked?.privkey) : undefined;
    if (opts.channels && !channelSk) throw new Error('channels need a receiver key (channels.privkey or locked.privkey)');
    /** The watchtower, for the channels at one mint: paid from the purse there, in the ecash of that mint. */
    const towerFor = (p: MintPurse) =>
      opts.channels?.watchtower && {
        ...opts.channels.watchtower,
        /** Its fee (undefined if the purse cannot cover it). */
        payFee: async (amount: number) => {
          const token = await p.payOut(amount);
          if (token) log(`paid a watchtower ${amount} ${unit} to watch a channel`);
          return token;
        },
        /**
         * Take back a fee token that will not be used (its upload got no answer, and the fee has changed or the channel
         * closed since): into the purse, or found spent (the tower received it). Throws if the mint cannot tell: the
         * receiver keeps it for its next round.
         */
        takeBack: async (token: string) => {
          try {
            const back = await p.redeem(token, undefined, { income: false });
            log(`took back an unused watchtower fee (${back} ${unit})`);
          } catch (e) {
            const proofs = getDecodedToken(token, (await p.wallet.keyChain.getKeysets()).map((k) => k.id)).proofs;
            const states = await p.wallet.checkProofsStates(proofs);
            if (!states.length || !states.every((x) => x.state === 'SPENT')) throw e;
            return 'spent' as const;
          }
        },
      };
    /** One channel receiver per mint, each with its own tables (the primary's keep the old names). */
    const receivers = new Map<string, ReturnType<typeof startChannelReceiver>>();
    const takeChannelsAt = (p: MintPurse) =>
      opts.channels && channelSk
        ? void receivers.set(
            p.url,
            startChannelReceiver({
              ...opts.channels!,
              sweepDelaySec: opts.channels!.sweepDelaySec ?? [600, 43_200],
              watchtower: towerFor(p),
              wallet: p.wallet,
              mintUrl: p.url,
              unit,
              privkey: channelSk,
              stats,
              items: 'keys',
              startCost: async (id, index) => {
                const c = await load(id, index);
                return c && (c.live ? c.keys[index] !== undefined : !!c.manifest.segments[index]) ? (channelStart(c.manifest, index, c.live?.price)?.need ?? 0) : undefined;
              },
              startRequired: allHaveMinimum,
              log,
              db: p.db,
              collect: (proofs, sk) => p.redeem(proofs, sk).finally(afterIncome),
              onClosed: (id, c) => {
                const ref = channelReferral.get(id);
                if (!ref) return;
                channelReferral.delete(id);
                const surplus = c.balance - c.consumed;
                // Only what the payer itself gave (its give-away, or its own close at a balance it signed ahead):
                // credit a close we chose kept (the expiry margin, say) earns the site nothing (audit S6).
                if (surplus <= 0 || !c.byPayer || !(ref.percent > 0) || !ref.referrer) return;
                const msat = Math.floor((surplus * 1000 * ref.percent) / 100);
                creditReferrer(ref.referrer, msat);
                log(`credited ${msat} msat (${ref.percent}%) to referring site ${ref.referrer.slice(0, 8)} on ${surplus} ${unit} closed beyond the keys sold`);
              },
            }),
          )
        : undefined;
    purses.forEach(takeChannelsAt);
    const awayTimer = everyMint.length > 1
      ? setInterval(work.job('looking for a mint that was away', async () => {
          const there = await look();
          for (const url of everyMint) {
            if (isOpen(url)) continue;
            const p = await openIfThere(url, there.get(url)!);
            if (!p || isOpen(url)) continue;
            log(`the mint ${url} answers: its money is taken from now on`);
            takeChannelsAt(p);
            purses.push(p);
          }
        }), awayCheckMs)
      : undefined;
    awayTimer?.unref();
    started.push(() => clearInterval(awayTimer));
    started.push(() => Promise.all([...receivers.values()].map((r) => r.stop())));
    /** The receiver for whoever names no mint. */
    const mainReceiver = () => receivers.get(mainPurse()?.url ?? '');
    /** Which mint each channel is at (channels opened before this table existed are of the mint with the tables without a prefix). */
    const channelMint = db.table<string>('channel-mint');
    const receiverFor = (channelId: string) => receivers.get(channelMint.get(channelId) ?? plainOf ?? firstUrl);

    /**
     * Channel routes for several mints on one key server: /channel/info?mint=
     * names the mint (default: the primary); an open goes to the receiver of
     * the mint its params name; everything else by channel id.
     */
    async function routeChannel(req: IncomingMessage, path: string, query: URLSearchParams, send: (s: number, b: string, h?: Record<string, string>) => void): Promise<boolean> {
      const json = { 'Content-Type': 'application/json' };
      if (path === '/channel/info' && req.method === 'GET') {
        const p = purseAt(query.get('mint') ?? mainPurse()?.url ?? firstUrl);
        const r = p && taken(p) && receivers.get(p.url);
        if (!p || !r) return send(404, JSON.stringify({ error: 'no channels at that mint', mints: purses.filter(taken).map((p) => p.url) }), json), true;
        if (!hasRoom(p)) return send(404, JSON.stringify({ error: 'this key server holds its limit at that mint', mints: offerMints(1) }), json), true;
        return r.route(req, path, send);
      }
      if (path === '/channel/open' && req.method === 'POST') {
        let raw: Buffer;
        try {
          raw = await readBytes(req, 1 << 20);
        } catch {
          return send(400, JSON.stringify({ error: 'malformed request' }), json), true;
        }
        let mint = firstUrl;
        try {
          mint = normalizeMint(String((JSON.parse(raw.toString('utf8')) as { params?: { mint?: string } }).params?.mint ?? firstUrl));
        } catch {
          /* the receiver says what is wrong */
        }
        const p = purseAt(mint);
        const r = p && taken(p) && receivers.get(p.url);
        if (!p || !r) return send(400, JSON.stringify({ error: `this key server does not take ${mint.slice(0, 200)}` }), json), true;
        if (!hasRoom(p, 1)) return send(400, JSON.stringify({ error: `this key server holds its limit at ${mint}; open at one of ${offerMints(1).join(', ')}` }), json), true;
        // The receiver reads the body itself: hand it the bytes again.
        const again = Object.assign(Readable.from([raw]), { method: req.method, headers: req.headers, url: req.url }) as unknown as IncomingMessage;
        return r.route(again, path, (status, body, headers) => {
          if (status === 200) {
            try {
              const id = (JSON.parse(body) as { channel_id?: string }).channel_id;
              if (id) channelMint.put(id, p.url, Math.floor(Date.now() / 1000) + 8 * 86_400 + (opts.channels?.maxLifetime ?? 7 * 86_400));
            } catch {
              /* not ours to judge */
            }
          }
          return send(status, body, headers);
        });
      }
      const m = /^\/channel\/([0-9a-f]{64})/.exec(path);
      const r = m ? receiverFor(m[1]!) : mainReceiver();
      return r ? r.route(req, path, send) : false;
    }

    /**
     * `live`: a stream being made (lib/live-packager.ts): every key at one price, and keys added as segments
     * are. `seen`: the version of keys.json last read; `reading`: the read in flight, shared by every request
     * waiting on it.
     */
    type Content = { manifest: SignedManifest['manifest']; keys: string[]; terms: ContentTerms; live?: { price: number; seen?: string; reading?: Promise<void> } };
    const cache = new Map<string, Content>();
    const keysFile = (contentId: string) => join(opts.outDir, 'private', contentId, 'keys.json');
    const readKeys = async (contentId: string) => (JSON.parse(await readFile(keysFile(contentId), 'utf8')) as { keys: string[] }).keys;
    /** A stream's keys again, if keys.json has changed (the packager replaces it whole): one read at a time. */
    function refreshKeys(contentId: string, c: Content): Promise<void> {
      const live = c.live!;
      live.reading ??= (async () => {
        try {
          const st = await stat(keysFile(contentId));
          const version = `${st.ino}:${st.mtimeMs}:${st.size}`;
          if (version !== live.seen) {
            c.keys = await readKeys(contentId);
            live.seen = version;
          }
        } catch {
          /* keep what we have */
        } finally {
          live.reading = undefined;
        }
      })();
      return live.reading;
    }
    /**
     * `index`: the key asked for. A stream's keys are read again when that one is not known yet. A viewer
     * learns of a segment only after its key is in keys.json, so a read that starts after the request
     * finds it. The one in flight may have started before: hence a second (review M3: a timer between
     * reads answered 404 for keys that existed).
     */
    /** Has everything sold here a minimum to start? (Then no channel is opened for nothing.) Each manifest is read once. */
    const minimums = new Map<string, boolean>();
    let lookedAt = -Infinity;
    let looking: Promise<void> | undefined;
    async function allHaveMinimum(): Promise<boolean> {
      if (performance.now() - lookedAt > 5000)
        await (looking ??= (async () => {
          const dir = join(opts.outDir, 'public');
          const ids = (await readdir(dir).catch(() => [] as string[])).filter((x) => /^[0-9a-f]{32}$/.test(x));
          for (const id of minimums.keys()) if (!ids.includes(id)) minimums.delete(id);
          for (const id of ids) {
            if (minimums.has(id)) continue;
            const read = async (file: string) => JSON.parse(await readFile(join(dir, id, file), 'utf8')) as { manifest?: { minBuy?: number }; body?: { minBuy?: number } };
            const x = await read('manifest.json').catch(() => read('start.json')).catch(() => undefined); // (neither: still being made)
            if (x) minimums.set(id, !!(x.manifest ?? x.body)?.minBuy);
          }
          lookedAt = performance.now();
        })().finally(() => (looking = undefined)));
      return minimums.size > 0 && [...minimums.values()].every(Boolean);
    }
    async function load(contentId: string, index?: number): Promise<Content | undefined> {
      if (!/^[0-9a-f]{32}$/.test(contentId)) return undefined;
      const known = cache.get(contentId);
      if (known?.live && index !== undefined)
        for (let i = 0; i < 2 && known.keys[index] === undefined; i++) await refreshKeys(contentId, known);
      if (known) return known;
      // (Not "no terms" when they cannot be read: these are kept, and sites would get no commission until the next start.)
      const terms = (await readRecord<ContentTerms>(join(opts.outDir, 'private', contentId, 'terms.json'))) ?? {};
      try {
        const signed = JSON.parse(await readFile(join(opts.outDir, 'public', contentId, 'manifest.json'), 'utf8')) as SignedManifest;
        const entry: Content = { manifest: signed.manifest, keys: await readKeys(contentId), terms };
        cache.set(contentId, entry);
        return entry;
      } catch {
        /* not a video: a stream? */
      }
      try {
        const start = (JSON.parse(await readFile(join(opts.outDir, 'public', contentId, 'start.json'), 'utf8')) as Signed<LiveStart>).body;
        const entry: Content = { manifest: liveManifest(start), keys: [], terms, live: { price: start.price } };
        await refreshKeys(contentId, entry);
        if (!entry.live!.seen) return undefined;
        cache.set(contentId, entry);
        return entry;
      } catch {
        return undefined;
      }
    }

    /**
     * A stream's window (public/<id>/live.json, rewritten whole by the packager): looked at at most every
     * 200 ms, and parsed again only when it has changed; one load at a time per stream. Only streams that
     * exist are kept (a made-up ID never enters), at most WINDOWS of them and WINDOW_BYTES of their files, the
     * least recently asked for going first (review C2, and round 2: bounded by size, not only by count).
     */
    const WINDOWS = 1000;
    const WINDOW_BYTES = 64 * 2 ** 20;
    const windows = new Map<string, { at: number; version: string; size: number; window: LiveWindow }>();
    const loadingWindow = new Map<string, Promise<LiveWindow | undefined>>();
    let windowBytes = 0;
    const forgetWindow = (id: string) => {
      const w = windows.get(id);
      if (w) (windowBytes -= w.size), windows.delete(id);
    };
    function liveWindow(streamId: string): Promise<LiveWindow | undefined> {
      const w = windows.get(streamId);
      if (w) {
        windows.delete(streamId); // (to the back: most recently asked for)
        windows.set(streamId, w);
        if (Date.now() - w.at < 200) return Promise.resolve(w.window);
      }
      const busy = loadingWindow.get(streamId);
      if (busy) return busy;
      const file = join(opts.outDir, 'public', streamId, 'live.json');
      const window = (async () => {
        try {
          const st = await stat(file).catch(() => undefined);
          if (!st) return void forgetWindow(streamId);
          const version = `${st.ino}:${st.mtimeMs}:${st.size}`;
          const known = windows.get(streamId);
          if (known?.version === version) return ((known.at = Date.now()), known.window);
          const parsed = await readFile(file, 'utf8').then((t) => JSON.parse(t) as LiveWindow, () => undefined);
          if (!parsed) return known?.window;
          forgetWindow(streamId);
          windows.set(streamId, { at: Date.now(), version, size: st.size, window: parsed });
          windowBytes += st.size;
          while (windows.size > WINDOWS || (windowBytes > WINDOW_BYTES && windows.size > 1)) forgetWindow(windows.keys().next().value!);
          return parsed;
        } finally {
          loadingWindow.delete(streamId);
        }
      })();
      loadingWindow.set(streamId, window);
      return window;
    }

    async function handle(req: IncomingMessage, res: ServerResponse) {
      // Nothing leaves before the state it depends on is on disk (group commit: one flush per few ms, not per key).
      const send = async (status: number, body: string | Buffer, headers: Record<string, string> = {}) => {
        await db.durable();
        res.writeHead(status, { ...CORS, ...headers });
        res.end(body);
      };
      if (req.method === 'OPTIONS') return send(204, '');
      const reqUrl = new URL(req.url ?? '/', 'http://x');
      const path = reqUrl.pathname;
      if (path.startsWith('/channel/') && receivers.size && (await routeChannel(req, path, reqUrl.searchParams, send))) return;
      if (path === '/channel/info') return send(404, 'no channels here');
      if (path.startsWith('/chat/') && (await chat.route(req, path, send))) return;
      if (path === '/referrals/claim' && req.method === 'POST') return claim(req, send);
      const owed = /^\/referrals\/([0-9a-f]{64})$/.exec(path);
      if (owed && req.method === 'GET') {
        // Only what was credited before the current epoch began (referralEpochSec).
        const { owedMsat, paid, lastPayout, payouts } = referralNow(owed[1]!);
        return send(200, JSON.stringify({ owedMsat, paid, ...(lastPayout ? { lastPayout, payouts: payouts ?? [lastPayout] } : {}) }), { 'Content-Type': 'application/json' });
      }
      // A stream's newest entries (docs/LIVE.md): each is signed, so this answer need not be trusted.
      const lw = /^\/live\/([0-9a-f]{32})$/.exec(path);
      if (lw && req.method === 'GET') {
        const w = await liveWindow(lw[1]!);
        if (!w) return send(404, 'no such stream');
        const from = reqUrl.searchParams.get('from');
        const at = from !== null && /^\d{1,9}$/.test(from) ? Number(from) : undefined;
        // Entries are stored in order, entry i at position i.
        const entries = at === undefined ? w.entries.slice(-LIVE_TAIL) : w.entries.slice(at, at + LIVE_WINDOW);
        return send(200, JSON.stringify({ start: w.start, entries, ...(w.end ? { end: w.end } : {}) } satisfies LiveWindow), { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      }
      const m = /^\/content\/([^/]+)\/key\/(\d+)$/.exec(new URL(req.url ?? '/', 'http://x').pathname);
      if (req.method !== 'GET' || !m) return send(404, 'not found');
      const index = Number(m[2]);
      const content = await load(m[1]!, index);
      const key = content?.keys[index];
      const seg = content?.live ? (key ? { price: content.live.price } : undefined) : content?.manifest.segments[index];
      if (!content || !seg || !key) return send(404, 'unknown content or segment');

      // With a minimum to start (lib/min-buy.ts), a token buys the whole bundle this key is in; a stream, whose next
      // keys do not exist yet, is sold by channel only.
      const start = channelStart(content.manifest, index, content.live?.price);
      const bundle = start && !content.live ? bundleAt(content.manifest, index) : undefined;
      const [from, to] = bundle ? [bundle.from, bundle.to] : [index, index + 1];
      /** What is paid here: this key by channel, or its whole bundle by token. */
      let price = start?.need ?? seg.price;

      // Every accepted mint with room for this payment, least held first (GAPS P6).
      const offered = offerMints(price);
      const request = new PaymentRequest(
        undefined,
        `${m[1]}:${index}:${randomBytes(4).toString('hex')}`,
        price,
        unit,
        offered,
        `${to - from > 1 ? `keys ${from} to ${to - 1}` : `key ${index}`} of ${content.manifest.title}`,
        true,
        // Advertise that proofs locked to us are accepted (and preferred).
        lockedPubkey ? { kind: 'P2PK', data: lockedPubkey } : undefined,
      );

      const channelHeader = req.headers['x-ppk-channel'];
      /** An exact retry of the latest channel payment (its answer was lost): the key again, but no sale, no commission, no referral. */
      let retry = false;
      if (typeof channelHeader === 'string' && receivers.size) {
        // Channel payment: one signature, checked offline; no mint call. The channel's own mint's receiver takes it.
        const chRecv = receiverFor(parsePaymentHeader(channelHeader)?.channel_id ?? '') ?? mainReceiver();
        if (!chRecv) return send(503, 'the mint of this channel does not answer');
        price = seg.price;
        const paid = await chRecv.pay(channelHeader, path, `${m[1]}/${index}`, seg.price, start);
        if (paid.error !== undefined) {
          stats.rejected++;
          return send(400, paid.error);
        }
        retry = paid.retry;
        if (retry) log(`served key ${m[1]!.slice(0, 8)}…/${index} again: an exact retry of the latest channel payment (not sold again)`);
        else {
          stats.keysSold++;
          log(`sold key ${m[1]!.slice(0, 8)}…/${index} for ${seg.price} ${unit} by channel signature (offline)`);
        }
      } else {
        const sold = `key${to - from > 1 ? 's' : ''} ${m[1]!.slice(0, 8)}…/${from}${to - from > 1 ? `–${to - 1}` : ''}`;
        const tokenHeader = req.headers['x-cashu'];
        const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
        if (!token) {
          if (!offered.length) return send(503, `this key server holds its limit at every mint it accepts; try later`);
          return send(402, 'payment required', { 'X-Cashu': request.toEncodedCreqA(), ...(receivers.size ? { 'X-PPK-Channels': '/channel/info' } : {}) });
        }

        if (start && content.live) {
          stats.rejected++;
          return send(400, `this stream has a minimum of ${start.need} ${unit} to start: it is sold by payment channel only`);
        }
        // NUT-24: wrong mint, wrong unit or insufficient amount => 400.
        let meta;
        try {
          meta = getTokenMetadata(token);
        } catch {
          stats.rejected++;
          return send(400, 'malformed token');
        }
        const at = purseAt(meta.mint);
        if (!at || !taken(at) || meta.unit !== unit) {
          stats.rejected++;
          return send(400, 'token from unaccepted mint or unit');
        }
        if (!hasRoom(at, price)) {
          stats.rejected++;
          return send(400, `this key server holds its limit at ${at.url}; pay at ${offered.join(' or ') || 'another mint later'}`);
        }
        const unlockedRequest = new PaymentRequest(undefined, request.id, price, unit, [at.url], undefined, true);
        try {
          const decoded = { proofs: await tokenProofs(at.wallet, token) };
          const allLocked = decoded.proofs.length > 0 && decoded.proofs.every((p) => p.secret.startsWith('["P2PK"'));
          if (opts.locked && lockedPubkey && allLocked) {
            // Offline path: no mint call now; the proof is only spendable by us.
            const check = await acceptLockedProofs(at.wallet, decoded.proofs, {
              creatorPubkey: lockedPubkey,
              minLockSeconds: opts.locked.minLockSeconds ?? 600,
              seen,
            });
            if (!check.ok || check.amount < price) {
              stats.rejected++;
              return send(400, check.ok ? 'insufficient amount' : check.reason);
            }
            // Stored before the key goes out: these proofs are the payment.
            at.enqueueLocked(decoded.proofs);
            stats.pendingLocked = pendingCount();
            stats.keysSold += to - from;
            log(`sold ${sold} for a locked ${check.amount} ${unit} proof (offline)`);
            if (at.pendingCount >= (opts.locked.batchSize ?? 50)) work.job('redeeming locked proofs', flush)();
          } else {
            if (!at.wallet.isPaymentRequestSatisfied(unlockedRequest, decoded.proofs)) {
              stats.rejected++;
              return send(400, 'insufficient amount');
            }
            // Online path: redeeming now is what makes the payment final and makes
            // a replayed or double-spent token fail.
            const amount = await at.redeem(token);
            stats.keysSold += to - from;
            log(`sold ${sold} for ${amount} ${unit}${isFirst(at) ? '' : ` at ${at.url}`}`);
            afterIncome();
          }
        } catch (e) {
          stats.rejected++;
          return send(400, `payment rejected: ${(e as Error).message}`);
        }
      }

      // Referral commission: credited only if the creator's terms for this video
      // allow it for this site, and never more than the creator's maximum. Only
      // on a sale: a retry pays nothing, so it credits nothing and names no
      // channel referrer.
      const extra: Record<string, string> = {};
      // One delivery ticket for one key sold (docs/RETAINERS.md), signed blind. Not for a retry, nor for a key given away:
      // tickets count as evidence of sales. (A malformed request costs the buyer its ticket, not its key.)
      const blind = req.headers['x-ppk-blind'];
      const blinds = typeof blind === 'string' ? blind.split(',', to - from) : [];
      if (opts.ticketSk && !retry && seg.price > 0 && blinds.length && blinds.every((b) => /^[0-9a-f]{96}$/.test(b))) {
        try {
          // (One for each key of a bundle.)
          const sk = ticketSecretOf(m[1]!);
          extra['X-PPK-Ticket'] = blinds.map((b) => signBlinded(b, sk)).join(',');
        } catch {}
      }
      const referrer = String(req.headers['x-ppk-referrer'] ?? '');
      const asked = Number(req.headers['x-ppk-commission'] ?? 0);
      const terms = content.terms.commission;
      const allowed = /^[0-9a-f]{64}$/.test(referrer) && asked > 0 && !!terms && terms.max > 0 && (!terms.sites?.length || terms.sites.includes(referrer));
      const percent = allowed ? Math.min(asked, terms!.max) : 0;
      if (!retry && allowed) {
        const msat = Math.floor((price * 1000 * percent) / 100);
        creditReferrer(referrer, msat);
        extra['X-PPK-Commission-Credited'] = String(msat);
        log(`credited ${msat} msat (${percent}%) to referring site ${referrer.slice(0, 8)}`);
      }
      // Paid by channel: the rest of the channel, if its payer gives it away, is shared the same way, but only while
      // every key paid on the channel allows it (audit S2): the lowest percent seen, and none once a key names another
      // site, comes from a video whose terms exclude this one, or names none. (A retry is not a sale: it changes nothing.)
      const chId = !retry && typeof channelHeader === 'string' ? parsePaymentHeader(channelHeader)?.channel_id : undefined;
      if (chId) {
        const was = channelReferral.get(chId);
        const next = !was ? { referrer: allowed ? referrer : '', percent } : was.percent > 0 && allowed && was.referrer === referrer ? { referrer, percent: Math.min(was.percent, percent) } : { referrer: was.referrer, percent: 0 };
        // Kept for the channel's whole life and a day (its first key comes after its setup, and it lives at most
        // maxLifetime, plus the receiver's 300 s of slack): it must outlive the close (review, 2026-12-23).
        if (!was || next.percent !== was.percent) channelReferral.put(chId, next, Math.floor(Date.now() / 1000) + 86_400 + 300 + (opts.channels?.maxLifetime ?? 7 * 86_400));
      }

      const paidFor = typeof channelHeader === 'string' && receivers.size ? [key] : content.keys.slice(from, to);
      const keyBytes = Buffer.concat(paidFor.map((k, i) => (opts.cheatFromSegment !== undefined && (paidFor.length > 1 ? from + i : index) >= opts.cheatFromSegment ? randomBytes(16) : Buffer.from(k, 'hex'))));
      return send(200, keyBytes, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', ...extra });
    }

    /** Take a token of at least `price`, at once (for what is not a key: a pass to a chat). */
    async function takeToken(token: string, price: number): Promise<{ ok: true } | { error: string; spent?: true; unsure?: true; later?: true }> {
      const refuse = (error: string, more: { spent?: true; unsure?: true; later?: true } = {}) => (stats.rejected++, { error, ...more });
      let at: MintPurse | undefined;
      let proofs: Proof[];
      try {
        const meta = getTokenMetadata(token);
        at = purseAt(meta.mint);
        if (!at || !taken(at) || meta.unit !== unit) return refuse('token from unaccepted mint or unit');
        proofs = await tokenProofs(at.wallet, token);
      } catch {
        return refuse('malformed token');
      }
      if (!hasRoom(at, price)) return refuse(`this key server holds its limit at ${at.url}`);
      if (!at.wallet.isPaymentRequestSatisfied(new PaymentRequest(undefined, undefined, price, unit, [at.url], undefined, true), proofs)) return refuse('insufficient amount');
      try {
        await at.redeem(token);
      } catch (e) {
        const code = (e as { code?: number }).code;
        return refuse(`payment rejected: ${(e as Error).message}`, code === 11001 ? { spent: true } : e instanceof MintOperationError ? {} : e instanceof RateLimitError ? { later: true } : { unsure: true });
      }
      afterIncome();
      return { ok: true };
    }
    /** The chats beside its videos and streams (docs/CHAT.md). */
    const chat = startChat({
      db, outDir: opts.outDir, log, take: takeToken,
      about: async (id) => {
        const c = await load(id);
        if (!c?.manifest.chat) return undefined;
        const ended = c.live && (await liveWindow(id))?.end?.body.endedAt;
        return { chat: c.manifest.chat, live: !!c.live, since: c.live ? (ended ? Date.parse(ended) / 1000 : undefined) : Date.parse(c.manifest.createdAt) / 1000 };
      },
      tokenId: (token) => {
        try {
          return sha256Hex(getTokenMetadata(token).incompleteProofs.map((p) => p.secret).sort().join('\n'));
        } catch {
          return undefined;
        }
      },
    });

    const ticketSecrets = new Map<string, Uint8Array>();
    function ticketSecretOf(contentId: string) {
      let sk = ticketSecrets.get(contentId);
      if (!sk) ticketSecrets.set(contentId, (sk = ticketSecret(opts.ticketSk!, contentId)));
      return sk;
    }

    /** Claims run one at a time per site: each reads what is owed after the last one has debited it. */
    const claiming = new Map<string, Promise<void>>();
    function oneClaimAtATime(site: string, fn: () => Promise<void>): Promise<void> {
      const p = (claiming.get(site) ?? Promise.resolve()).then(fn, fn);
      claiming.set(site, p);
      const done = () => void (claiming.get(site) === p && claiming.delete(site));
      p.then(done, done);
      return p;
    }

    /**
     * The origins this key server goes by: its own address, those it is told, and those its videos name. A site's claim
     * for another key server is not good here: that one's owner could else hand it in and use up what is owed (review 55, L5).
     */
    const origins = new Set((opts.publicUrls ?? []).map((u) => new URL(u).origin));
    async function ourOrigins(auth: string | undefined) {
      origins.add(`http://${host}:${(server.address() as { port: number }).port}`);
      const ours = (o: string) => origins.has(o);
      if (/another server/.test(String(httpAuth(auth, 'POST', '/referrals/claim', ours)))) {
        for (const id of await readdir(join(opts.outDir, 'public')).catch(() => [] as string[])) {
          const u = (await load(id).catch(() => undefined))?.manifest.keyServer;
          if (u && URL.canParse(u)) origins.add(new URL(u).origin);
        }
      }
      return ours;
    }
    /**
     * A site collects what it is owed. It proves it is the site (a signed event
     * from its Nostr key, accepted once) and names a key to lock the payout to,
     * so the payout is useless to anyone who intercepts it. The creator pays the
     * swap fees. A site's claims run one at a time, and the payout is debited
     * from the record as it is when the payout is made, so a credit that lands
     * during the claim (the surplus of a channel it closes, say) is kept.
     */
    async function claim(req: IncomingMessage, send: (s: number, b: string, h?: Record<string, string>) => void) {
      const json = { 'Content-Type': 'application/json' };
      const auth = httpAuth(req.headers.authorization, 'POST', '/referrals/claim', await ourOrigins(req.headers.authorization));
      if (typeof auth === 'string') return send(401, JSON.stringify({ error: auth }), json);
      // Events too old to be accepted again go now, not only at the next start: any key can add one (audit R3).
      authSeen.prune();
      // Checked and remembered in one statement: accepted only if this call inserted it (audit RS3).
      if (!authSeen.insertNew(auth.id, 1, auth.created_at + AUTH_WINDOW + 60)) return send(401, JSON.stringify({ error: 'authorization already used' }), json);
      const payout = auth.tags.find((t) => t[0] === 'payout')?.[1] ?? '';
      if (!/^0[23][0-9a-f]{64}$/.test(payout)) return send(400, JSON.stringify({ error: 'payout must be a compressed secp256k1 public key' }), json);
      const site = auth.pubkey;
      return oneClaimAtATime(site, async () => {
        const sats = Math.floor(referralNow(site).owedMsat / 1000);
        if (sats < 1) return send(200, JSON.stringify({ paid: 0, owedMsat: referralNow(site).owedMsat }), json);
        await flush();
        // Paid at the mint where the site says its wallet is; if we have none there it stays owed, as ecash of another
        // mint is of no use to it. A site that names none is paid at the first (the one sites are told about). Channel
        // income is only cash once a channel closes. If we are short, close idle
        // full channels (largest first) to raise it; otherwise the commission
        // stays owed until the next close (audit S6: never one with change in it).
        const named = auth.tags.find((t) => t[0] === 'mint')?.[1];
        const from = named ? purses.find((p) => p.url === noEndSlashes(named) && taken(p)) : purses.find((p) => isFirst(p) && taken(p));
        if (!from) {
          const mints = purses.filter(taken).map((p) => p.url);
          const error = named ? `no payouts at ${named.slice(0, 200)} now: it stays owed, until this key server takes money there or the claim names another mint (${mints.join(', ')})` : `the mint ${firstUrl} does not answer: name another that your wallet is at (${mints.join(', ')})`;
          return send(named ? 409 : 503, JSON.stringify({ error, mints, owedMsat: referralNow(site).owedMsat }), json);
        }
        await receivers.get(from.url)?.closeIdle(() => from.balance > sats, (opts.channels?.idleSec ?? 20) * 1000);
        let owedMsat: number | undefined;
        let given = sats;
        try {
          const lock = new P2PKBuilder().addLockPubkey(payout).toOptions();
          const token = await from.payOut(sats, {
            lock,
            also: (t, amount) => {
              // Read again here, in the payout's transaction: credits made since the claim began stay owed.
              const r = referralNow(site);
              // And the debt must still cover it (audit RS3): if not, the transaction is undone and
              // nothing is paid or recorded (MintPurse.payOut keeps its change; the payout is not handed out).
              if (r.owedMsat < amount * 1000) throw new Error(`the debt (${r.owedMsat} msat) no longer covers ${amount} ${unit}`);
              r.owedMsat -= amount * 1000;
              r.paid += amount;
              given = amount; // (an earlier one whose answer was lost, perhaps: the rest is owed until the next claim)
              // The payout is kept with the debt: if this answer never reaches the
              // site, GET /referrals/<site> shows it again (only the site can spend it).
              // The last few: a claim whose answer was cut off may be followed by others before the site looks.
              r.payouts = [...(r.payouts ?? (r.lastPayout ? [r.lastPayout] : [])), t].slice(-5);
              r.lastPayout = t;
              referrals.put(site, r);
              owedMsat = r.owedMsat;
            },
          });
          if (!token) throw new Error(`the purse holds ${from.balance} ${unit}`);
          stats.commissionPaid += given;
          log(`paid ${given} ${unit} commission to site ${site.slice(0, 8)}, locked to its payout key`);
          return send(200, JSON.stringify({ paid: given, token, owedMsat: owedMsat ?? referralNow(site).owedMsat }), json);
        } catch (e) {
          return send(503, JSON.stringify({ error: `cannot pay out yet: ${(e as Error).message}`, owedMsat: referralNow(site).owedMsat }), json);
        }
      });
    }

    // Once close() has begun: 503 (a request through the OHTTP gateway comes back in here, and is refused the same).
    const server = createServer(work.serve(handle, CORS));
    httpServer = server;
    const stopTimers = () => {
      for (const t of [flushTimer, lostTimer, movesTimer, releaseTimer, awayTimer]) if (t) clearInterval(t);
    };
    // Another key server took the lease (this one was taken for gone): stop serving and writing, at once.
    halt = () => {
      log(`error: another key server took the lease on ${stateFile}: this one stops`);
      work.stop();
      stopTimers();
      for (const r of receivers.values()) void r.stop();
      server.close(() => {});
      server.closeAllConnections();
    };
    /**
     * Stop: take no new request or job, then wait for everything in flight
     * (requests being answered, even if their clients have gone; timers' jobs;
     * the channel receivers' closes and checks), redeem the locked batch, and
     * only then close the db.
     */
    let closed: Promise<void> | undefined;
    const close = () =>
      (closed ??= (async () => {
        work.stop();
        stopTimers();
        const listening = new Promise<void>((r) => server.close(() => r())); // no new connections; idle ones close
        await work.drain();
        for (const r of receivers.values()) await r.stop();
        await work.drain();
        afterRest.forEach((t) => clearTimeout(t));
        await flush(true).catch((e: Error) => log(`error: redeeming locked proofs: ${e.message}`));
        await settling;
        for (const p of purses) await p.idle();
        lease?.release();
        db.close();
        await endConnections(server, listening);
      })());
    started.push(() => (server.close(), server.closeAllConnections()));
    const host = opts.host ?? '127.0.0.1';
    // A port in use is an error of the start (not an 'error' event nobody hears).
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port ?? 0, host, () => (server.off('error', reject), resolve()));
    });
    const addr = server.address();
    const url = `http://${host}:${typeof addr === 'object' && addr ? addr.port : opts.port}`;
    if (opts.ohttp !== false) await attachOhttpGateway(server, { keyFile: stateFile === ':memory:' ? undefined : join(dirname(stateFile), 'ohttp-gateway.key') });
    return {
      server,
      url,
      stats,
      /** Ecash the key server holds (redeemed earnings not yet paid out), in its unit, at all its mints. */
      purse: () => purses.reduce((t, p) => t + p.balance, 0),
      /** Per mint: redeemed ecash, and locked proofs accepted but not yet redeemed. */
      balances: () => Object.fromEntries(purses.map((p) => [p.url, { balance: p.balance, pending: p.pending }])),
      /** Move `amount` from one accepted mint to another over Lightning (NUT-05 melt, NUT-04 mint). */
      moveBetweenMints: (from: string, to: string, amount: number, o?: { invoiceDescription?: string; waitMs?: number }) => {
        const a = purseAt(from);
        const b = purseAt(to);
        if (!a || !b) throw new Error('both mints must be accepted by this key server');
        return work.track(a.moveTo(b, amount, o));
      },
      // (Each counted in flight: close() waits for it.)
      rebalance: () => work.track(rebalance()),
      /** Finish moves still in flight now, rather than at the next timer tick. */
      settleMoves: () => work.track(settleMoves()),
      flush: () => work.track(flush()),
      collectRelease: () => work.track(collectRelease()),
      closeExpiringChannels: async () => work.track((async () => void (await Promise.all([...receivers.values()].map((r) => r.closeExpiring()))))()),
      /** Closed channels whose part is swept later (channels.sweepDelaySec), at every mint: when, and how much. */
      pendingSweeps: () => [...receivers.values()].flatMap((r) => r.pendingSweeps()),
      checkChannelOutputs: async () => work.track((async () => void (await Promise.all([...receivers.values()].map((r) => r.checkOutputs()))))()),
      uploadToTower: async () => work.track((async () => void (await Promise.all([...receivers.values()].map((r) => r.uploadToTower()))))()),
      close,
    };
  } catch (e) {
    for (const undo of started.reverse()) await Promise.resolve().then(undo).catch(() => undefined);
    lease?.release();
    db.close();
    throw e;
  }
}
