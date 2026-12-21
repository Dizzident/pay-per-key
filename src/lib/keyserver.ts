import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { P2PKBuilder, PaymentRequest, Wallet, deserializeProofs, getEncodedToken, getTokenMetadata, serializeProofs, type Proof } from '@cashu/cashu-ts';
import { verifyEvent, type Event as NostrEvent } from 'nostr-tools/pure';
import { acceptLockedProofs, secpPublicKey } from './locked.ts';
import { startChannelReceiver } from './channel-receiver.ts';
import { StateDb, deterministicWallet } from './state-db.ts';
import type { SignedManifest } from './manifest.ts';

export interface KeyServerOptions {
  /** Root written by the packager (`<out>`), containing public/ and private/. */
  outDir: string;
  /** The single mint this creator accepts ecash from. */
  mintUrl: string;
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
  locked?: { privkey: string; minLockSeconds?: number; batchSize?: number; flushMs?: number };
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
    /** A channel with no payment for this long may be closed early to raise cash for a commission payout. */
    idleSec?: number;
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
     * paid from the purse; with no float, the channel is not watched.
     */
    watchtower?: { url: string; accountSk: string; everyMs?: number; leadSec?: number };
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
  /** TEST ONLY: fail right after the mint answers a redemption, before saving (a crash at the worst moment). */
  crashAfterMintOnce?: boolean;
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
  'Access-Control-Allow-Headers': 'X-Cashu, X-PPK-Channel, X-PPK-Referrer, X-PPK-Commission, Authorization, Content-Type',
  'Access-Control-Expose-Headers': 'X-Cashu, X-PPK-Channels, X-PPK-Commission-Credited',
};

/** A P2PK secret's locktime (unix seconds), or a week from now if it has none. */
function lockExpiry(secret: string): number {
  try {
    const [, s] = JSON.parse(secret) as [string, { tags?: string[][] }];
    const t = Number(s.tags?.find((x) => x[0] === 'locktime')?.[1]);
    if (Number.isFinite(t) && t > 0) return t;
  } catch {
    /* not a P2PK secret */
  }
  return Math.floor(Date.now() / 1000) + 7 * 86_400;
}

/** NIP-98-style HTTP auth: a fresh signed event naming the URL path and method. */
function httpAuth(header: string | undefined, method: string, path: string): NostrEvent | string {
  if (!header?.startsWith('Nostr ')) return 'missing Nostr authorization';
  let ev: NostrEvent;
  try {
    ev = JSON.parse(Buffer.from(header.slice(6), 'base64').toString('utf8')) as NostrEvent;
  } catch {
    return 'malformed authorization';
  }
  const tag = (n: string) => ev.tags.find((t) => t[0] === n)?.[1];
  if (ev.kind !== 27235 || !verifyEvent(ev)) return 'invalid authorization event';
  if (Math.abs(Date.now() / 1000 - ev.created_at) > 120) return 'authorization too old';
  if (tag('method') !== method) return 'authorization is for another method';
  try {
    if (new URL(tag('u') ?? '').pathname !== path) return 'authorization is for another URL';
  } catch {
    return 'authorization has no URL';
  }
  return ev;
}

/**
 * The creator's only online component. It never sees who the viewer is: it
 * receives a bearer ecash token in the `X-Cashu` header (NUT-24), redeems it at
 * the mint (which makes double-spends fail), and returns a 16-byte AES key.
 */
