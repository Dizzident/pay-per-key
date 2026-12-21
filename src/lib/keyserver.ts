import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { P2PKBuilder, PaymentRequest, Wallet, getEncodedToken, getTokenMetadata, serializeProofs, type Proof } from '@cashu/cashu-ts';
import { verifyEvent, type Event as NostrEvent } from 'nostr-tools/pure';
import { acceptLockedProofs, secpPublicKey } from './locked.ts';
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
  'Access-Control-Allow-Headers': 'X-Cashu, X-PPK-Referrer, X-PPK-Commission, Authorization, Content-Type',
  'Access-Control-Expose-Headers': 'X-Cashu, X-PPK-Commission-Credited',
};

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
export async function startKeyServer(opts: KeyServerOptions): Promise<{ server: Server; url: string; stats: KeyServerStats; flush: () => Promise<void>; close: () => Promise<void> }> {
  const unit = opts.unit ?? 'sat';
  const log = opts.log ?? (() => {});
  const wallet = new Wallet(opts.mintUrl, { unit });
  await wallet.loadMint();
  const stats: KeyServerStats = { keysSold: 0, earned: 0, rejected: 0, mintRedemptions: 0, pendingLocked: 0, commissionCreditedMsat: 0, commissionPaid: 0 };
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

    const tokenHeader = req.headers['x-cashu'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    if (!token) return send(402, 'payment required', { 'X-Cashu': request.toEncodedCreqA() });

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
    close: async () => {
      if (flushTimer) clearInterval(flushTimer);
      await flush();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
