/**
 * A key-release agent (T1, lib/release.ts): holds one share of each segment
 * key for the videos creators entrust to it, and sells a share for a payment
 * it can check offline. It never holds a whole key (unless it colludes with
 * threshold − 1 others), and never holds the creator's money in a form it can
 * spend: the creator's part is locked to the creator and the agent together;
 * the agent co-signs it and keeps it until the creator collects.
 *
 *   GET  /release/info                                  its key, fee, mints
 *   PUT  /release/<author>/<contentId>                  a creator hands over shares: { terms (signed Nostr event), shares }, signed over the body (entrustShares)
 *   GET  /release/<author>/<contentId>/share/<i>        402 with the price; with X-Cashu: the share (hex)
 *   GET  /release/owed/<creatorPubkey>                  the creator's co-signed proofs, until they are spent
 */
import { inSwaps, mintIsAway, onlyEcash, tokenProofs } from '../lib/keysets.ts';
import { SPACED_MS, restMs, swapInHalves } from '../lib/mint-manners.ts';
import { authHeader, httpAuth } from '../lib/http-auth.ts';
import { readBody } from '../lib/channel-receiver.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Wallet, deserializeProofs, getTokenMetadata, serializeProofs, signP2PKProof, type Proof } from '@cashu/cashu-ts';
import { verifyEvent, type Event as NostrEvent } from 'nostr-tools/pure';
import { StateDb, deterministicWallet } from '../lib/state-db.ts';
import { InFlight, endConnections } from '../lib/in-flight.ts';
import { createHash } from 'node:crypto';
import { lockExpiry, secpPublicKey, type LockingWallet } from '../lib/locked.ts';
import { jsonAtMost } from '../lib/read-limit.ts';
import { everyOne, mintTables, openEach } from '../lib/mint-tables.ts';
import { noEndSlashes } from '../lib/end-slashes.ts';
import { checkSharePayment, payShare, prepayAgent, termsAt, type ReleaseAgentRef, type ReleaseTerms } from '../lib/release.ts';
import { parseKeyRelease } from './nostr.ts';
import { attachOhttpGateway } from '../lib/ohttp-gateway.ts';

export interface ReleaseAgentOptions {
  name: string;
  dir: string;
  mintUrl: string;
  /** Other mints whose ecash it takes too: for videos whose terms name them (`mints` of its entry), and for viewers who use them. */
  mints?: string[];
  unit?: string;
  /** secp256k1 secret key (hex): co-signs creators' parts, owns the fees. */
  sk: string;
  /** Fee per share, in `unit`. */
  fee: number;
  port?: number;
  host?: string;
  /** Refuse payments whose refund locktime is sooner than this (the creator needs time to collect). Default 600 s. */
  minLockSeconds?: number;
  /** Redeem fees and drop spent or expired owed proofs this often. Default 65 s. */
  flushMs?: number;
  /** Serve an Oblivious HTTP gateway (RFC 9458) so viewers buy shares through a relay without showing their address. Default true. */
  ohttp?: boolean;
  /** Shares kept for creators, in bytes, all together (default 1 GiB). */
  maxHeldBytes?: number;
  /** TEST ONLY: hand out a wrong share. */
  cheat?: boolean;
  log?: (msg: string) => void;
}

// Date: viewers lock their prepaid proofs until an hour from the agent's clock (lib/release.ts, agentClock).
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'X-Cashu, Content-Type', 'Access-Control-Expose-Headers': 'X-PPK-Release, Date' };

/** One fee of 1 (sat) keeps this much, for a year from the last fee: for good, some 16,000 sat would fill an agent for ever. */
const KEEP_BYTES = 64 << 10;
const KEEP_MS = 365 * 86_400_000;
/**
 * What is held for a creator stays until the mint says that it is spent: after its locktime the viewer could take it back,
 * but the creator still can take it too, and may have been away. This long at most (seconds).
 */
const OWED_AFTER = 60 * 86_400;
/** A video counts as this much at least (its row, and its place in memory). */
const placeSize = (bytes: number) => Math.max(bytes, 16 << 10);
interface Place {
  bytes: number;
  at: number;
  paid: number;
  /** When it last earned a fee (not written down before 2026-12-26: `at` counts). */
  last?: number;
}
const earned = (p: Place) => p.paid * KEEP_BYTES >= placeSize(p.bytes) && Date.now() - (p.last ?? p.at) < KEEP_MS;
const originOf = (url: string | undefined): string | undefined => {
  try {
    return url && url.length <= 300 ? new URL(url).origin : undefined;
  } catch {
    return undefined;
  }
};

