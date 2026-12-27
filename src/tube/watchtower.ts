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
 *   POST /tower/<account>/<channelId>   { balance, closeBy, swap, mint?, sig } + X-Cashu for a new channel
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
import { jsonAtMost } from '../lib/read-limit.ts';
import { everyOne, mintTables, openEach } from '../lib/mint-tables.ts';
import { mintIsAway } from '../lib/keysets.ts';
import { noEndSlashes } from '../lib/end-slashes.ts';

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
  /** The mint of the channel, for a tower that works at several (`mints` of /tower/info); without it, the first of them. */
  mint?: string;
  /** BIP-340 signature by the account key over towerDigest(). */
  sig: string;
}

export const towerDigest = (channelId: string, u: Omit<TowerUpload, 'sig'>) =>
  sha256(utf8ToBytes(JSON.stringify(['ppk-tower', channelId, u.balance, u.closeBy, u.swap, ...(u.mint === undefined ? [] : [u.mint])])));

/** The creator's side: sign an upload with the account key (x-only pubkey = schnorr.getPublicKey(sk)). */
export function signTowerUpload(accountSk: string, channelId: string, u: Omit<TowerUpload, 'sig'>): TowerUpload {
  return { ...u, sig: bytesToHex(schnorr.sign(towerDigest(channelId, u), hexToBytes(accountSk))) };
}
export const towerAccount = (accountSk: string) => bytesToHex(schnorr.getPublicKey(hexToBytes(accountSk)));

type Record_ = TowerUpload & { status: 'waiting' | 'submitted' | 'closed-by-owner' | 'failed'; detail?: string; at?: number; tries?: number; next?: number };
/** A close that the mint has not decided is handed in again for so long after its time (the payer may not have asked for its money back). */
const KEEP_TRYING_SEC = 7 * 86_400;
/** An upload is kept until its time, for one fee: so large at most (some 300 outputs), and so far ahead (channels last a week by default). */
const MAX_UPLOAD = 64 * 1024;
const MAX_AHEAD_SEC = 31 * 86_400;
/** An upload counts as this much at least (its row, and its place in memory). */
const MIN_COUNTED = 4 * 1024;

