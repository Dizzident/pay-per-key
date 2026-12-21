import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { P2PKBuilder, PaymentRequest, Wallet, deserializeProofs, getEncodedToken, getTokenMetadata, serializeProofs, type Proof } from '@cashu/cashu-ts';
import { verifyEvent, type Event as NostrEvent } from 'nostr-tools/pure';
import { acceptLockedProofs, secpPublicKey } from './locked.ts';
import { checkFunding, parsePayHeader, type ChannelOffer, type ChannelParams, type Commitments } from './channel.ts';
import { verifyCloseRequest } from './channel-payer.ts';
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
  };
  /** TEST ONLY: serve a wrong key for segments >= this index, to exercise the viewer's defences. */
  cheatFromSegment?: number;
  log?: (msg: string) => void;
}

export interface KeyServerStats {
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

/** How long an exact retry of a channel payment is served the same key free. */
const RETRY_MS = 120_000;

function readBody(req: IncomingMessage, limit = 1 << 20): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) reject(new Error('body too large'));
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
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
export async function startKeyServer(opts: KeyServerOptions): Promise<{ server: Server; url: string; stats: KeyServerStats; flush: () => Promise<void>; closeExpiringChannels: () => Promise<void>; close: () => Promise<void> }> {
  const unit = opts.unit ?? 'sat';
  const log = opts.log ?? (() => {});
  const wallet = new Wallet(opts.mintUrl, { unit });
  await wallet.loadMint();
  const stats: KeyServerStats = { keysSold: 0, earned: 0, rejected: 0, mintRedemptions: 0, pendingLocked: 0, commissionCreditedMsat: 0, commissionPaid: 0, channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0 };
  /** Redeemed proofs the key server holds (its float for paying commissions). */
  let purse: Proof[] = [];
  /** Commission owed per referring site (by Nostr pubkey). */
  const referrals = new Map<string, { owedMsat: number; paid: number }>();
  const lockedPubkey = opts.locked ? secpPublicKey(opts.locked.privkey) : undefined;
  const seen = new Set<string>();
  let queue: Proof[] = [];

  async function redeem(token: Parameters<Wallet['receive']>[0], privkey?: string) {
    stats.mintRedemptions++;
    const received = await wallet.receive(token, privkey ? { privkey } : undefined);
    purse.push(...received);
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
      log(`redeemed ${batch.length} locked proofs in one swap: +${amount} ${unit}`);
    } catch (e) {
      queue.push(...batch);
      stats.pendingLocked = queue.length;
      log(`error: batch redemption failed: ${(e as Error).message}`);
    }
  }
  const flushTimer = opts.locked ? setInterval(() => void flush(), opts.locked.flushMs ?? 30_000) : undefined;
  flushTimer?.unref();

  // ---- payment channels
  const channelSk = opts.channels ? (opts.channels.privkey ?? opts.locked?.privkey) : undefined;
  if (opts.channels && !channelSk) throw new Error('channels need a receiver key (channels.privkey or locked.privkey)');
  interface OpenChannel {
    params: ChannelParams;
    cm: Commitments;
    /** Latest balance the sender signed, and its signature. */
    balance: number;
    sig?: string;
    /** Value of the keys already released against it. */
    consumed: number;
    /** Keys sold on this channel, and when (an exact retry within RETRY_MS is served free). */
    bought: Map<string, number>;
    sales: number;
    lastPaid: number;
    closed?: { balance: number; sender: { amount: number; sig: unknown }[] };
  }
  const channels = new Map<string, OpenChannel>();
  /** Funding proofs already used by a channel (until it expires), so one funding cannot back two channels. */
  const fundingSeen = new Set<string>();
  const offer = (): ChannelOffer => {
    const ks = wallet.getKeyset();
    return {
      receiver: secpPublicKey(channelSk!),
      mint: opts.mintUrl,
      unit,
      keysetId: ks.id,
      feePpk: ks.fee,
      minLifetime: opts.channels?.minLifetime ?? 600,
      maxLifetime: opts.channels?.maxLifetime ?? 7 * 86400,
      maxCapacity: opts.channels?.maxCapacity ?? 1_000_000,
    };
  };

  /** Execute the latest commitment at the mint (one swap) and sweep our outputs (one more). */
  async function closeChannel(id: string, why: string, final?: { balance: number; sig: string }) {
    const ch = channels.get(id);
    if (!ch || ch.closed) return ch?.closed;
    // The viewer may settle for less than it signed (credit it prepaid but did
    // not use), never for less than the keys it actually bought.
    if (final && final.balance >= ch.consumed && final.balance < ch.balance && ch.cm.verify(final.balance, final.sig)) {
      log(`channel ${id.slice(0, 8)}: closing at ${final.balance} ${unit} used instead of ${ch.balance} signed (unused credit back to the viewer)`);
      ch.balance = final.balance;
      ch.sig = final.sig;
    }
    if (ch.balance === 0 || !ch.sig) {
      ch.closed = { balance: 0, sender: [] }; // nothing to claim: the sender refunds after expiry
      return ch.closed;
    }
    stats.mintRedemptions++;
    const out = await ch.cm.close(wallet, ch.balance, ch.sig, channelSk!);
    ch.closed = { balance: ch.balance, sender: out.sender };
    stats.channelsClosed++;
    const net = await redeem(out.receiver, channelSk!);
    log(`closed channel ${id.slice(0, 8)} (${why}): ${ch.balance} ${unit} over ${ch.sales} keys, +${net} ${unit} after fees, two mint swaps in all`);
    return ch.closed;
  }
  async function closeExpiring() {
    const now = Math.floor(Date.now() / 1000);
    const margin = opts.channels?.closeMarginSec ?? 300;
    for (const [id, ch] of channels) {
      if (!ch.closed && ch.params.expiry - now <= margin) await closeChannel(id, 'expiring').catch((e) => log(`error: closing ${id.slice(0, 8)}: ${(e as Error).message}`));
    }
  }
  const channelTimer = opts.channels ? setInterval(() => void closeExpiring(), opts.channels.checkMs ?? 30_000) : undefined;
  channelTimer?.unref();

  async function channelRoute(req: IncomingMessage, path: string, send: (s: number, b: string, h?: Record<string, string>) => void): Promise<boolean> {
    const json = { 'Content-Type': 'application/json' };
    if (path === '/channel/info' && req.method === 'GET') {
      if (!channelSk) return send(404, 'no channels here'), true;
      return send(200, JSON.stringify(offer()), json), true;
    }
    if (!channelSk) return false;
    if (path === '/channel/open' && req.method === 'POST') {
      let body: { params: ChannelParams; funding: string[] };
      try {
        body = JSON.parse(await readBody(req)) as typeof body;
      } catch {
        return send(400, JSON.stringify({ error: 'malformed request' }), json), true;
      }
      const funding = deserializeProofs(body.funding ?? []);
      if (funding.some((p) => fundingSeen.has(p.secret))) return send(409, JSON.stringify({ error: 'funding already used by another channel' }), json), true;
      const check = await checkFunding(wallet, body.params, funding, { receiverSk: channelSk, offer: offer() });
      if (!check.ok) {
        stats.rejected++;
        return send(400, JSON.stringify({ error: check.reason }), json), true;
      }
      const id = check.commitments.id;
      if (channels.has(id)) return send(409, JSON.stringify({ error: 'channel already open' }), json), true;
      for (const p of funding) fundingSeen.add(p.secret);
      channels.set(id, { params: body.params, cm: check.commitments, balance: 0, consumed: 0, bought: new Map(), sales: 0, lastPaid: Date.now() });
      stats.channelsOpened++;
      log(`opened channel ${id.slice(0, 8)}: up to ${body.params.capacity} ${unit} until ${new Date(body.params.expiry * 1000).toISOString().slice(11, 19)}, checked offline`);
      return send(200, JSON.stringify({ id }), json), true;
    }
    const m = /^\/channel\/([0-9a-f]{64})(\/close)?$/.exec(path);
    if (!m) return false;
    const ch = channels.get(m[1]!);
    if (!ch) return send(404, JSON.stringify({ error: 'unknown channel' }), json), true;
    if (!m[2] && req.method === 'GET') {
      return send(200, JSON.stringify({ balance: ch.balance, consumed: ch.consumed, capacity: ch.params.capacity, expiry: ch.params.expiry, closed: ch.closed ?? null }), json), true;
    }
    if (m[2] && req.method === 'POST') {
      // Only the sender may ask for an early close (it gets its change back now).
      let sig = '';
      let final: { balance: number; sig: string } | undefined;
      try {
        ({ sig, final } = JSON.parse(await readBody(req)) as { sig: string; final?: { balance: number; sig: string } });
      } catch {
        /* fall through */
      }
      if (!verifyCloseRequest(m[1]!, sig, ch.params.sender)) return send(401, JSON.stringify({ error: 'close must be signed by the sender' }), json), true;
      try {
        const closed = await closeChannel(m[1]!, 'asked by the viewer', final);
        return send(200, JSON.stringify(closed), json), true;
      } catch (e) {
        return send(503, JSON.stringify({ error: `cannot close yet: ${(e as Error).message}` }), json), true;
      }
    }
    return false;
  }

  /** Pay for one key from a channel. Returns an error message, or undefined if paid. */
  async function channelPay(header: string, path: string, contentId: string, index: number, price: number): Promise<string | undefined> {
    const p = parsePayHeader(header);
    if (!p) return 'malformed X-PPK-Channel header';
    const ch = channels.get(p.id);
    if (!ch) return 'unknown channel (open it first)';
    if (ch.closed) return 'channel closed';
    const item = `${contentId}/${index}`;
    // A lost response retried with the same balance gets the key again. Any
    // payment that covers a new purchase is charged, even for a key sold
    // before, so a site cannot pay once for many viewers this way.
    const sold = ch.bought.get(item);
    if (sold && Date.now() - sold < RETRY_MS && p.balance < ch.consumed + price) return undefined;
    if (p.balance > ch.params.capacity) return 'balance above capacity';
    if (p.balance < ch.consumed + price) return `balance must cover ${ch.consumed + price} ${unit}`;
    if (p.balance > ch.balance) {
      // A new, higher balance: one Schnorr check.
      if (!ch.cm.verify(p.balance, p.sig)) return 'bad channel signature';
      stats.channelSignatures++;
      ch.balance = p.balance;
      ch.sig = p.sig;
    } else {
      // Paid from credit the viewer signed earlier ("signing ahead"): the
      // request must carry the code only the viewer and we can compute.
      if (p.balance !== ch.balance || p.sig !== ch.sig) return 'stale balance';
      if (!p.code || p.code !== ch.cm.requestCode(path, p.balance)) return 'missing or wrong request code';
    }
    ch.consumed += price;
    ch.bought.set(item, Date.now());
    ch.sales++;
    ch.lastPaid = Date.now();
    stats.channelPayments++;
    return undefined;
  }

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
    const send = (status: number, body: string | Buffer, headers: Record<string, string> = {}) => {
      res.writeHead(status, { ...CORS, ...headers });
      res.end(body);
    };
    if (req.method === 'OPTIONS') return send(204, '');
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path.startsWith('/channel/') && (await channelRoute(req, path, send))) return;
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
    if (typeof channelHeader === 'string' && channelSk) {
      // Channel payment: one signature, checked offline; no mint call.
      const err = await channelPay(channelHeader, path, m[1]!, index, seg.price);
      if (err) {
        stats.rejected++;
        return send(400, err);
      }
      stats.keysSold++;
      log(`sold key ${m[1]!.slice(0, 8)}…/${index} for ${seg.price} ${unit} by channel signature (offline)`);
    } else {
      const tokenHeader = req.headers['x-cashu'];
      const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
      if (!token) return send(402, 'payment required', { 'X-Cashu': request.toEncodedCreqA(), ...(channelSk ? { 'X-PPK-Channels': '/channel/info' } : {}) });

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
      referrals.set(referrer, r);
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
    const idleMs = (opts.channels?.idleSec ?? 20) * 1000;
    const idle = [...channels].filter(([, c]) => !c.closed && c.balance > 0 && Date.now() - c.lastPaid >= idleMs).sort(([, a], [, b]) => b.balance - a.balance);
    for (const [id] of idle) {
      if (have() > sats) break;
      await closeChannel(id, 'idle, to pay a commission').catch((e) => log(`error: closing ${id.slice(0, 8)}: ${(e as Error).message}`));
    }
    try {
      const lock = new P2PKBuilder().addLockPubkey(payout).toOptions();
      const { keep, send: out } = await wallet.ops.send(sats, purse).asP2PK(lock).includeFees(true).run();
      purse = keep;
      r.owedMsat -= sats * 1000;
      r.paid += sats;
      referrals.set(auth.pubkey, r);
      stats.commissionPaid += sats;
      log(`paid ${sats} ${unit} commission to site ${auth.pubkey.slice(0, 8)}, locked to its payout key`);
      return send(200, JSON.stringify({ paid: sats, token: getEncodedToken({ mint: opts.mintUrl, unit, proofs: out }), owedMsat: r.owedMsat }), json);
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
    flush,
    closeExpiringChannels: closeExpiring,
    close: async () => {
      if (flushTimer) clearInterval(flushTimer);
      if (channelTimer) clearInterval(channelTimer);
      await flush();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