export async function startReleaseAgent(o: ReleaseAgentOptions) {
  const unit = o.unit ?? 'sat';
  const log = o.log ?? (() => {});
  /** Requests and the timer's flush in flight: close() waits for them before the db closes (lib/in-flight.ts). */
  const work = new InFlight(log);
  const pubkey = secpPublicKey(o.sk);
  await mkdir(o.dir, { recursive: true, mode: 0o700 });
  const db = new StateDb(join(o.dir, 'state.db'));
  db.prune();
  const held = db.table<{ terms: ReleaseTerms; index: number; shares: string[]; at?: number }>('held');
  /**
   * For each video held: how long its row is, since when, and what the agent
   * has earned with it. Anyone may upload, free of charge, so when it is full
   * the oldest that have not earned their place (KEEP_BYTES for each sat) make
   * room, and those that have stay for a year. A creator that wants its place for sure buys
   * a share or a few itself (`earnPlace`). In memory, so what is held is not read
   * for it, nor at the start.
   */
  const placeT = db.table<Place>('held-place');
  const places = new Map<string, Place>(placeT.all());
  for (const id of held.keys()) {
    if (places.has(id)) continue;
    // (Held since before this was kept: it stays.)
    const p: Place = { bytes: held.bytes(id), at: Date.now(), paid: Math.ceil(placeSize(held.bytes(id)) / KEEP_BYTES) };
    places.set(id, p);
    placeT.put(id, p);
  }
  const heldBytes = () => [...places.values()].reduce((t, p) => t + placeSize(p.bytes), 0);
  /** Those to let go so that `id` has room for `bytes`, or undefined if there is no room for it. */
  const roomFor = (id: string, bytes: number): string[] | undefined => {
    const most = o.maxHeldBytes ?? 1 << 30;
    let after = heldBytes() + placeSize(bytes) - (places.has(id) ? placeSize(places.get(id)!.bytes) : 0);
    const go: string[] = [];
    if (after <= most) return go;
    for (const [k, p] of [...places].filter(([k, p]) => k !== id && !earned(p)).sort((a, b) => a[1].at - b[1].at)) {
      go.push(k);
      if ((after -= placeSize(p.bytes)) <= most) return go;
    }
    return undefined;
  };
  const seenT = db.table<1>('seen');
  const seen = { has: (s: string) => seenT.has(s), add: (s: string) => seenT.put(s, 1, lockExpiry(s) + 86_400) };
  /** Co-signed creator parts, by secret; kept until spent (OWED_AFTER). */
  const owed = db.table<{ creator: string; proof: string; /** The address the creator knows this agent by. */ origin?: string; /** Of which mint (none: the one of the plain tables). */ mint?: string }>('owed');
  const stats = { sharesSold: 0, rejected: 0, feesEarned: 0, owedNow: 0 };
  const tables = mintTables(db, [o.mintUrl, ...(o.mints ?? [])], () => held.get(held.keys()[0] ?? '')?.terms.mint);
  /** The fees at one mint: each mint has its own ecash, and is asked and waited for by itself. */
  async function openTill(url: string) {
    const its = tables.of(url);
    const feeQueue = its.table<string>('fee-queue');
    const purseT = its.table<string>('purse');
    const dw = deterministicWallet(its);
    const wallet = new Wallet(url, { unit, ...dw.options });
    await wallet.loadMint();
    const store = (got: Proof[], also?: () => void) => {
      try {
        db.atomic(() => {
          also?.();
          serializeProofs(got).forEach((v, i) => purseT.put(got[i]!.secret, v));
          dw.markSaved();
        });
      } catch (e) {
        dw.notSaved();
        throw e;
      }
    };
    const have = () => new Set(purseT.all().map(([k]) => k));
    const recovered = await dw.recover(wallet, have());
    if (recovered.length) store(recovered);
    /** Fees that the mint refused, each by itself: how often, and when it is asked again. */
    const refused = new Map<string, { times: number; next: number }>();
    /** Worth no more than the mint's own fee: such wait for others. */
    const tooSmall = (ps: Proof[]) => ps.reduce((t, p) => t + p.amount.toNumber(), 0) <= wallet.getFeesForProofs(ps).toNumber();
    /** Rounds in a row that brought nothing for no reason of the fees' (`odd`, lib/mint-manners.ts). */
    let stuck = 0;
    let nextRound = 0;
    async function redeemFees(fees: Proof[], odd: boolean) {
      const drop = (ps: Proof[]) => ps.forEach((p) => (feeQueue.delete(p.secret), refused.delete(p.secret)));
      const r = await swapInHalves(fees, {
        odd,
        states: (ps) => wallet.checkProofsStates(ps),
        swap: async (ps) => {
          const at = dw.counters();
          const got = await wallet.receive({ mint: url, unit, proofs: ps }, { privkey: o.sk }).catch(async (e) => {
            const found = await dw.afterFailure(wallet, at, e);
            if (!found.length) throw e;
            return found;
          });
          store(got, () => drop(ps));
          const amount = got.reduce((t, p) => t + p.amount.toNumber(), 0);
          stats.feesEarned += amount;
          log(`redeemed ${ps.length} fee proofs in one swap`);
          return amount;
        },
      });
      if (r.error) log(`error: redeeming fees: ${r.error.message}`);
      db.atomic(() => drop(r.spent));
      for (const p of [...r.refused, ...r.alone]) {
        const times = (refused.get(p.secret)?.times ?? 0) + 1;
        refused.set(p.secret, { times, next: r.alone.includes(p) ? 0 : Date.now() + Math.min(60_000 * 2 ** times, 86_400_000) });
        if (lockExpiry(p.secret) + 86_400 < Date.now() / 1000) db.atomic(() => drop([p]));
      }
      return r;
    }

    /** Redeem queued fees in one swap. */
    async function flushFees(last: boolean) {
      const lost = await dw.askAgain(wallet, have());
      if (lost.length) store(lost);
      // (In another order each time, so that a good one is not refused for ever beside the same bad one.)
      const due = onlyEcash(deserializeProofs(feeQueue.all().map(([, v]) => v))).filter((p) => (refused.get(p.secret)?.next ?? 0) <= Date.now()).map((p) => [Math.random(), p] as const).sort((a, b) => a[0] - b[0]).map(([, p]) => p);
      if (due.length && !tooSmall(due) && (Date.now() >= nextRound || last)) {
        let [odd, amount] = [false, 0];
        for (const part of inSwaps(due)) {
          const r = await redeemFees(part, !last && stuck >= 3);
          odd ||= r.odd;
          amount += r.amount;
          if (r.left.length && !r.amount) break;
        }
        stuck = odd && !amount ? stuck + 1 : 0;
        nextRound = stuck > 3 ? Date.now() + SPACED_MS : 0;
      }
    }
    return { wallet, feeQueue, flush: flushFees, balance: () => purseT.all().reduce((t, [, v]) => t + deserializeProofs([v])[0]!.amount.toNumber(), 0) };
  }
  const { at: tills, retry } = await openEach(tables, openTill, mintIsAway, log);
  const named = () => tables.named.filter((url) => tills.has(url));
  const mintOf = (v: { mint?: string }) => v.mint ?? tables.plain;
  /** When what is past its locktime at a mint is asked about again (it may lie there for long: once an hour). */
  const nextOld = new Map<string, number>();
  /** Redeem the fees queued at one mint; forget owed proofs that are spent (the creator has collected them, or the viewer took them back). */
  async function flushAt(url: string, last: boolean) {
    const till = tills.get(url);
    if (!till || restMs(url)) return;
    await till.flush(last);
    const now = Math.floor(Date.now() / 1000);
    const old = Date.now() >= (nextOld.get(url) ?? 0);
    if (old) nextOld.set(url, Date.now() + 3_600_000);
    const rows = owed.all().filter(([secret, v]) => mintOf(v) === url && (old || lockExpiry(secret) >= now));
    if (!rows.length) return;
    const proofs = deserializeProofs(rows.map(([, v]) => v.proof));
    const states = await till.wallet.checkProofsStates(proofs).catch(() => []);
    db.atomic(() => proofs.forEach((p, i) => (states[i]?.state === 'SPENT' || lockExpiry(p.secret) + OWED_AFTER < now) && owed.delete(p.secret)));
    stats.owedNow = owed.size();
  }
  /** One at a time at each mint: one that is slow or hangs holds up only its own fees, which have a locktime too. */
  const chains = new Map<string, Promise<unknown>>();
  const flushOnce = (url: string, last = false): Promise<void> => {
    const p = (chains.get(url) ?? Promise.resolve()).then(() => flushAt(url, last));
    chains.set(url, p.catch(() => undefined));
    return p;
  };
  const again = everyOne(tables.all.map((url) => work.job(`looking for the mint ${url}, which was away`, () => retry(url))));
  const flush = async (last = false) => {
    again();
    await Promise.all(tables.all.map((url) => flushOnce(url, last)));
  };
  const jobs = tables.all.map((url) => work.job(`redeeming fees at ${url}`, () => flushOnce(url)));
  // (What is written down with an end goes at its end, also if this program is never started again.)
  const prune = work.job('dropping rows that are over', async () => db.prune());
  let pruned = Date.now();
  const timer = setInterval(() => {
    [...jobs, again].forEach((f) => f());
    if (Date.now() - pruned > 3_600_000) ((pruned = Date.now()), prune());
  }, o.flushMs ?? 65_000);
  timer.unref();

  const body = (req: IncomingMessage) => readBody(req, 4_000_000);

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const send = (status: number, b: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { ...CORS, ...headers });
      res.end(b);
    };
    const json = (status: number, v: unknown, headers: Record<string, string> = {}) => send(status, JSON.stringify(v), { 'Content-Type': 'application/json', ...headers });
    if (req.method === 'OPTIONS') return send(204, '');
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path === '/release/info') return json(200, { name: o.name, pubkey, fee: o.fee, mint: named()[0] ?? tables.named[0], mints: named(), unit, ...stats, videos: held.size() });

    const up = /^\/release\/([0-9a-f]{64})\/([0-9a-f]{32})$/.exec(path);
    if (up && req.method === 'PUT') {
      let x: { terms: NostrEvent; shares: string[] };
      // The terms are public: only the author's signature over these very shares says that they are the author's.
      const auth = httpAuth(req.headers.authorization, 'PUT', path);
      if (typeof auth === 'string') return send(401, auth);
      const raw = await body(req);
      if (auth.pubkey !== up[1] || auth.tags.find((t) => t[0] === 'payload')?.[1] !== createHash('sha256').update(raw).digest('hex')) return send(401, 'not signed by the author, or signed for another body');
      try {
        x = JSON.parse(raw);
      } catch {
        return send(400, 'bad body');
      }
      const t = x?.terms && verifyEvent(x.terms) ? parseKeyRelease(x.terms) : undefined;
      if (!t || t.author !== up[1] || t.contentId !== up[2]) return send(400, 'terms must be a valid release event by this author for this video');
      const index = t.agents.findIndex((a) => a.pubkey === pubkey);
      if (index < 0) return send(400, 'these terms do not name this agent');
      const theirs = (t.agents[index]!.mints ?? [t.mint]).map(noEndSlashes);
      if (t.unit !== unit || !theirs.every((url) => tables.named.includes(url))) return send(400, `this agent takes ${unit} from ${tables.named.join(', ')}`);
      // Signed for this agent's address, as the terms have it: else another agent could pass its own upload on to us.
      const origin = originOf(t.agents[index]!.url);
      if (!origin || originOf(auth.tags.find((g) => g[0] === 'u')?.[1]) !== origin) return send(401, 'signed for another agent');
      if (t.agents[index]!.fee < o.fee) return send(400, `this agent's fee is ${o.fee} ${unit} a share`);
      if (!Array.isArray(x.shares) || !x.shares.every((s) => typeof s === 'string' && /^[0-9a-f]{2,128}$/.test(s))) return send(400, 'bad shares');
      // (Only what terms have: whatever else is in them would be kept with them.)
      const terms: ReleaseTerms = { contentId: t.contentId, threshold: t.threshold, agents: t.agents.map((a) => ({ url: a.url, pubkey: a.pubkey, fee: a.fee, ...(a.mints && { mints: a.mints }) })), sharePrice: t.sharePrice, creatorPubkey: t.creatorPubkey, mint: t.mint, unit: t.unit };
      const id = `${up[1]}/${up[2]}`;
      const before = held.get(id);
      if (before?.at !== undefined && x.terms.created_at < before.at) return send(409, 'newer terms are held for this video');
      const row = { terms, index, shares: x.shares, at: x.terms.created_at };
      const bytes = Buffer.byteLength(JSON.stringify(row));
      const go = roomFor(id, bytes);
      if (!go) return send(507, 'no room for more shares');
      const place: Place = { bytes, at: Date.now(), paid: places.get(id)?.paid ?? 0, last: places.get(id)?.last ?? places.get(id)?.at };
      db.atomic(() => {
        go.forEach((k) => (held.delete(k), placeT.delete(k)));
        held.put(id, row);
        placeT.put(id, place);
      });
      go.forEach((k) => places.delete(k));
      places.set(id, place);
      if (go.length) log(`full: let go of ${go.length} videos that had earned nothing`);
      log(`holding share ${index + 1} of ${t.agents.length} for ${x.shares.length} keys of ${up[2].slice(0, 8)}… (any ${t.threshold} release a key)`);
      return json(200, { index, shares: x.shares.length });
    }

    const owedM = /^\/release\/owed\/(0[23][0-9a-f]{64})$/.exec(path);
    if (owedM && req.method === 'GET') {
      // (Each names a sale's time and the buyer's refund key: the creator's to see and nobody else's, review 55, L5.)
      const auth = httpAuth(req.headers.authorization, 'GET', path);
      if (typeof auth === 'string' || auth.pubkey !== owedM[1]!.slice(2)) return send(401, typeof auth === 'string' ? auth : 'not signed with that key');
      const at = originOf(auth.tags.find((g) => g[0] === 'u')?.[1]);
      const mine = owed.all().filter(([, v]) => v.creator === owedM[1]);
      // (Signed for another agent, which passes it on to read what we sold.)
      if (mine.length && !mine.some(([, v]) => !v.origin || v.origin === at)) return send(401, 'signed for another agent');
      // A long list in parts, any of them: what the creator has redeemed is gone from it soon after, and nothing at the front holds up the rest.
      const proofs = mine.filter(([, v]) => !v.origin || v.origin === at).map(([, v]) => [Math.random(), v.proof] as const).sort((a, b) => a[0] - b[0]).map(([, p]) => p);
      return json(200, { proofs: proofs.slice(0, 2_000) });
    }

    const m = /^\/release\/([0-9a-f]{64})\/([0-9a-f]{32})\/share\/(\d+)$/.exec(path);
    if (!m || req.method !== 'GET') return send(404, 'not found');
    const h = held.get(`${m[1]}/${m[2]}`);
    const share = h?.shares[Number(m[3])];
    if (!h || !share) return send(404, 'unknown video or segment');
    /** The mints that the creator's terms name for us, as far as they are there now. */
    const takes = (h.terms.agents[h.index]!.mints ?? [h.terms.mint]).map(noEndSlashes).filter((url) => tables.named.includes(url) && tills.has(url));
    const price = { sharePrice: h.terms.sharePrice, fee: o.fee, creatorPubkey: h.terms.creatorPubkey, agentPubkey: pubkey, mint: takes[0] ?? tables.named[0]!, mints: takes, unit, index: h.index };
    const token = req.headers['x-cashu'];
    if (typeof token !== 'string') return json(402, { error: 'payment required', ...price }, { 'X-PPK-Release': JSON.stringify(price) });
    let proofs: Proof[];
    let till: Awaited<ReturnType<typeof openTill>>;
    let mint: string;
    try {
      const d = getTokenMetadata(token);
      mint = noEndSlashes(d.mint);
      if (!takes.includes(mint) || (d.unit ?? 'sat') !== unit) return send(400, 'token from another mint or unit');
      till = tills.get(mint)!;
      proofs = await tokenProofs(till.wallet, token);
    } catch {
      stats.rejected++;
      return send(400, 'malformed token');
    }
    const check = await checkSharePayment(till.wallet, proofs, { terms: h.terms, agentPubkey: pubkey, fee: o.fee, minLockSeconds: o.minLockSeconds ?? 600, seen });
    if (!check.ok) {
      stats.rejected++;
      return send(400, check.reason);
    }
    // Our half of the creator's signatures, now: the creator can then redeem without us.
    const cosigned = check.creatorPart.map((p) => signP2PKProof(p, o.sk));
    const id = `${m[1]}/${m[2]}`;
    const place = places.get(id);
    if (place) {
      if (Date.now() - (place.last ?? place.at) >= KEEP_MS) place.paid = 0; // (its year is over: from the start again)
      place.paid += o.fee;
      place.last = Date.now();
    }
    db.atomic(() => {
      serializeProofs(cosigned).forEach((v, i) => owed.put(cosigned[i]!.secret, { creator: h.terms.creatorPubkey, proof: v, origin: originOf(h.terms.agents[h.index]!.url), mint }, lockExpiry(cosigned[i]!.secret) + OWED_AFTER));
      serializeProofs(check.fee).forEach((v, i) => till.feeQueue.put(check.fee[i]!.secret, v));
      if (place) placeT.put(id, place);
    });
    stats.sharesSold++;
    stats.owedNow = owed.size();
    log(`sold share ${h.index + 1} of key ${m[2]!.slice(0, 8)}…/${m[3]}: ${h.terms.sharePrice} ${unit} kept for the creator, ${o.fee} ${unit} fee`);
    return send(200, o.cheat ? share.replace(/^../, (x) => ((parseInt(x, 16) ^ 1) & 0xff).toString(16).padStart(2, '0')) : share, { 'Content-Type': 'text/plain' });
  }

  const server = createServer(work.serve(handle, CORS));
  await new Promise<void>((r) => server.listen(o.port ?? 0, o.host ?? '127.0.0.1', r));
  const addr = server.address() as { port: number };
  const url = `http://${o.host ?? '127.0.0.1'}:${addr.port}`;
  if (o.ohttp !== false) await attachOhttpGateway(server, { keyFile: join(o.dir, 'ohttp-gateway.key') });
  log(`release agent ${o.name} at ${url}, ${o.fee} ${unit} a share`);
  return {
    url,
    pubkey,
    stats,
    flush,
    purse: () => [...tills.values()].reduce((t, x) => t + x.balance(), 0),
    /** Take nothing new; wait for what is in flight; redeem the fees queued; then close the db. */
    close: async () => {
      work.stop();
      clearInterval(timer);
      const listening = new Promise<void>((r) => server.close(() => r()));
      await work.drain();
      await flush(true).catch((e: Error) => log(`error: redeeming fees: ${e.message}`));
      db.close();
      await endConnections(server, listening);
    },
  };
}