export async function startKeyServer(opts: KeyServerOptions): Promise<{ server: Server; url: string; stats: KeyServerStats; purse: () => number; flush: () => Promise<void>; collectRelease: () => Promise<void>; closeExpiringChannels: () => Promise<void>; checkChannelOutputs: () => Promise<void>; uploadToTower: () => Promise<void>; close: () => Promise<void> }> {
  const unit = opts.unit ?? 'sat';
  const log = opts.log ?? (() => {});
  const stateFile = opts.stateFile ?? join(opts.outDir, 'private', 'state.db');
  if (stateFile !== ':memory:') await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
  const db = new StateDb(stateFile, { groupCommitMs: opts.groupCommitMs ?? 2 });
  db.prune();
  // Deterministic secrets: outputs of a swap we never got to save can be fetched again from the mint.
  const dw = deterministicWallet(db);
  const wallet = new Wallet(opts.mintUrl, { unit, ...dw.options });
  await wallet.loadMint();
  /** Wallet operations one at a time (see deterministicWallet). */
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn);
    chain = p.catch(() => undefined);
    return p;
  };
  let crashOnce = opts.crashAfterMintOnce ?? false;
  const stats: KeyServerStats = { releaseCollected: 0, keysSold: 0, earned: 0, rejected: 0, mintRedemptions: 0, pendingLocked: 0, commissionCreditedMsat: 0, commissionPaid: 0, channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0 };
  const purseT = db.table<string>('purse');
  const queueT = db.table<string>('locked-queue');
  const seenT = db.table<1>('locked-seen');
  /** Commission owed per referring site (by Nostr pubkey), and the last payout (locked to the site, so safe to show again). */
  const referrals = db.table<{ owedMsat: number; paid: number; lastPayout?: string }>('referrals');
  const proofsIn = (t: typeof purseT) => deserializeProofs(t.all().map(([, v]) => v));
  /** Redeemed proofs the key server holds (its float for paying commissions). */
  let purse: Proof[] = proofsIn(purseT);
  const setPurse = (next: Proof[]) => {
    for (const [k] of purseT.all()) purseT.delete(k);
    serializeProofs(next).forEach((v, i) => purseT.put(next[i]!.secret, v));
    purse = next;
  };
  const lockedPubkey = opts.locked ? secpPublicKey(opts.locked.privkey) : undefined;
  /** Secrets of locked proofs already accepted, kept until their lock expires (after that they are refused anyway). */
  const seen = {
    has: (secret: string) => seenT.has(secret),
    add: (secret: string) => seenT.put(secret, 1, lockExpiry(secret) + 86_400),
  };
  const recovered = await dw.recover(wallet, new Set(purse.map((p) => p.secret))).catch((e) => (log(`error: recovering unsaved proofs: ${(e as Error).message}`), []));
  if (recovered.length) {
    db.atomic(() => {
      setPurse([...purse, ...recovered]);
      dw.markSaved();
    });
    log(`recovered ${recovered.reduce((t, p) => t + p.amount.toNumber(), 0)} ${unit} the mint had paid us but we had not saved (NUT-09 restore)`);
  }
  let queue: Proof[] = proofsIn(queueT);
  stats.pendingLocked = queue.length;
  if (purse.length || queue.length || referrals.size())
    log(`restored from ${db.path}: ${purse.reduce((t, p) => t + p.amount.toNumber(), 0)} ${unit} in the purse, ${queue.length} locked proofs to redeem, commission owed to ${referrals.size()} sites`);

  const redeem = (token: Parameters<Wallet['receive']>[0], privkey?: string) => serial(() => redeemNow(token, privkey));
  async function redeemNow(token: Parameters<Wallet['receive']>[0], privkey?: string) {
    stats.mintRedemptions++;
    const received = await wallet.receive(token, privkey ? { privkey } : undefined);
    if (crashOnce) {
      crashOnce = false;
      throw new Error('simulated crash after the mint answered');
    }
    db.atomic(() => {
      setPurse([...purse, ...received]);
      dw.markSaved();
    });
    const amount = received.reduce((s, p) => s + p.amount.toNumber(), 0);
    stats.earned += amount;
    if (opts.earningsFile) await appendFile(opts.earningsFile, JSON.stringify(serializeProofs(received)) + '\n', { mode: 0o600 });
    return amount;
  }

  /** Redeem queued locked proofs in one swap. Must run well before their refund locktimes. */
  async function flush() {
    if (!opts.locked || queue.length === 0) return;
    const batch = queue;
    queue = [];
    stats.pendingLocked = 0;
    try {
      const amount = await redeem(batch, opts.locked.privkey);
      db.atomic(() => batch.forEach((p) => queueT.delete(p.secret)));
      log(`redeemed ${batch.length} locked proofs in one swap: +${amount} ${unit}`);
    } catch (e) {
      // Proofs the mint says are spent were redeemed before a crash (or
      // refunded by the viewer after their lock): retrying cannot help.
      const states = await wallet.checkProofsStates(batch).catch(() => []);
      const spent = new Set(batch.filter((_, i) => states[i]?.state === 'SPENT').map((p) => p.secret));
      if (spent.size) db.atomic(() => spent.forEach((sec) => queueT.delete(sec)));
      queue.push(...batch.filter((p) => !spent.has(p.secret)));
      stats.pendingLocked = queue.length;
      log(`error: batch redemption failed${spent.size ? ` (${spent.size} proofs already spent, dropped)` : ''}: ${(e as Error).message}`);
    }
  }
  const flushTimer = opts.locked ? setInterval(() => void flush(), opts.locked.flushMs ?? 30_000) : undefined;
  flushTimer?.unref();

  // ---- what release agents sold for us
  const collectedT = db.table<1>('release-collected');
  async function collectRelease() {
    if (!opts.releaseAgents || !opts.locked || !lockedPubkey) return;
    for (const url of opts.releaseAgents.urls()) {
      try {
        const r = (await (await fetch(`${url}/release/owed/${lockedPubkey}`, { signal: AbortSignal.timeout(5000) })).json()) as { proofs: string[] };
        const proofs = deserializeProofs(r.proofs).filter((p) => !collectedT.has(p.secret));
        if (!proofs.length) continue;
        const amount = await redeem(proofs, opts.locked.privkey);
        db.atomic(() => proofs.forEach((p) => collectedT.put(p.secret, 1, lockExpiry(p.secret) + 86_400)));
        stats.releaseCollected += amount;
        log(`collected ${proofs.length} payments for key shares from release agent ${url}: +${amount} ${unit}`);
      } catch (e) {
        log(`error: collecting from release agent ${url}: ${(e as Error).message}`);
      }
    }
  }
  const releaseTimer = opts.releaseAgents ? setInterval(() => void collectRelease(), opts.releaseAgents.everyMs ?? 60_000) : undefined;
  releaseTimer?.unref();

  // ---- payment channels (shared with any service that sells per request)
  const channelSk = opts.channels ? (opts.channels.privkey ?? opts.locked?.privkey) : undefined;
  if (opts.channels && !channelSk) throw new Error('channels need a receiver key (channels.privkey or locked.privkey)');
  /** Pay a watchtower's fee from the purse (undefined if the purse cannot cover it and the swap fee). */
  const payTowerFee = (amount: number) =>
    serial(async () => {
      const have = purse.reduce((t, p) => t + p.amount.toNumber(), 0);
      if (have < amount + wallet.getFeesForProofs(purse).toNumber()) return undefined;
      const { keep, send: out } = await wallet.ops.send(amount, purse).includeFees(true).run();
      db.atomic(() => {
        setPurse(keep);
        dw.markSaved();
      });
      log(`paid a watchtower ${amount} ${unit} to watch a channel`);
      return getEncodedToken({ mint: opts.mintUrl, unit, proofs: out });
    });
  const watchtower = opts.channels?.watchtower && { ...opts.channels.watchtower, payFee: payTowerFee };
  const receiver = opts.channels && channelSk
    ? startChannelReceiver({ ...opts.channels, watchtower, wallet, mintUrl: opts.mintUrl, unit, privkey: channelSk, stats, items: 'keys', log, db, collect: (proofs, sk) => redeem(proofs, sk) })
    : undefined;

  const cache = new Map<string, { manifest: SignedManifest['manifest']; keys: string[]; terms: ContentTerms }>();
  async function load(contentId: string) {
    if (!/^[0-9a-f]{32}$/.test(contentId)) return undefined;
    if (cache.has(contentId)) return cache.get(contentId);
    try {
      const signed = JSON.parse(await readFile(join(opts.outDir, 'public', contentId, 'manifest.json'), 'utf8')) as SignedManifest;
      const { keys } = JSON.parse(await readFile(join(opts.outDir, 'private', contentId, 'keys.json'), 'utf8')) as { keys: string[] };
      const terms = await readFile(join(opts.outDir, 'private', contentId, 'terms.json'), 'utf8').then((t) => JSON.parse(t) as ContentTerms, (): ContentTerms => ({}));
      const entry = { manifest: signed.manifest, keys, terms };
      cache.set(contentId, entry);
      return entry;
    } catch {
      return undefined;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    // Nothing leaves before the state it depends on is on disk (group commit: one flush per few ms, not per key).
    const send = async (status: number, body: string | Buffer, headers: Record<string, string> = {}) => {
      await db.durable();
      res.writeHead(status, { ...CORS, ...headers });
      res.end(body);
    };
    if (req.method === 'OPTIONS') return send(204, '');
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path.startsWith('/channel/') && receiver && (await receiver.route(req, path, send))) return;
    if (path === '/channel/info') return send(404, 'no channels here');
    if (path === '/referrals/claim' && req.method === 'POST') return claim(req, send);
    const owed = /^\/referrals\/([0-9a-f]{64})$/.exec(path);
    if (owed && req.method === 'GET') {
      const r = referrals.get(owed[1]!) ?? { owedMsat: 0, paid: 0 };
      return send(200, JSON.stringify(r), { 'Content-Type': 'application/json' });
    }
    const m = /^\/content\/([^/]+)\/key\/(\d+)$/.exec(new URL(req.url ?? '/', 'http://x').pathname);
    if (req.method !== 'GET' || !m) return send(404, 'not found');
    const content = await load(m[1]!);
    const index = Number(m[2]);
    const seg = content?.manifest.segments[index];
    const key = content?.keys[index];
    if (!content || !seg || !key) return send(404, 'unknown content or segment');

    const request = new PaymentRequest(
      undefined,
      `${m[1]}:${index}:${randomBytes(4).toString('hex')}`,
      seg.price,
      unit,
      [opts.mintUrl],
      `key ${index} of ${content.manifest.title}`,
      true,
      // Advertise that proofs locked to us are accepted (and preferred).
      lockedPubkey ? { kind: 'P2PK', data: lockedPubkey } : undefined,
    );
    const unlockedRequest = new PaymentRequest(undefined, request.id, seg.price, unit, [opts.mintUrl], undefined, true);

    const channelHeader = req.headers['x-ppk-channel'];
    if (typeof channelHeader === 'string' && receiver) {
      // Channel payment: one signature, checked offline; no mint call.
      const err = await receiver.pay(channelHeader, path, `${m[1]}/${index}`, seg.price);
      if (err) {
        stats.rejected++;
        return send(400, err);
      }
      stats.keysSold++;
      log(`sold key ${m[1]!.slice(0, 8)}…/${index} for ${seg.price} ${unit} by channel signature (offline)`);
    } else {
      const tokenHeader = req.headers['x-cashu'];
      const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
      if (!token) return send(402, 'payment required', { 'X-Cashu': request.toEncodedCreqA(), ...(receiver ? { 'X-PPK-Channels': '/channel/info' } : {}) });

      // NUT-24: wrong mint, wrong unit or insufficient amount => 400.
      let meta;
      try {
        meta = getTokenMetadata(token);
      } catch {
        stats.rejected++;
        return send(400, 'malformed token');
      }
      if (meta.mint.replace(/\/$/, '') !== opts.mintUrl.replace(/\/$/, '') || meta.unit !== unit) {
        stats.rejected++;
        return send(400, 'token from unaccepted mint or unit');
      }
      try {
        const decoded = wallet.decodeToken(token);
        const allLocked = decoded.proofs.length > 0 && decoded.proofs.every((p) => p.secret.startsWith('["P2PK"'));
        if (opts.locked && lockedPubkey && allLocked) {
          // Offline path: no mint call now; the proof is only spendable by us.
          const check = await acceptLockedProofs(wallet, decoded.proofs, {
            creatorPubkey: lockedPubkey,
            minLockSeconds: opts.locked.minLockSeconds ?? 600,
            seen,
          });
          if (!check.ok || check.amount < seg.price) {
            stats.rejected++;
            return send(400, check.ok ? 'insufficient amount' : check.reason);
          }
          // Stored before the key goes out: these proofs are the payment.
          db.atomic(() => serializeProofs(decoded.proofs).forEach((v, i) => queueT.put(decoded.proofs[i]!.secret, v)));
          queue.push(...decoded.proofs);
          stats.pendingLocked = queue.length;
          stats.keysSold++;
          log(`sold key ${m[1]!.slice(0, 8)}…/${index} for a locked ${check.amount} ${unit} proof (offline)`);
          if (queue.length >= (opts.locked.batchSize ?? 50)) void flush();
        } else {
          if (!wallet.isPaymentRequestSatisfied(unlockedRequest, decoded.proofs)) {
            stats.rejected++;
            return send(400, 'insufficient amount');
          }
          // Online path: redeeming now is what makes the payment final and makes
          // a replayed or double-spent token fail.
          const amount = await redeem(decoded);
          stats.keysSold++;
          log(`sold key ${m[1]!.slice(0, 8)}…/${index} for ${amount} ${unit}`);
        }
      } catch (e) {
        stats.rejected++;
        return send(400, `payment rejected: ${(e as Error).message}`);
      }
    }

    // Referral commission: credited only if the creator's terms for this video
    // allow it for this site, and never more than the creator's maximum.
    const extra: Record<string, string> = {};
    const referrer = String(req.headers['x-ppk-referrer'] ?? '');
    const asked = Number(req.headers['x-ppk-commission'] ?? 0);
    const terms = content.terms.commission;
    if (/^[0-9a-f]{64}$/.test(referrer) && asked > 0 && terms && terms.max > 0 && (!terms.sites?.length || terms.sites.includes(referrer))) {
      const percent = Math.min(asked, terms.max);
      const msat = Math.floor((seg.price * 1000 * percent) / 100);
      const r = referrals.get(referrer) ?? { owedMsat: 0, paid: 0 };
      r.owedMsat += msat;
      referrals.put(referrer, r);
      stats.commissionCreditedMsat += msat;
      extra['X-PPK-Commission-Credited'] = String(msat);
      log(`credited ${msat} msat (${percent}%) to referring site ${referrer.slice(0, 8)}`);
    }

    let keyBytes = Buffer.from(key, 'hex');
    if (opts.cheatFromSegment !== undefined && index >= opts.cheatFromSegment) keyBytes = randomBytes(16);
    return send(200, keyBytes, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', ...extra });
  }

  /**
   * A site collects what it is owed. It proves it is the site (a signed event
   * from its Nostr key) and names a key to lock the payout to, so the payout
   * is useless to anyone who intercepts it. The creator pays the swap fees.
   */
  async function claim(req: IncomingMessage, send: (s: number, b: string, h?: Record<string, string>) => void) {
    const json = { 'Content-Type': 'application/json' };
    const auth = httpAuth(req.headers.authorization, 'POST', '/referrals/claim');
    if (typeof auth === 'string') return send(401, JSON.stringify({ error: auth }), json);
    const payout = auth.tags.find((t) => t[0] === 'payout')?.[1] ?? '';
    if (!/^0[23][0-9a-f]{64}$/.test(payout)) return send(400, JSON.stringify({ error: 'payout must be a compressed secp256k1 public key' }), json);
    const r = referrals.get(auth.pubkey) ?? { owedMsat: 0, paid: 0 };
    const sats = Math.floor(r.owedMsat / 1000);
    if (sats < 1) return send(200, JSON.stringify({ paid: 0, owedMsat: r.owedMsat }), json);
    await flush();
    // Channel income is only cash once a channel closes. If we are short,
    // close idle channels (largest first) to raise it; otherwise the
    // commission stays owed until the next close.
    const have = () => purse.reduce((t, p) => t + p.amount.toNumber(), 0);
    await receiver?.closeIdle(() => have() > sats, (opts.channels?.idleSec ?? 20) * 1000);
    try {
      const lock = new P2PKBuilder().addLockPubkey(payout).toOptions();
      const token = await serial(async () => {
        const { keep, send: out } = await wallet.ops.send(sats, purse).asP2PK(lock).includeFees(true).run();
        const t = getEncodedToken({ mint: opts.mintUrl, unit, proofs: out });
        r.owedMsat -= sats * 1000;
        r.paid += sats;
        // The payout is kept with the debt: if this answer never reaches the
        // site, GET /referrals/<site> shows it again (only the site can spend it).
        r.lastPayout = t;
        db.atomic(() => {
          setPurse(keep);
          referrals.put(auth.pubkey, r);
          dw.markSaved();
        });
        return t;
      });
      stats.commissionPaid += sats;
      log(`paid ${sats} ${unit} commission to site ${auth.pubkey.slice(0, 8)}, locked to its payout key`);
      return send(200, JSON.stringify({ paid: sats, token, owedMsat: r.owedMsat }), json);
    } catch (e) {
      return send(503, JSON.stringify({ error: `cannot pay out yet: ${(e as Error).message}`, owedMsat: r.owedMsat }), json);
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      log(`error: ${(e as Error).message}`);
      if (!res.headersSent) res.writeHead(500, CORS);
      res.end();
    });
  });
  const host = opts.host ?? '127.0.0.1';
  await new Promise<void>((r) => server.listen(opts.port ?? 0, host, r));
  const addr = server.address();
  const url = `http://${host}:${typeof addr === 'object' && addr ? addr.port : opts.port}`;
  return {
    server,
    url,
    stats,
    /** Ecash the key server holds (redeemed earnings not yet paid out), in its unit. */
    purse: () => purse.reduce((t, p) => t + p.amount.toNumber(), 0),
    flush,
    collectRelease,
    closeExpiringChannels: async () => receiver?.closeExpiring(),
    checkChannelOutputs: async () => receiver?.checkOutputs(),
    uploadToTower: async () => receiver?.uploadToTower(),
    close: async () => {
      if (flushTimer) clearInterval(flushTimer);
      if (releaseTimer) clearInterval(releaseTimer);
      receiver?.stop();
      await flush();
      await new Promise<void>((r) => server.close(() => r()));
      db.close();
    },
  };
}
