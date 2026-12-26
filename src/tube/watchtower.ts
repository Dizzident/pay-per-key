/**
 * A watchtower (T2): closes a creator's payment channels before they expire,
 * while the creator's key server is down.
 *
 * A channel must be closed before its expiry, or the payer can take all of it
 * back. The receiver hands the tower, for each channel, the close itself: a
 * complete mint swap request for the latest balance, signed by both parties
 * (SIG_ALL). Its outputs are deterministic and blinded to the parties, so
 * submitting it can only pay them; the receiver gets its proofs later from
 * the mint (NUT-09 restore), with or without the tower's help. The tower
 * never holds a key or a proof it could spend. Ordinary and rerandomized
 * closes are the same to the tower (see SwapRequest).
 *
 * Who may write: a creator registers an account key once (paying the tower's
 * fee). Every later upload is signed by that key and lands in that account's
 * namespace, so a payer, who knows the channel id, cannot replace the close
 * with a stale or broken one. Within an account, only a higher balance
 * replaces a stored close.
 *
 *   GET  /tower/info
 *   POST /tower/<account>/<channelId>   { balance, closeBy, swap, sig } + X-Cashu for a new channel
 *   GET  /tower/<account>/<channelId>   status: waiting | submitted | closed-by-owner | failed
 */
import { readBody } from '../lib/channel-receiver.ts';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { MintOperationError, getTokenMetadata } from '@cashu/cashu-ts';
import { StateDb } from '../lib/state-db.ts';
import { InFlight, endConnections } from '../lib/in-flight.ts';
import { aboutPayment, limitedBy, restMs } from '../lib/mint-manners.ts';
import { MintPurse } from '../lib/mint-purse.ts';

/**
 * A mint swap request, as POSTed to /v1/swap. The close of a rerandomized
 * channel carries `rerandomize: true` (NUT-03 PR #463): the mint then signs
 * fresh points derived from its own randomness R, which the receiver later
 * reads from NUT-07 to restore its outputs. The tower posts it as is.
 */
export interface SwapRequest {
  inputs: unknown[];
  outputs: unknown[];
  rerandomize?: boolean;
}

export interface TowerUpload {
  balance: number;
  /** Unix time by which the tower submits, unless replaced by an even later upload of a higher balance. */
  closeBy: number;
  swap: SwapRequest;
  /** BIP-340 signature by the account key over towerDigest(). */
  sig: string;
}

export const towerDigest = (channelId: string, u: Omit<TowerUpload, 'sig'>) =>
  sha256(utf8ToBytes(JSON.stringify(['ppk-tower', channelId, u.balance, u.closeBy, u.swap])));

/** The creator's side: sign an upload with the account key (x-only pubkey = schnorr.getPublicKey(sk)). */
export function signTowerUpload(accountSk: string, channelId: string, u: Omit<TowerUpload, 'sig'>): TowerUpload {
  return { ...u, sig: bytesToHex(schnorr.sign(towerDigest(channelId, u), hexToBytes(accountSk))) };
}
export const towerAccount = (accountSk: string) => bytesToHex(schnorr.getPublicKey(hexToBytes(accountSk)));

type Record_ = TowerUpload & { status: 'waiting' | 'submitted' | 'closed-by-owner' | 'failed'; detail?: string; at?: number; tries?: number; next?: number };
/** A close that the mint has not decided is handed in again for so long after its time (the payer may not have asked for its money back). */
const KEEP_TRYING_SEC = 7 * 86_400;

export interface WatchtowerOptions {
  name: string;
  dir: string;
  mintUrl: string;
  unit?: string;
  /** Fee per channel watched, in `unit` (paid once, with the first upload). */
  fee: number;
  port?: number;
  host?: string;
  checkMs?: number;
  log?: (msg: string) => void;
}

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'X-Cashu, Content-Type' };

/** The form of a swap (what it is worth only the mint can say, when it is due). */
function isSwap(x: unknown): x is SwapRequest {
  const list = (ps: unknown, texts: string[]) =>
    Array.isArray(ps) && ps.length > 0 && ps.length <= 1000 && ps.every((p: Record<string, unknown> | null) => !!p && Number.isSafeInteger(Number(p.amount)) && Number(p.amount) > 0 && texts.every((k) => typeof p[k] === 'string'));
  const s = x as { inputs?: unknown; outputs?: unknown } | null | undefined;
  return !!s && list(s.inputs, ['id', 'secret', 'C']) && list(s.outputs, ['id', 'B_']);
}

