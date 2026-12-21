import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { PaymentRequest, Wallet, getTokenMetadata, serializeProofs, type Proof } from '@cashu/cashu-ts';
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
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'X-Cashu',
  'Access-Control-Expose-Headers': 'X-Cashu',
};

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
  const stats: KeyServerStats = { keysSold: 0, earned: 0, rejected: 0, mintRedemptions: 0, pendingLocked: 0 };
  const lockedPubkey = opts.locked ? secpPublicKey(opts.locked.privkey) : undefined;
  const seen = new Set<string>();
  let queue: Proof[] = [];

  async function redeem(token: Parameters<Wallet['receive']>[0], privkey?: string) {
    stats.mintRedemptions++;
    const received = await wallet.receive(token, privkey ? { privkey } : undefined);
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

  const cache = new Map<string, { manifest: SignedManifest['manifest']; keys: string[] }>();
  async function load(contentId: string) {
    if (!/^[0-9a-f]{32}$/.test(contentId)) return undefined;
    if (cache.has(contentId)) return cache.get(contentId);
    try {
      const signed = JSON.parse(await readFile(join(opts.outDir, 'public', contentId, 'manifest.json'), 'utf8')) as SignedManifest;
      const { keys } = JSON.parse(await readFile(join(opts.outDir, 'private', contentId, 'keys.json'), 'utf8')) as { keys: string[] };
      const entry = { manifest: signed.manifest, keys };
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

    let keyBytes = Buffer.from(key, 'hex');
    if (opts.cheatFromSegment !== undefined && index >= opts.cheatFromSegment) keyBytes = randomBytes(16);
    return send(200, keyBytes, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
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