/** The creator's side: hand an agent its shares of a video's keys, signed, so that nobody else can put others in their place. */
export function entrustShares(agentUrl: string, terms: NostrEvent, shares: string[], sk: string): Promise<Response> {
  const url = `${agentUrl}/release/${terms.pubkey}/${terms.tags.find((t) => t[0] === 'd')?.[1]}`;
  const body = JSON.stringify({ terms, shares });
  return fetch(url, { method: 'PUT', body, headers: { Authorization: authHeader('PUT', url, sk, [['payload', createHash('sha256').update(body).digest('hex')]]) }, signal: AbortSignal.timeout(60_000) });
}

/**
 * The creator's side: earn a video its place at an agent, so that it stays
 * also when strangers fill the agent up. By buying as many shares as that
 * takes: the creator's part of each comes back to it, the fee is the price.
 */
export async function earnPlace(wallet: LockingWallet, terms: ReleaseTerms, author: string, agent: ReleaseAgentRef, shares: string[]): Promise<number> {
  const here = termsAt(terms, wallet.mintUrl) ?? { ...terms, mint: wallet.mintUrl };
  const n = agent.fee > 0 ? Math.ceil(placeSize(JSON.stringify({ terms, shares }).length + 1_000) / KEEP_BYTES / agent.fee) : 0;
  if (!n) return 0;
  const purse = await prepayAgent(wallet, here, agent, n);
  let bought = 0;
  for (let i = 0; i < n; i++) {
    const r = await fetch(`${agent.url}/release/${author}/${terms.contentId}/share/0`, { headers: { 'X-Cashu': payShare(purse, here)! }, signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
    await r?.arrayBuffer().catch(() => undefined);
    if (r?.ok) bought++;
  }
  return bought;
}

/**
 * The creator's side: collect what agents hold for us and redeem it, adding our
 * signature to theirs. Proofs from an agent that lies (unsigned, or not ours)
 * simply fail at the mint; we take what we can.
 */
export async function collectFromAgents(wallet: Wallet, terms: ReleaseTerms, creatorSk: string): Promise<{ amount: number; proofs: Proof[] }> {
  const out: Proof[] = [];
  for (const a of terms.agents) {
    try {
      const r = await jsonAtMost<{ proofs: string[] }>(await fetch(`${a.url}/release/owed/${terms.creatorPubkey}`, { headers: { Authorization: authHeader('GET', `${a.url}/release/owed/${terms.creatorPubkey}`, creatorSk) }, signal: AbortSignal.timeout(30_000) }), 8 << 20);
      const proofs = deserializeProofs(r.proofs);
      if (!proofs.length) continue;
      out.push(...(await wallet.receive({ mint: terms.mint, unit: terms.unit, proofs }, { privkey: creatorSk })));
    } catch {
      /* this agent is down or lied: try again later */
    }
  }
  return { amount: out.reduce((t, p) => t + p.amount.toNumber(), 0), proofs: out };
}