/** Does this answer to a swap decide it? Only the mint's own codes do (`aboutPayment`). */
function final(status: number, text: string): boolean {
  if (status !== 400) return false;
  try {
    const x = JSON.parse(text) as { code?: unknown; detail?: unknown };
    return typeof x.code === 'number' && aboutPayment(new MintOperationError(x.code, String(x.detail)));
  } catch {
    return false;
  }
}

export async function startWatchtower(o: WatchtowerOptions) {
  const unit = o.unit ?? 'sat';
  const log = o.log ?? (() => {});
  await mkdir(o.dir, { recursive: true, mode: 0o700 });
  const db = new StateDb(join(o.dir, 'state.db'));
  db.prune();
  /** Requests and submissions in flight: close() waits for them before the db closes (lib/in-flight.ts). */
  const work = new InFlight(log);
  const watched = db.table<Record_>('watched');
  const stats = { watching: 0, submitted: 0, closedByOwner: 0, failed: 0, earned: 0 };
  const count = () => (stats.watching = watched.all().filter(([, r]) => r.status === 'waiting').length);
  count();
  /** The fees it earned. */
  const purse = await MintPurse.open(db.scoped('fees:'), o.mintUrl, { unit, primary: true, hooks: { log, stats: { mintRedemptions: 0, earned: 0, mintMoves: 0, moveFees: 0 } } });

  /** The close in the keyset the mint uses now, if that is another: the signatures in it are of the amounts, not of the keyset. */
  async function inKeysetNow(r: Record_): Promise<boolean> {
    if (!(await purse.wallet.loadMint(true).then(() => true, () => false))) return false;
    const id = purse.wallet.keysetId;
    if ((r.swap.outputs as { id: string }[]).every((x) => x.id === id)) return false;
    r.swap = { ...r.swap, outputs: (r.swap.outputs as object[]).map((x) => ({ ...x, id })) };
    return true;
  }
  async function submit(key: string, r: Record_, again = false): Promise<void> {
    try {
      const res = await fetch(`${o.mintUrl.replace(/\/$/, '')}/v1/swap`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(r.swap), signal: AbortSignal.timeout(15_000) });
      const text = await res.text();
      if (res.ok) {
        Object.assign(r, { status: 'submitted', at: Date.now(), detail: 'the mint accepted the close' });
        stats.submitted++;
        log(`closed channel ${key.split('/')[1]!.slice(0, 12)}… at balance ${r.balance} for its owner (before its expiry)`);
      } else if (res.status === 429) {
        limitedBy(o.mintUrl, Number(res.headers.get('retry-after') ?? 0) * 1000 || 0);
        r.detail = 'the mint limits how often it is asked'; // stays waiting, as the others do
      } else if (!again && /"code":\s*1200[12]\b/.test(text) && (await inKeysetNow(r))) {
        return await submit(key, r, true);
      } else if (/already spent|11001|spent/i.test(text)) {
        // The owner (or a payer's refund) got there first: nothing to do.
        Object.assign(r, { status: 'closed-by-owner', at: Date.now(), detail: text.slice(0, 200) });
        stats.closedByOwner++;
      } else if (!final(res.status, text) && Date.now() / 1000 < r.closeBy + KEEP_TRYING_SEC) {
        // A fault of the mint's, or of something in front of it, says nothing of this close.
        const tries = (r.tries ?? 0) + 1;
        Object.assign(r, { tries, next: Date.now() + Math.min(tries > 12 ? 3_600_000 : 300_000, 1000 * 2 ** Math.min(tries, 12)), detail: `${res.status} ${text.slice(0, 200)}` });
        log(`error: the mint did not take the close for ${key} (${r.detail}): handed in again`);
      } else {
        Object.assign(r, { status: 'failed', at: Date.now(), detail: `${res.status} ${text.slice(0, 200)}` });
        stats.failed++;
        log(`error: the mint refused the close for ${key}: ${r.detail}`);
      }
    } catch (e) {
      r.detail = `mint unreachable: ${(e as Error).message}`; // stays waiting: retried next tick
    }
    watched.put(key, r, r.closeBy + 30 * 86_400);
    count();
  }

  const tick = async () => {
    const now = Math.floor(Date.now() / 1000);
    // What must be closed soonest comes first. (Not asked at all while it limits us: that would keep its limit up.)
    const due = watched.all().filter(([, r]) => r.status === 'waiting' && r.closeBy <= now && (r.next ?? 0) <= Date.now()).sort((a, b) => (a[1].tries ?? 0) - (b[1].tries ?? 0) || a[1].closeBy - b[1].closeBy);
    for (const [key, r] of due) if (!restMs(o.mintUrl, true)) await submit(key, r);
    if (!due.length) await purse.recoverLost();
  };
  const timer = setInterval(work.job('submitting closes', tick), o.checkMs ?? 5000);
  timer.unref();

  const body = (req: IncomingMessage) => readBody(req, 1_000_000);

  const server = createServer(work.serve(async (req, res) => {
    const send = (status: number, v: unknown) => {
      res.writeHead(status, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(v));
    };
    try {
      if (req.method === 'OPTIONS') return send(204, {});
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (path === '/tower/info') return send(200, { name: o.name, fee: o.fee, unit, mint: o.mintUrl, ...stats });
      const m = /^\/tower\/([0-9a-f]{64})\/([0-9a-f]{64})$/.exec(path);
      if (!m) return send(404, { error: 'not found' });
      const key = `${m[1]}/${m[2]}`;
      if (req.method === 'GET') {
        const r = watched.get(key);
        return r ? send(200, { balance: r.balance, closeBy: r.closeBy, status: r.status, detail: r.detail }) : send(404, { error: 'not watching this channel' });
      }
      if (req.method !== 'POST') return send(405, { error: 'method' });
      let u: TowerUpload;
      try {
        u = JSON.parse(await body(req)) as TowerUpload;
      } catch {
        return send(400, { error: 'bad body' });
      }
      if (!Number.isSafeInteger(u.balance) || u.balance < 0 || !Number.isSafeInteger(u.closeBy) || !isSwap(u.swap) || typeof u.sig !== 'string')
        return send(400, { error: 'malformed upload' });
      let ok = false;
      try {
        ok = schnorr.verify(hexToBytes(u.sig), towerDigest(m[2]!, { balance: u.balance, closeBy: u.closeBy, swap: u.swap }), hexToBytes(m[1]!));
      } catch {}
      if (!ok) return send(403, { error: 'not signed by this account' });
      const old = watched.get(key);
      if (old) {
        if (old.status !== 'waiting') return send(409, { error: `already ${old.status}` });
        if (u.balance <= old.balance) return send(409, { error: `holding a close at balance ${old.balance}` });
      } else if (o.fee > 0) {
        const token = req.headers['x-cashu'];
        if (typeof token !== 'string') return send(402, { error: `watching a channel costs ${o.fee} ${unit}`, fee: o.fee, unit, mint: o.mintUrl });
        // Closes that are due have the mint to themselves: anyone can send fees that are none, and use up what it allows us.
        const now = Math.floor(Date.now() / 1000);
        if (restMs(o.mintUrl) || watched.all().some(([, r]) => r.status === 'waiting' && r.closeBy <= now && r.closeBy > now - 120 && !r.tries)) return send(503, { error: 'the mint is busy: send it again in a minute' });
        try {
          const meta = getTokenMetadata(token);
          if (meta.mint.replace(/\/$/, '') !== o.mintUrl.replace(/\/$/, '') || meta.unit !== unit) return send(400, { error: 'token from another mint or unit' });
          const amount = await purse.redeem(token);
          if (amount < o.fee) return send(400, { error: `the fee is ${o.fee} ${unit}` });
          stats.earned += amount;
        } catch (e) {
          return send(400, { error: `payment failed: ${(e as Error).message}` });
        }
      }
      watched.put(key, { ...u, status: 'waiting' }, u.closeBy + 30 * 86_400);
      count();
      log(`${old ? 'updated' : 'watching'} channel ${m[2]!.slice(0, 12)}… for ${m[1]!.slice(0, 8)}…: balance ${u.balance}, will close at ${new Date(u.closeBy * 1000).toISOString()} unless its owner does`);
      return send(200, { ok: true, balance: u.balance, closeBy: u.closeBy });
    } catch (e) {
      send(500, { error: (e as Error).message });
    }
  }, CORS));
  await new Promise<void>((r) => server.listen(o.port ?? 0, o.host ?? '127.0.0.1', r));
  const url = `http://${o.host ?? '127.0.0.1'}:${(server.address() as { port: number }).port}`;
  log(`watchtower ${o.name} at ${url}, ${o.fee} ${unit} per channel`);
  return {
    url,
    stats,
    /** The fees it holds. */
    purse: () => purse.balance,
    tick: () => work.track(tick()),
    /** Take nothing new, wait for what is in flight (an upload being stored, a close being submitted), then close the db. */
    close: async () => {
      work.stop();
      clearInterval(timer);
      const listening = new Promise<void>((r) => server.close(() => r()));
      await work.drain();
      await purse.idle();
      db.close();
      await endConnections(server, listening);
    },
  };
}