export interface WatchtowerOptions {
  name: string;
  dir: string;
  mintUrl: string;
  /** Other mints whose channels it watches too, each for a fee in its own ecash. */
  mints?: string[];
  unit?: string;
  /** Fee per channel watched, in `unit` (paid once, with the first upload). */
  fee: number;
  port?: number;
  host?: string;
  checkMs?: number;
  /**
   * The most it holds, in bytes (1 GiB unless said). When it is full, what is
   * over goes first, then new channels are refused; one it watches is never
   * let go, and may still be sent a later balance.
   */
  maxHeldBytes?: number;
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

/** Which of these mints has this keyset. Waits until one says that it does, or all that they do not: the answer is written down for good. */
async function mintWith(mints: string[], id: string, log: (m: string) => void): Promise<string | undefined> {
  for (let i = 0; ; i++) {
    const has = await Promise.all(mints.map((url) =>
      fetch(`${noEndSlashes(url)}/v1/keysets`, { signal: AbortSignal.timeout(10_000) }).then(async (r) => (r.ok ? (await jsonAtMost<{ keysets: { id: string }[] }>(r)).keysets.some((k) => k.id === id) : undefined)).catch(() => undefined)));
    if (has.includes(true)) return mints[has.indexOf(true)];
    if (!has.includes(undefined)) return undefined;
    if (i % 60 === 0) log(`error: not started yet: waiting for an answer of ${mints.filter((_, k) => has[k] === undefined).join(', ')}, as closes are held from before several mints were named, and it must be known whose they are. If that mint is gone for good, so is what they would bring in: start with another folder, or without naming that mint`);
    await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 1.5 ** Math.min(i, 9))));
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
  /** What is still to be done, without the closes themselves: anyone can leave many here, and every look at what is due goes through all. */
  const waiting = new Map<string, Pick<Record_, 'balance' | 'closeBy' | 'tries' | 'next' | 'mint'>>();
  const keep = (key: string, r: Record_) => {
    watched.put(key, r, r.closeBy + 30 * 86_400);
    note(key, r);
    count(key);
  };
  /** What each takes, and all together. */
  const sizes = new Map<string, number>();
  let heldBytes = 0;
  const count = (key: string) => {
    const n = watched.bytes(key);
    heldBytes += (n && Math.max(n, MIN_COUNTED)) - (sizes.get(key) ?? 0);
    if (n) sizes.set(key, Math.max(n, MIN_COUNTED));
    else sizes.delete(key);
  };
  const most = o.maxHeldBytes ?? 1 << 30;
  /** Is there room for one more? Those that are over make it. */
  const roomFor = (bytes: number): boolean => {
    if (heldBytes + bytes <= most) return true;
    db.atomic(() => {
      for (const key of sizes.keys()) if (!waiting.has(key)) watched.delete(key);
    });
    for (const key of [...sizes.keys()]) if (!waiting.has(key)) count(key);
    return heldBytes + bytes <= most;
  };
  const note = (key: string, r: Record_ | undefined) => {
    if (r?.status === 'waiting') waiting.set(key, { balance: r.balance, closeBy: r.closeBy, tries: r.tries, next: r.next, mint: r.mint });
    else waiting.delete(key);
    stats.watching = waiting.size;
  };
  for (const key of watched.keys()) (note(key, watched.get(key)), count(key));
  /** The fees it earned. */
  const named = [o.mintUrl, ...(o.mints ?? [])];
  const before = named.length > 1 && !db.scoped('fees:').table('mints').keys().length ? [...waiting].find(([, r]) => !r.mint)?.[0] : undefined;
  const whose = before && (await mintWith(named, String((watched.get(before)!.swap.inputs as { id: string }[])[0]!.id), log));
  if (before && !whose) log(`error: closes are held from before several mints were named, and none of these says that they are its own: taken for closes at ${o.mintUrl}`);
  const tables = mintTables(db.scoped('fees:'), named, () => whose);
  const { at: purses, retry } = await openEach(
    tables,
    (url) => MintPurse.open(tables.of(url), url, { unit, primary: true, noWait: true, hooks: { log, stats: { mintRedemptions: 0, earned: 0, mintMoves: 0, moveFees: 0 } } }),
    mintIsAway,
    log,
  );
  /** The mint of a close (those of before there could be several name none). */
  const mintOf = (r: { mint?: string }) => r.mint ?? tables.plain;

  /** Puts the close in the keyset the mint uses now (the signatures in it are of the amounts, not of the keyset): was it in another? 'unknown' if the mint does not say which it uses. */
  async function inKeysetNow(r: Record_): Promise<'changed' | 'same' | 'unknown'> {
    const purse = purses.get(mintOf(r));
    if (!purse || !(await purse.wallet.loadMint(true).then(() => true, () => false))) return 'unknown';
    const id = purse.wallet.keysetId;
    if ((r.swap.outputs as { id: string }[]).every((x) => x.id === id)) return 'same';
    r.swap = { ...r.swap, outputs: (r.swap.outputs as object[]).map((x) => ({ ...x, id })) };
    return 'changed';
  }
  async function submit(key: string, r: Record_, again = false): Promise<void> {
    try {
      const res = await fetch(`${mintOf(r)}/v1/swap`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(r.swap), signal: AbortSignal.timeout(15_000) });
      const text = await res.text();
      const keyset = !again && !res.ok && /"code":\s*1200[12]\b/.test(text) ? await inKeysetNow(r) : undefined;
      if (keyset === 'changed') return await submit(key, r, true);
      if (res.ok) {
        Object.assign(r, { status: 'submitted', at: Date.now(), detail: 'the mint accepted the close' });
        stats.submitted++;
        log(`closed channel ${key.split('/')[1]!.slice(0, 12)}… at balance ${r.balance} for its owner (before its expiry)`);
      } else if (res.status === 429) {
        limitedBy(mintOf(r), Number(res.headers.get('retry-after') ?? 0) * 1000 || 0);
        r.detail = 'the mint limits how often it is asked'; // stays waiting, as the others do
      } else if (/already spent|11001|spent/i.test(text)) {
        // The owner (or a payer's refund) got there first: nothing to do.
        Object.assign(r, { status: 'closed-by-owner', at: Date.now(), detail: text.slice(0, 200) });
        stats.closedByOwner++;
      } else if ((keyset === 'unknown' || !final(res.status, text)) && Date.now() / 1000 < r.closeBy + KEEP_TRYING_SEC) {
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
    // (Its owner may have sent a later balance meanwhile: that one stays, unless this one is through.)
    if (r.status === 'waiting' || r.status === 'failed') {
      const now = watched.get(key);
      if (now && now.balance > r.balance) return;
    }
    keep(key, r);
  }

  let pruned = Date.now();
  /** One look at a time at each mint: a close is not handed in again while the mint is still at it. One that is slow, hangs or is away holds up only its own. */
  const looking = new Map<string, Promise<void>>();
  const lookOnce = (url: string) => {
    const p = looking.get(url) ?? lookAt(url).finally(() => looking.delete(url));
    looking.set(url, p);
    return p;
  };
  const again = everyOne(tables.all.map((url) => work.job(`looking for the mint ${url}, which was away`, () => retry(url))));
  const prune = work.job('dropping closes that are over', async () => (watched.prune(), [...sizes.keys()].forEach(count)));
  const chores = () => {
    if (Date.now() - pruned > 3_600_000) ((pruned = Date.now()), prune());
    if (purses.size < tables.all.length) again();
  };
  const tick = async () => (chores(), void (await Promise.all(tables.all.map(lookOnce))));
  const lookAt = async (url: string) => {
    const now = Math.floor(Date.now() / 1000);
    const purse = purses.get(url);
    // The most valuable first, if there is no time for all; before them those not refused yet. (Not asked at all while the mint limits us: that would keep its limit up.)
    const due = [...waiting].filter(([, r]) => mintOf(r) === url && r.closeBy <= now && (r.next ?? 0) <= Date.now()).sort((a, b) => (a[1].tries ?? 0) - (b[1].tries ?? 0) || b[1].balance - a[1].balance || a[1].closeBy - b[1].closeBy);
    // Nearly all have been closed by then, by their owners. One question tells which (a close spends all of a channel's
    // funding or none of it): handed in, each would use up one of the few swaps that a mint may allow in a minute.
    if (purse && due.length && !restMs(url)) {
      const asked = due.slice(0, 500).flatMap(([key]) => ((r) => (r?.status === 'waiting' ? [{ key, r }] : []))(watched.get(key)));
      const states = await purse.wallet.checkProofsStates(asked.map(({ r }) => (r.swap.inputs as { secret: string }[])[0]!)).catch(() => []);
      asked.forEach(({ key, r }, i) => {
        if (states[i]?.state !== 'SPENT') return;
        keep(key, { ...r, status: 'closed-by-owner', at: Date.now(), detail: 'its funding is spent, says the mint' });
        stats.closedByOwner++;
      });
    }
    for (const [key] of due) {
      if (restMs(url)) break;
      const r = watched.get(key);
      if (r?.status === 'waiting') await submit(key, r);
      else note(key, r);
    }
    if (!due.length) await purse?.recoverLost();
  };
  const looks = tables.all.map((url) => work.job(`submitting closes at ${url}`, () => lookOnce(url)));
  const timer = setInterval(() => (chores(), looks.forEach((f) => f())), o.checkMs ?? 5000);
  timer.unref();

  const body = (req: IncomingMessage) => readBody(req, MAX_UPLOAD);

  const server = createServer(work.serve(async (req, res) => {
    const send = (status: number, v: unknown) => {
      res.writeHead(status, { ...CORS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(v));
    };
    try {
      if (req.method === 'OPTIONS') return send(204, {});
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (path === '/tower/info') return send(200, { name: o.name, fee: o.fee, unit, mint: tables.plain, mints: tables.named, ...stats });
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
      if (u.mint !== undefined && (typeof u.mint !== 'string' || !tables.named.includes(u.mint))) return send(400, { error: `this tower watches channels at ${tables.named.join(', ')}` });
      if (!Number.isSafeInteger(u.balance) || u.balance < 0 || !Number.isSafeInteger(u.closeBy) || !isSwap(u.swap) || typeof u.sig !== 'string')
        return send(400, { error: 'malformed upload' });
      if (u.closeBy > Date.now() / 1000 + MAX_AHEAD_SEC) return send(400, { error: `a close is kept for ${MAX_AHEAD_SEC / 86_400} days at most` });
      let ok = false;
      try {
        ok = schnorr.verify(hexToBytes(u.sig), towerDigest(m[2]!, { balance: u.balance, closeBy: u.closeBy, swap: u.swap, mint: u.mint }), hexToBytes(m[1]!));
      } catch {}
      if (!ok) return send(403, { error: 'not signed by this account' });
      const old = watched.get(key);
      const bytes = Math.max(Buffer.byteLength(JSON.stringify(u)), MIN_COUNTED);
      // (Said before it is paid. Later balances of what is held may take it over its limit, but not without end: they can be larger than the first.)
      if (old ? heldBytes - (sizes.get(key) ?? 0) + bytes > 2 * most : !roomFor(bytes)) return send(507, { error: 'no room for more channels' });
      if (old) {
        if (old.status !== 'waiting') return send(409, { error: `already ${old.status}` });
        if (mintOf(u) !== mintOf(old)) return send(409, { error: 'held as a channel at another mint' });
        if (u.balance <= old.balance) return send(409, { error: `holding a close at balance ${old.balance}` });
      } else if (o.fee > 0) {
        const token = req.headers['x-cashu'];
        const mint = mintOf(u);
        const purse = purses.get(mint);
        if (typeof token !== 'string') return send(402, { error: `watching a channel costs ${o.fee} ${unit}`, fee: o.fee, unit, mint });
        // Closes that are due have the mint to themselves: anyone can send fees that are none, and use up what it allows us.
        const now = Math.floor(Date.now() / 1000);
        if (!purse || restMs(mint) || [...waiting.values()].some((r) => mintOf(r) === mint && r.closeBy <= now && r.closeBy > now - 120 && !r.tries)) return send(503, { error: 'the mint is busy: send it again in a minute' });
        try {
          const meta = getTokenMetadata(token);
          if (noEndSlashes(meta.mint) !== mint || meta.unit !== unit) return send(400, { error: 'token from another mint or unit' });
          const amount = await purse.redeem(token);
          if (amount < o.fee) return send(400, { error: `the fee is ${o.fee} ${unit}` });
          stats.earned += amount;
        } catch (e) {
          return send(400, { error: `payment failed: ${(e as Error).message}` });
        }
      }
      keep(key, { balance: u.balance, closeBy: u.closeBy, swap: u.swap, sig: u.sig, ...(u.mint && { mint: u.mint }), status: 'waiting' });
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
    purse: () => [...purses.values()].reduce((t, p) => t + p.balance, 0),
    tick: () => work.track(tick()),
    /** Take nothing new, wait for what is in flight (an upload being stored, a close being submitted), then close the db. */
    close: async () => {
      work.stop();
      clearInterval(timer);
      const listening = new Promise<void>((r) => server.close(() => r()));
      await work.drain();
      for (const p of purses.values()) await p.idle();
      db.close();
      await endConnections(server, listening);
    },
  };
}
