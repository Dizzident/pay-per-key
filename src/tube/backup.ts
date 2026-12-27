/**
 * A creator's backups: a video's encrypted blobs (signed manifest and
 * segments) are erasure-coded into n pieces, any k of which rebuild it, and
 * each piece is stored with a different paid host. Once per period the agent
 * checks every host (random chunks against a Merkle root it kept) and pays
 * only those that pass; a host that fails or vanishes is replaced by
 * rebuilding its piece from the creator's own copy, or from k others.
 *
 * Each piece is encrypted under a key of its own that no host has
 * (lib/piece-keys.ts), so a host can answer for a piece only by storing it.
 * The record of where the pieces are goes to the relays sealed for the
 * creator, who can restore everything with their key alone; anyone else needs
 * the piece keys, which the creator can release (`releasable`).
 *
 * What no check can show: that two hosts are two people, or that a host that
 * passes will give a piece back (docs/BACKUPS.md).
 */
import { said } from '../lib/read-limit.ts';
import { createHash } from 'node:crypto';
import { readAtMost } from '../lib/read-limit.ts';
import { decode, encode } from '../lib/erasure.ts';
import { maskPiece, newBackupSecret, newSalt, openRecord, padme, pieceKey, recordName, sealRecord } from '../lib/piece-keys.ts';
import { CHUNK, chunkCount, merkleRoot, randomIndices, verifyProof, type ChunkProof } from '../lib/merkle.ts';
import type { ChannelPayer } from '../lib/channel-payer.ts';
import { OutputData, Wallet, deserializeProofs, serializeProofs, type SerializedOutputData } from '@cashu/cashu-ts';
import { claimSaved, restoreClaim, slotState } from '../lib/endowment.ts';
import { newSecpKey } from '../lib/locked.ts';
import { fundVouchers, voucherOutputs } from '../lib/voucher.ts';
import { randomBytes } from 'node:crypto';
import type { CheckerJob, CheckerReport } from './checker.ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../lib/iso.ts';
import { periodPrice } from '../lib/backup-math.ts';
import { HostLedger, effectivePrice, hostFailure, type HostRecord, type ReliabilityPrior } from '../lib/market.ts';
import { KIND, now, tagValue, parseStorageBid, sign, storageRequestEvent, type NostrEvent, type RelayPool, type StorageBid, type StorageOffer } from './nostr.ts';

/** A host to place a piece with: a standing offer (list price), or a quote made for us (a bid). */
export type Candidate = StorageOffer | StorageBid;
const isBid = (c: Candidate): c is StorageBid => 'request' in c;

/**
 * Ask the market: publish a request for `pieces` pieces of `pieceBytes` from
 * a throwaway key, and collect hosts' signed quotes for `waitMs`. One quote
 * per host (its cheapest).
 */
export async function requestBids(
  pool: RelayPool,
  r: { pieces: number; pieceBytes: number; mint: string; unit: string; maxPricePerGBMonth?: number },
  waitMs = 3000,
): Promise<StorageBid[]> {
  const sk = bytesToHex(generateSecretKey());
  const req = storageRequestEvent({ ...r, respondBy: now() + Math.ceil(waitMs / 1000) + 5 }, sk);
  const bids = new Map<string, StorageBid>();
  const stop = pool.subscribe([{ kinds: [KIND.storageBid], '#e': [req.id], since: now() - 5 }], (ev) => {
    const b = parseStorageBid(ev);
    if (!b || b.request !== req.id || b.mint !== r.mint || b.unit !== r.unit || b.maxBytes < r.pieceBytes) return;
    const had = bids.get(b.host);
    if (!had || b.pricePerGBMonth < had.pricePerGBMonth) bids.set(b.host, b);
  });
  await new Promise((res) => setTimeout(res, 200)); // let the subscription start
  await pool.publish(req);
  await new Promise((res) => setTimeout(res, waitMs));
  stop();
  return [...bids.values()];
}

export interface BlobRef {
  sha256: string;
  size: number;
}

export interface BackupDescriptor {
  v: 1;
  manifestSha256: string;
  title: string;
  k: number;
  n: number;
  /** Length of the bundle (all blobs, concatenated in order). */
  size: number;
  shardSize: number;
  chunkSize: number;
  blobs: BlobRef[];
  pieces: PieceRef[];
  /** Each piece is encrypted under a key of its own (lib/piece-keys.ts): what the keys are derived from, besides the creator's secret. */
  unique?: { salt: string; generations: number[] };
  /** Released by the creator (`releasable`): with these, anyone can restore the video's encrypted files. */
  pieceKeys?: string[];
}
export interface PieceRef {
  index: number;
  sha256: string;
  root: string;
  size: number;
  hosts: string[];
}
/** The key of a piece, for whoever has it. */
export type KeyOf = (index: number) => string | undefined;

interface Placement {
  index: number;
  host: string;
  hostKey: string;
  price: number;
  periodSec: number;
  /** When it last answered a check (or took the piece). */
  lastCheck: number;
  /** When to look at it next, and when it was last paid (ms). */
  nextLook?: number;
  lastPaid?: number;
  /** Not reached since then. */
  silentSince?: number;
  state: 'ok' | 'lost';
  periodsPaid: number;
  why?: string;
}

/** One period's pay made ahead for one host (lib/voucher.ts). */
interface Voucher {
  piece: string;
  host: string;
  /** Not to be handed over before this (ms). */
  due: number;
  /** Ours again after this (unix seconds), with this key. */
  locktime: number;
  refundSk: string;
  /** Goes with it, for the host to see which piece it pays for. */
  salt: string;
  amount: number;
  outputs: SerializedOutputData[];
  proofs?: string[];
  /** Taken back: the outputs it went into, kept before the swap. */
  refund?: { outputs?: SerializedOutputData[] };
  state: 'held' | 'paid' | 'back';
}

/** So long is a host that went silent not given a piece of this video. */
const AWAY_MS = 30 * 86_400_000;

interface State {
  descriptor: BackupDescriptor;
  placements: Placement[];
  /** Hosts that lost or faked a piece: never used again for this video. */
  banned: string[];
  /** Hosts whose piece was given up because they were silent for days, and when: tried again after a month (AWAY_MS). */
  away?: Record<string, number>;
  spent: number;
  checks: number;
  failedChecks: number;
  repairs: number;
  moves?: number;
  /** What the piece keys are derived from. */
  secret?: string;
  /** Periods' pay made ahead for hosts, and the checkers that carry copies of it while the creator is away. */
  vouchers?: Voucher[];
  checkers?: { url: string; token: string }[];
  /** Generations used up so far, per piece: every try at placing one takes a new one, so no two hosts are ever sent the same bytes. */
  tries?: Record<number, number>;
}

export interface Store {
  load(): Promise<string | null>;
  save(data: string): Promise<void>;
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

export function bundle(blobs: Uint8Array[]): { data: Uint8Array; refs: BlobRef[] } {
  const data = new Uint8Array(blobs.reduce((t, b) => t + b.length, 0));
  let at = 0;
  for (const b of blobs) {
    data.set(b, at);
    at += b.length;
  }
  return { data, refs: blobs.map((b) => ({ sha256: sha256(b), size: b.length })) };
}

/** Split a rebuilt bundle back into blobs, checking every hash. */
export function unbundle(data: Uint8Array, refs: BlobRef[]): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  let at = 0;
  for (const r of refs) {
    const b = data.slice(at, at + r.size);
    at += r.size;
    if (sha256(b) !== r.sha256) throw new Error(`restored blob ${r.sha256.slice(0, 8)} does not match its hash`);
    out.set(r.sha256, b);
  }
  return out;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The longest a host may take over a piece: half a minute, and 50 KB/s. */
export const transferMs = (bytes: number) => 30_000 + Math.ceil(bytes / 50);

/** A response's body, given up as soon as it is longer than it may be. */
const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
};
/** Is the storage host at `url` the one that signs with `pubkey`? (By its own word; its offer, signed, names the address.) */
export const hostIs = async (url: string, pubkey: string): Promise<boolean> => (await hostKey(url)) === pubkey;
/** The key that the storage host at an address says is its own. */
export async function hostKey(url: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${url}/storage/info`, { signal: AbortSignal.timeout(30_000), redirect: 'error' });
    if (!res.ok) return undefined;
    return (JSON.parse(Buffer.from((await readAtMost(res, 65_536)) ?? []).toString()) as { pubkey?: string }).pubkey;
  } catch {
    return undefined;
  }
}

export { readAtMost };

/** A whole piece from a host, if its bytes are the ones named. */
export async function fetchPiece(host: string, sha: string, size = 512 * 1024 * 1024): Promise<Uint8Array | undefined> {
  try {
    const res = await fetch(`${host}/storage/${sha}`, { signal: AbortSignal.timeout(transferMs(size)) });
    if (!res.ok) return undefined;
    const b = await readAtMost(res, size);
    return b && sha256(b) === sha ? b : undefined;
  } catch {
    return undefined;
  }
}

/** Ask a host for these chunks; the good ones among its answer, or undefined if it gave no answer. */
async function askChunks(host: string, piece: PieceRef, chunkSize: number, indices: number[], limitMs: number): Promise<{ status: number; proofs?: ChunkProof[] }> {
  try {
    const res = await fetch(`${host}/storage/${piece.sha256}/challenge`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ indices }), signal: AbortSignal.timeout(Math.ceil(limitMs)) });
    if (!res.ok) return { status: res.status };
    const b = await readAtMost(res, indices.length * (2 * chunkSize + 4096) + 4096);
    if (!b) return { status: 200 };
    const { proofs } = JSON.parse(Buffer.from(b).toString()) as { proofs: ChunkProof[] };
    return { status: 200, ...(Array.isArray(proofs) && { proofs }) };
  } catch (e) {
    return { status: e instanceof SyntaxError ? 200 : 0 };
  }
}

/**
 * The bundle, from the hosts: any k whole pieces; or, if fewer can be had,
 * from whatever good chunks there are. Hosts that refuse a download, or whose
 * piece has a bad spot, still answer checks, and a check gives chunks: any k
 * good chunks at each position are enough.
 */
export async function collect(d: BackupDescriptor, keyOf: KeyOf = (i) => d.pieceKeys?.[i], log: (m: string) => void = () => {}): Promise<Uint8Array> {
  const usable = d.pieces.filter((p) => p.hosts.length && (!d.unique || keyOf(p.index)));
  if (d.unique && !usable.length) throw new Error('the pieces are encrypted: restoring needs the piece keys, from the creator or released by them');
  const open = (p: PieceRef, b: Uint8Array) => (d.unique ? maskPiece(keyOf(p.index)!, b) : b);
  const shards: (Uint8Array | undefined)[] = Array(d.n).fill(undefined);
  const queue = [...usable];
  let got = 0;
  // k at a time; a host that fails is made up for by the next.
  await Promise.all(
    Array.from({ length: d.k }, async () => {
      for (let p = queue.shift(); p; p = queue.shift())
        for (const host of p.hosts) {
          const b = await fetchPiece(host, p.sha256, p.size);
          if (!b) continue;
          shards[p.index] = open(p, b);
          got++;
          return;
        }
    }),
  );
  if (got >= d.k) {
    log(`fetched ${got} of ${d.n} pieces; rebuilding`);
    return decode(shards, d.k, d.n, d.size);
  }
  log(`only ${got} whole pieces could be fetched (${d.k} needed): asking for the others chunk by chunk`);
  const n = chunkCount(d.shardSize, d.chunkSize);
  const parts = await Promise.all(
    d.pieces.map(async (p) => {
      if (shards[p.index]) return { bytes: shards[p.index]!, good: undefined };
      const good = new Set<number>();
      const bytes = new Uint8Array(d.shardSize);
      if (!usable.includes(p)) return { bytes, good };
      for (const host of p.hosts) {
        // (Two requests in a row without one good chunk: this host has nothing to give.)
        for (let at = 0, bad = 0; at < n && bad < 2; at += 64) {
          const want = Array.from({ length: Math.min(64, n - at) }, (_, i) => at + i).filter((c) => !good.has(c));
          if (!want.length) continue;
          const { proofs } = await askChunks(host, p, d.chunkSize, want, 30_000);
          const before = good.size;
          for (const pr of proofs ?? [])
            if (want.includes(pr.index) && verifyProof(p.root, p.size, pr, d.chunkSize)) {
              bytes.set(Buffer.from(pr.chunk, 'base64'), pr.index * d.chunkSize);
              good.add(pr.index);
            }
          bad = good.size > before ? 0 : bad + 1;
        }
      }
      return { bytes: open(p, bytes), good };
    }),
  );
  const data = new Uint8Array(d.shardSize * d.k);
  for (let c = 0; c < n; c++) {
    const at = c * d.chunkSize;
    const len = Math.min(d.chunkSize, d.shardSize - at);
    const have = parts.map((p) => (!p.good || p.good.has(c) ? p.bytes.subarray(at, at + len) : undefined));
    const count = have.filter(Boolean).length;
    if (count < d.k) throw new Error(`only ${count} of the ${d.k} pieces needed could be fetched (${got} whole; chunk ${c} is in no more)`);
    const part = decode(have, d.k, d.n, d.k * len);
    for (let j = 0; j < d.k; j++) data.set(part.subarray(j * len, (j + 1) * len), j * d.shardSize + at);
  }
  return data.subarray(0, d.size);
}

/**
 * Every blob of the video, rebuilt from any k pieces and checked against the
 * creator's hashes. `keyOf`: the piece keys, where the record does not carry
 * them (`releasable`); the creator's own agent has them (BackupAgent.restore).
 */
export async function restore(d: BackupDescriptor, log: (m: string) => void = () => {}, keyOf?: KeyOf): Promise<Map<string, Uint8Array>> {
  return unbundle(await collect(d, keyOf, log), d.blobs);
}

/** Piece keys from the creator's secret. */
export const keysFrom = (d: BackupDescriptor, secret: string): KeyOf => (i) => d.unique && pieceKey(secret, d.unique.salt, i, d.unique.generations[i]!);

/**
 * The record with its piece keys, for the creator to give to whom they like
 * (their release agents, or everyone): with it, anyone can restore the
 * encrypted files. A host that gets it can answer for a piece without storing
 * it, so not before the checks have served their purpose.
 */
export const releasable = (d: BackupDescriptor, secret: string): BackupDescriptor => (d.unique ? { ...d, pieceKeys: d.pieces.map((p) => keysFrom(d, secret)(p.index)!) } : d);

export type HostCheck = 'ok' | 'unreachable' | 'missing' | 'failed';
export const HOST_CHECK_WHY: Record<Exclude<HostCheck, 'ok'>, string> = {
  unreachable: 'unreachable',
  missing: 'says it no longer has the piece',
  failed: 'failed the chunk check (piece altered or partly missing)',
};

/**
 * One check of one host: `samples` random chunks of the piece, each with its
 * Merkle path to the root the checker kept. A host that has lost a fraction f
 * of the piece passes with probability (1 − f)^samples. Used by the backup
 * agent and by endowment auditors.
 */
export async function challengeHost(url: string, piece: { sha256: string; root: string; size: number }, chunkSize = CHUNK, samples = 16, limitMs = 30_000): Promise<HostCheck> {
  const indices = randomIndices(piece.size, samples, chunkSize);
  const { status, proofs } = await askChunks(url, { ...piece, index: 0, hosts: [] }, chunkSize, indices, limitMs);
  if (status === 0 || status >= 500) return 'unreachable';
  const ok = !!proofs && proofs.length === indices.length && proofs.every((pr, i) => pr.index === indices[i] && verifyProof(piece.root, piece.size, pr, chunkSize));
  return ok ? 'ok' : status === 404 ? 'missing' : 'failed';
}

const lastStamp = new Map<string, number>();
/**
 * The creator's signed, public record of a backup (addressable per manifest:
 * replaced after each repair). Each version gets a later timestamp than the
 * last, even within one second: relays keep only the newest, and of two from
 * the same second they may keep either.
 *
 * With `secret`, only the creator can read it, and it does not say which video
 * it is for (it does say that this creator has a backup). Without, it is
 * public: which video, which hosts.
 * `from`: what its piece keys come from, if that is an earlier secret of the
 * creator's (who has moved to another key since): kept in the sealed record.
 */
export function backupEvent(d: BackupDescriptor, sk: string, secret?: string, from = secret): NostrEvent {
  const created_at = Math.max(Math.floor(Date.now() / 1000), (lastStamp.get(d.manifestSha256) ?? 0) + 1);
  lastStamp.set(d.manifestSha256, created_at);
  if (secret) {
    const name = recordName(secret, d.manifestSha256);
    return sign({ kind: KIND.backup, content: sealRecord(secret, name, from === secret ? d : { ...d, from }), tags: [['d', name]], created_at }, sk);
  }
  return sign({ kind: KIND.backup, content: JSON.stringify(d), tags: [['d', d.manifestSha256], ['x', d.manifestSha256], ['title', d.title]], created_at }, sk);
}

/** What a record says, and the secret that its piece keys come from. */
export function openBackup(ev: NostrEvent, secret?: string): { d: BackupDescriptor; secret?: string } | undefined {
  try {
    const sealed = secret && !tagValue(ev, 'x');
    const { from, ...d } = (sealed ? openRecord(secret, tagValue(ev, 'd')!, ev.content) : JSON.parse(ev.content)) as BackupDescriptor & { from?: string };
    return ev.kind === KIND.backup && d.v === 1 && d.pieces.length === d.n ? { d, ...(sealed && { secret: from ?? secret }) } : undefined;
  } catch {
    return undefined;
  }
}
export const parseBackup = (ev: NostrEvent, secret?: string): BackupDescriptor | undefined => openBackup(ev, secret)?.d;

/** The encrypted files on a disk of the creator's. */
export interface OwnCopy {
  load(): Promise<Uint8Array | null>;
  save(bundle: Uint8Array): Promise<void>;
}

export interface AgentOptions {
  payer: ChannelPayer;
  /**
   * What this buyer knows of hosts, across all its backups (every check is
   * recorded), and how to save it. Hosts are ranked by expected cost: price
   * plus the chance of losing the piece times the cost of a repair.
   */
  ledger?: { hosts: HostLedger; save?: () => Promise<void> };
  /** Other buyers' records of hosts, from attesters this one trusts (never strangers: they could be the host). */
  attested?: Map<string, HostRecord[]>;
  prior?: ReliabilityPrior;
  /** What losing a piece costs, in periods of its price. Default 10. */
  repairCostPeriods?: number;
  store?: Store;
  /** Chunks sampled per check (a host missing a fraction f of its piece passes with probability (1-f)^samples). */
  samples?: number;
  /** Silent for this long: treated as gone. Default: three days, or three periods if they are shorter than a day. */
  silentLimitMs?: number;
  /** The most the whole backup may cost a month, in the mint's unit: hosts dearer than their share of it are not used. */
  maxMonthly?: number;
  /** The creator's own copy of the encrypted files: repairs are made from it, and it survives every host. */
  own?: OwnCopy;
  /** Is this device online? Asked when no host at all answers, so that our own outage is not held against them. Default: does the mint answer? */
  online?: () => Promise<boolean>;
  /** Called with the descriptor whenever it changes (e.g. to publish it on relays), and the secret that the piece keys come from. */
  publish?: (d: BackupDescriptor, secret?: string) => Promise<void>;
  log?: (m: string) => void;
}

export class BackupAgent {
  private constructor(
    private s: State,
    private readonly o: AgentOptions,
  ) {}

  private log(m: string) {
    this.o.log?.(`backup of "${this.s.descriptor.title}": ${m}`);
  }
  private save() {
    return this.o.store?.save(JSON.stringify(this.s));
  }

  get descriptor() {
    return this.s.descriptor;
  }
  /** What the piece keys come from: the creator's secret when the backup was made (the creator may have another key now). */
  get secret() {
    return this.s.secret;
  }
  get report() {
    const { spent, checks, failedChecks, repairs } = this.s;
    return { spent, checks, failedChecks, repairs, moves: this.s.moves ?? 0, pieces: this.s.placements.map((p) => ({ index: p.index, host: p.host, hostKey: p.hostKey, state: p.state, price: p.price, periodSec: p.periodSec, periodsPaid: p.periodsPaid, why: p.why })) };
  }

  static async load(o: AgentOptions & { store: Store }): Promise<BackupAgent | undefined> {
    const raw = await o.store.load();
    return raw ? new BackupAgent(JSON.parse(raw) as State, o) : undefined;
  }

  /** Pick n hosts with different keys (cheapest first), encode, encrypt each piece, upload. */
  static async create(
    o: AgentOptions & {
      blobs: Uint8Array[]; manifestSha256: string; title: string; k: number; n: number; offers: Candidate[]; mint: string; unit: string;
      /** What piece keys are derived from (backupSecret); by default a random one, kept in the agent's store only. */
      secret?: string;
      /** Pieces as they come from the erasure code, which anyone can rebuild and hosts can fake: for endowments only, whose auditors must rebuild them. */
      plain?: boolean;
    },
  ): Promise<BackupAgent> {
    const { data, refs } = bundle(o.blobs);
    const shards = encodeBundle(data, o.k, o.n, !o.plain);
    const shardSize = shards[0]!.length;
    const descriptor: BackupDescriptor = {
      v: 1, manifestSha256: o.manifestSha256, title: o.title, k: o.k, n: o.n, size: data.length, shardSize, chunkSize: CHUNK, blobs: refs,
      pieces: shards.map((_, index) => ({ index, sha256: '', root: '', size: shardSize, hosts: [] })),
      ...(!o.plain && { unique: { salt: newSalt(), generations: shards.map(() => -1) } }),
    };
    const agent = new BackupAgent({ descriptor, placements: [], banned: [], spent: 0, checks: 0, failedChecks: 0, repairs: 0, ...(!o.plain && { secret: o.secret ?? newBackupSecret() }) }, o);
    await o.own?.save(data);
    const candidates = agent.candidates(o.offers, o.mint, o.unit, shardSize);
    agent.log(`choosing from ${candidates.length} hosts by expected cost: ${candidates.slice(0, o.n).map((c) => `${c.name ?? c.url} ${c.pricePerGBMonth}${isBid(c) ? ' (bid)' : ''}`).join(', ')}`);
    if (candidates.length < o.n) throw new Error(`need ${o.n} storage hosts with different keys, found ${candidates.length}`);
    for (const [i, shard] of shards.entries()) {
      let placed = false;
      while (!placed && candidates.length) placed = await agent.place(i, shard, candidates.shift()!);
      if (!placed) throw new Error(`no host accepted piece ${i}`);
    }
    agent.log(`stored as ${o.n} pieces of ${(shardSize / 1024).toFixed(0)} KiB (any ${o.k} rebuild it) with ${o.n} host keys (whether they are ${o.n} different people, nobody can tell)`);
    await agent.save();
    await o.publish?.(descriptor, agent.s.secret);
    return agent;
  }

  /** This backup's piece keys (undefined for plain pieces). */
  get keyOf(): KeyOf {
    return this.s.secret ? keysFrom(this.s.descriptor, this.s.secret) : () => undefined;
  }
  /** The video's encrypted files, from the hosts alone: what a creator who lost everything else would get. */
  restore(): Promise<Map<string, Uint8Array>> {
    return restore(this.s.descriptor, (m) => this.log(m), this.keyOf);
  }

  /** The bundle, from the creator's own copy if it is whole, else from the hosts (and the own copy is then made good). */
  private async bundle(): Promise<Uint8Array | undefined> {
    const d = this.s.descriptor;
    const good = (b: Uint8Array | null | undefined): b is Uint8Array => {
      try {
        return !!b && b.length === d.size && !!unbundle(b, d.blobs);
      } catch {
        return false;
      }
    };
    const own = await this.o.own?.load().catch(() => null);
    if (good(own)) return own;
    if (this.o.own) this.log(`the creator's own copy is ${own ? 'damaged' : 'missing'}: making it again from the hosts`);
    try {
      const b = await collect(d, this.keyOf, (m) => this.log(m));
      if (!good(b)) throw new Error('what the hosts gave does not match the hashes');
      await this.o.own?.save(b);
      return b;
    } catch (e) {
      this.log(`could not read the video back from the hosts: ${(e as Error).message}`);
      return undefined;
    }
  }
  /** Is the creator's own copy whole? If not, it is made again from the hosts. */
  async checkOwn(): Promise<boolean> {
    return !this.o.own || !!(await this.bundle());
  }

  /** Expected cost per month of keeping `bytes` with a host at `perGBMonth`, given what is known of it. */
  private expectedMonthly(host: string, bytes: number, perGBMonth: number, periodSec: number) {
    return effectivePrice(periodPrice(bytes, perGBMonth, periodSec) * (2_592_000 / periodSec), this.failure(host), this.o.repairCostPeriods);
  }
  /** Chance this host fails its next check; 0 (price alone) without a ledger. */
  private failure(host: string) {
    return this.o.ledger ? hostFailure(host, this.o.ledger.hosts, this.o.attested ?? new Map(), this.o.prior) : 0;
  }

  /**
   * Hosts able to take a piece, by expected cost (random among equals),
   * excluding operators already used or banned. A bid beats the same host's
   * list price; each host appears once.
   */
  candidates(offers: Candidate[], mint: string, unit: string, bytes: number): Candidate[] {
    const cap = this.o.maxMonthly === undefined ? Infinity : this.o.maxMonthly / this.s.descriptor.n;
    const used = new Set([...this.s.placements.filter((p) => p.state === 'ok').map((p) => p.hostKey), ...this.s.banned, ...Object.entries(this.s.away ?? {}).filter(([, at]) => Date.now() - at < AWAY_MS).map(([h]) => h)]);
    const best = new Map<string, { x: Candidate; cost: number }>();
    for (const x of offers) {
      if (x.mint !== mint || x.unit !== unit || x.maxBytes < bytes || used.has(x.host) || (isBid(x) && x.validUntil < now())) continue;
      if (!(x.periodSec > 0 && x.pricePerGBMonth >= 0) || periodPrice(bytes, x.pricePerGBMonth, x.periodSec) * (2_592_000 / x.periodSec) > cap) continue;
      const cost = this.expectedMonthly(x.host, bytes, x.pricePerGBMonth, x.periodSec);
      const had = best.get(x.host);
      if (!had || cost < had.cost) best.set(x.host, { x, cost });
    }
    return [...best.values()]
      .map((b) => ({ ...b, r: Math.random() }))
      .sort((a, b) => a.cost - b.cost || a.x.pricePerGBMonth - b.x.pricePerGBMonth || a.r - b.r)
      .map(({ x }) => x);
  }

  /** Give piece `index` to a host, encrypted afresh, at the price it offered. */
  private async place(index: number, shard: Uint8Array, host: Candidate): Promise<boolean> {
    const { unique, pieces } = this.s.descriptor;
    // An offer may name anyone's address: it counts only if the host there says that it made it, and one address gets
    // one piece, whatever keys it goes by (review 55, L1).
    if (this.s.placements.some((p) => p.state === 'ok' && p.index !== index && originOf(p.host) === originOf(host.url))) return false;
    if (!(await hostIs(host.url, host.host))) {
      this.log(`${host.url} is not the storage host that ${host.host.slice(0, 8)}'s offer says it is: not used`);
      return false;
    }
    const generation = ((this.s.tries ??= {})[index] ?? 0);
    if (unique) this.s.tries[index] = generation + 1;
    const bytes = unique ? maskPiece(pieceKey(this.s.secret!, unique.salt, index, generation), shard) : shard;
    const piece = { index, sha256: sha256(bytes), root: merkleRoot(bytes), size: bytes.length, hosts: [host.url] };
    try {
      const res = await fetch(`${host.url}/storage/${piece.sha256}`, { method: 'PUT', body: bytes as unknown as BodyInit, headers: isBid(host) ? { 'X-PPK-Bid': host.id } : {}, signal: AbortSignal.timeout(transferMs(bytes.length)) });
      if (!res.ok) {
        this.log(`${host.url} did not take piece ${index}: ${res.status} ${Buffer.from((await readAtMost(res, 500)) ?? []).toString()}`);
        return false;
      }
      const answer = await readAtMost(res, 65_536);
      const r = JSON.parse(Buffer.from(answer ?? []).toString()) as { root: string; size: number; price: number; periodSec: number };
      if (r.root !== piece.root || r.size !== piece.size) return false; // it did not store what we sent
      // Its word binds it: a quote exactly; a list price may have moved since it was announced (hosts announce again at a tenth).
      const most = periodPrice(piece.size, host.pricePerGBMonth * (isBid(host) ? 1 : 1.25), host.periodSec);
      if (!(Number.isInteger(r.price) && r.price > 0 && r.price <= most && r.periodSec >= host.periodSec)) {
        this.log(`${host.url} offered ${most} per ${host.periodSec} s at most and then asked ${r.price} per ${r.periodSec} s: not used`);
        return false;
      }
      // The first period is paid at the next look, which is due now: hosts keep nothing long that nobody has paid for.
      const at = Date.now() - r.periodSec * 1000;
      this.s.placements = this.s.placements.filter((p) => p.index !== index);
      this.s.placements.push({ index, host: host.url, hostKey: host.host, price: r.price, periodSec: r.periodSec, lastCheck: at, lastPaid: at, state: 'ok', periodsPaid: 0 });
      pieces[index] = piece;
      if (unique) unique.generations[index] = generation;
      return true;
    } catch (e) {
      this.log(`could not give piece ${index} to ${host.url}: ${(e as Error).message}`);
      return false;
    }
  }

  /**
   * Look at every host whose turn it is: a few random chunks against the
   * root. Each is looked at daily (or once a period, if that is shorter) and
   * paid once a period, only if every chunk verifies. A look or a payment
   * that does not get through is tried again within the hour, not a period
   * later, as hosts delete what nobody pays for. `force`: look at all of
   * them and pay them now. Returns the pieces found lost.
   */
  async check(force = false): Promise<number> {
    const d = this.s.descriptor;
    const due = this.s.placements.filter((p) => p.state === 'ok' && (force || Date.now() >= (p.nextLook ?? p.lastCheck + p.periodSec * 1000)));
    let lost = 0;
    const silent: Placement[] = [];
    const retry = (p: Placement) => void (p.nextLook = Date.now() + Math.min(HOUR, (p.periodSec * 1000) / 8));
    await Promise.all(
      due.map(async (p) => {
        const period = p.periodSec * 1000;
        this.s.checks++;
        const r = await challengeHost(p.host, d.pieces[p.index]!, d.chunkSize, this.o.samples ?? 16, Math.min(30_000, period / 2));
        if (r === 'unreachable') return void silent.push(p);
        p.silentSince = undefined;
        this.o.ledger?.hosts.record(p.hostKey, r === 'ok');
        if (r !== 'ok') {
          this.s.failedChecks++;
          lost += this.markLost(p, HOST_CHECK_WHY[r]);
          return;
        }
        const paid = (p.lastPaid ??= p.lastCheck);
        p.lastCheck = Date.now();
        if (force || p.lastCheck >= paid + period) {
          if (!(await this.pay(p))) return retry(p);
          p.lastPaid = Date.now();
        }
        p.nextLook = Math.min(Date.now() + DAY, p.lastPaid + period);
      }),
    );
    // Nobody at all answered: is it us?
    const ours = silent.length > 0 && silent.length === due.length && !(await (this.o.online ?? (() => this.mintAnswers()))());
    if (ours) this.log('no host answers and neither does the mint: this device seems to be offline; trying again soon');
    for (const p of silent) {
      retry(p);
      if (ours) continue;
      // Maybe a blip: not paid, looked at again soon, and gone after some days of it.
      this.s.failedChecks++;
      if (p.silentSince === undefined) this.o.ledger?.hosts.record(p.hostKey, false);
      p.silentSince ??= Date.now();
      if (Date.now() - p.silentSince >= (this.o.silentLimitMs ?? 3 * Math.min(DAY, p.periodSec * 1000))) lost += this.markLost(p, HOST_CHECK_WHY.unreachable, true);
    }
    await this.save();
    await this.o.ledger?.save?.();
    return lost;
  }

  private mintAnswers() {
    return fetch(`${this.o.payer.wallet.mintUrl}/v1/info`, { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => false);
  }

  /** Pay a host that passed for one period. */
  private async pay(p: Placement): Promise<boolean> {
    // First with pay made ahead for this host, if any is left.
    for (const v of this.s.vouchers ?? []) {
      if (v.state !== 'held' || !v.proofs || v.host !== p.host || v.piece !== this.s.descriptor.pieces[p.index]!.sha256 || v.locktime < Date.now() / 1000 + 300) continue;
      const res = await fetch(`${p.host}/storage/${v.piece}/voucher`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proofs: v.proofs, salt: v.salt }), signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
      if (!res || res.status === 503) return false; // it may have it, or its mint is busy: the same one again next time
      if (!res.ok) break;
      v.state = 'paid';
      p.periodsPaid++;
      this.s.spent += v.amount;
      return true;
    }
    try {
      const { res } = await this.o.payer.buy(p.host, `${p.host}/storage/${this.s.descriptor.pieces[p.index]!.sha256}/pay`, p.price, { capacity: p.price * 24, lifetime: 86_400 });
      if (!res.ok) throw new Error(`${res.status} ${await said(res)}`);
      p.periodsPaid++;
      this.s.spent += p.price;
      return true;
    } catch (e) {
      this.log(`could not pay ${p.host}: ${(e as Error).message}`);
      return false;
    }
  }

  /**
   * Before going away: leave the checks to `checkers` (tube/checker.ts), with
   * `periods` periods' pay for each host, locked to that host. Each checker
   * is told of some pieces only (each piece goes to two of them, if there are
   * two, so that one going away loses nothing), by address and hash: not
   * which video, whose, or any key. They cannot repair: that needs the keys.
   */
  async leave(o: { checkers: string[]; periods: number }): Promise<{ locked: number; until: number }> {
    if (!o.checkers.length || !(Number.isInteger(o.periods) && o.periods >= 0 && o.periods <= 400)) throw new Error('name at least one checker, and 0 to 400 periods');
    if (this.s.checkers?.length) throw new Error('already left to checkers: come back first');
    const d = this.s.descriptor;
    const pieces = this.s.placements.filter((p) => p.state === 'ok');
    const { wallet: funder } = this.o.payer;
    const wallet = new Wallet(funder.mintUrl, { unit: funder.unit });
    await wallet.loadMint();
    const longest = Math.max(...pieces.map((p) => p.periodSec));
    const until = Math.ceil(Date.now() / 1000 + (o.periods + 1) * longest);
    const vouchers = (this.s.vouchers ??= []);
    let locked = 0;
    const thisTime = new Set<Voucher>();
    for (const p of pieces) {
      const due = (i: number) => (p.lastPaid ?? p.lastCheck) + (i + 1) * p.periodSec * 1000;
      // What an earlier time away left (or a try that no checker took) pays the first periods, as far as its host can still claim it then.
      const old = vouchers.filter((v) => v.piece === d.pieces[p.index]!.sha256 && v.host === p.host && v.state === 'held' && v.proofs).sort((x, y) => x.locktime - y.locktime);
      let n = 0;
      for (const v of old) if (n < o.periods && v.locktime > due(n) / 1000 + Math.max(3600, p.periodSec)) (v.due = due(n++)), thisTime.add(v);
      if (n >= o.periods) continue;
      const res = await fetch(`${p.host}/storage/info`, { signal: AbortSignal.timeout(30_000) });
      const { endowKey } = JSON.parse(Buffer.from((await readAtMost(res, 65_536)) ?? []).toString()) as { endowKey?: string };
      if (!endowKey || !/^0[23][0-9a-f]{64}$/.test(endowKey)) throw new Error(`${p.host} takes no pay in advance`);
      const refund = newSecpKey();
      const salt = randomBytes(32).toString('hex');
      // (Two weeks past the end, for a creator who comes back late: the checks go on, and so must the pay.)
      const locktime = until + Math.max(3600, Math.min(14 * 86_400, 2 * p.periodSec));
      const outputs = voucherOutputs(wallet, { piece: d.pieces[p.index]!.sha256, salt, hostKey: endowKey, refundKey: refund.pk, locktime, net: p.price, count: o.periods - n });
      const made = outputs.map((x, i): Voucher => ({
        piece: d.pieces[p.index]!.sha256, host: p.host, due: due(n + i), locktime, refundSk: refund.sk, salt,
        amount: x.reduce((t, y) => t + y.blindedMessage.amount.toNumber(), 0), outputs: x.map((y) => OutputData.serialize(y)), state: 'held',
      }));
      vouchers.push(...made);
      for (const v of made) thisTime.add(v);
      await this.save(); // before the swap: what a lost answer held is fetched again from these (settleVouchers)
      const proofs = await fundVouchers(funder, outputs);
      made.forEach((v, i) => (v.proofs = serializeProofs(proofs[i]!)));
      locked += made.reduce((t, v) => t + v.amount, 0);
      await this.save();
    }
    const copies = Math.min(2, o.checkers.length);
    const jobs = o.checkers.map((url) => ({ url, job: { token: randomBytes(32).toString('hex'), until, pieces: [] } as CheckerJob }));
    pieces.forEach((p, i) => {
      const { sha256: sha, root, size } = d.pieces[p.index]!;
      const pay = vouchers.filter((v) => thisTime.has(v) && v.piece === sha && v.state === 'held' && v.proofs).sort((x, y) => x.due - y.due).map((v) => ({ due: v.due, proofs: v.proofs!, salt: v.salt }));
      for (let c = 0; c < copies; c++) jobs[(i + c) % jobs.length]!.job.pieces.push({ url: p.host, sha256: sha, root, size, chunkSize: d.chunkSize, everySec: Math.min(86_400, p.periodSec), pay });
    });
    this.s.checkers = [];
    for (const { url, job } of jobs) {
      if (!job.pieces.length) continue;
      this.s.checkers.push({ url, token: job.token });
      await this.save(); // (its token first: `back` can then end the job even if this answer is lost)
      const res = await fetch(`${url}/checker/job`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(job), signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`${url} did not take the job: ${res.status} ${Buffer.from((await readAtMost(res, 500)) ?? []).toString()}`);
    }
    this.log(`left to ${this.s.checkers.length} checker(s) until ${new Date(until * 1000).toISOString()}, with ${locked} ${funder.unit} locked to the hosts`);
    return { locked, until };
  }

  /**
   * Back again: end the checkers' jobs and hear what they saw. Their word is
   * a hint, not proof: every host they found wanting is looked at again by
   * the next `check`. What the mint says was claimed was paid.
   */
  async back(): Promise<{ checker: string; report?: CheckerReport }[]> {
    const out: { checker: string; report?: CheckerReport }[] = [];
    for (const c of this.s.checkers ?? []) {
      try {
        const res = await fetch(`${c.url}/checker/job`, { method: 'DELETE', headers: { Authorization: `Bearer ${c.token}` }, signal: AbortSignal.timeout(30_000) });
        const body = await readAtMost(res, 4 << 20);
        if (!res.ok && res.status !== 404) throw new Error(`${res.status}`);
        out.push({ checker: c.url, ...(res.ok && body && { report: JSON.parse(Buffer.from(body).toString()) as CheckerReport }) });
      } catch (e) {
        this.log(`checker ${c.url} does not answer (${(e as Error).message}): its job ends by itself`);
        out.push({ checker: c.url });
      }
    }
    this.s.checkers = [];
    await this.settleVouchers();
    for (const p of this.s.placements) {
      const sha = this.s.descriptor.pieces[p.index]!.sha256;
      const paid = (this.s.vouchers ?? []).filter((v) => v.piece === sha && v.state === 'paid').map((v) => v.due);
      if (paid.length) p.lastPaid = Math.min(Date.now(), Math.max(p.lastPaid ?? 0, ...paid));
      if (p.state === 'ok') p.nextLook = 0;
    }
    await this.save();
    return out;
  }

  /** What became of the pay made ahead: claimed by its host, or past its locktime and taken back into the wallet. Returns what came back. */
  async settleVouchers(): Promise<number> {
    const held = (this.s.vouchers ?? []).filter((v) => v.state === 'held');
    if (!held.length) return 0;
    const { wallet: funder } = this.o.payer;
    const wallet = new Wallet(funder.mintUrl, { unit: funder.unit });
    await wallet.loadMint();
    let back = 0;
    for (const v of held) {
      try {
        // (No proofs: the swap that makes them was cut short. If the mint did sign, they are ours to fetch. While the
        // wallet does not know what came of it, it may still sign. Asked first: the wallet may find out in between.)
        const open = !v.proofs && funder.unsettled(v.outputs.map((x) => OutputData.deserialize(x)));
        const proofs = v.proofs ? deserializeProofs(v.proofs) : await restoreClaim(wallet, v.outputs);
        if (!proofs && open) continue;
        if (!proofs) {
          v.state = 'back'; // never made: the money never left the wallet
          continue;
        }
        v.proofs = serializeProofs(proofs);
        // (Taken back before, and the answer lost: what the mint signed then is ours. If it is at work on it still, no host
        // has claimed it. The state is asked first: our own that goes through in between is not taken for a host's.)
        const state = await slotState(wallet, proofs);
        const earlier = v.refund?.outputs && (await restoreClaim(wallet, v.refund.outputs));
        if (earlier) {
          if ((await slotState(wallet, earlier)) === 'unspent') {
            await funder.add(earlier);
            back += earlier.reduce((t, p) => t + p.amount.toNumber(), 0);
          }
          v.state = 'back';
        } else if (state === 'pending') continue;
        else if (state !== 'unspent') {
          v.state = 'paid';
          this.s.spent += v.amount;
          const p = this.s.placements.find((x) => this.s.descriptor.pieces[x.index]!.sha256 === v.piece);
          if (p) p.periodsPaid++;
        } else if (v.locktime < Date.now() / 1000 - 1) {
          const got = await claimSaved(wallet, proofs, v.refundSk, (v.refund ??= {}), async () => this.save());
          await funder.add(got);
          v.state = 'back';
          back += got.reduce((t, p) => t + p.amount.toNumber(), 0);
        }
      } catch (e) {
        this.log(`could not settle pay made ahead for ${v.host}: ${(e as Error).message}`);
      }
      await this.save();
    }
    this.s.vouchers = this.s.vouchers!.filter((v) => v.state !== 'back');
    await this.save();
    return back;
  }

  private markLost(p: Placement, why: string, silent = false) {
    p.state = 'lost';
    p.why = why;
    // (An outage is no fraud: in a small market, a few of them over the years would leave no host to use.)
    if (silent) (this.s.away ??= {})[p.hostKey] = Date.now();
    else this.s.banned.push(p.hostKey);
    this.log(`piece ${p.index} on ${p.host} lost: ${why}`);
    return 1;
  }

  /**
   * Move pieces to cheaper hosts: when a host not yet used for this video
   * would cost at least `minSaving` less than a piece's current host, by
   * expected cost (so an unproven host must be much cheaper than a proven
   * one), copy the piece there and stop paying the old host, which deletes
   * it after its grace period. Returns pieces moved.
   */
  async rebalance(offers: Candidate[], mint: string, unit: string, o: { minSaving?: number; maxMoves?: number } = {}): Promise<number> {
    const d = this.s.descriptor;
    let moved = 0;
    // Current pieces at their contract prices, dearest first.
    const current = this.s.placements
      .filter((p) => p.state === 'ok')
      .map((p) => ({ p, cost: effectivePrice(p.price * (2_592_000 / p.periodSec), this.failure(p.hostKey), this.o.repairCostPeriods) }))
      .sort((a, b) => b.cost - a.cost);
    for (const { p, cost } of current) {
      if (moved >= (o.maxMoves ?? 2)) break;
      const size = d.pieces[p.index]!.size;
      const best = this.candidates(offers, mint, unit, size)[0];
      if (!best || this.expectedMonthly(best.host, size, best.pricePerGBMonth, best.periodSec) > cost * (1 - (o.minSaving ?? 0.25))) continue;
      const piece = await fetchPiece(p.host, d.pieces[p.index]!.sha256, size);
      if (!piece) continue; // its next check will deal with it
      const shard = d.unique ? maskPiece(this.keyOf(p.index)!, piece) : piece;
      const from = p.host;
      if (await this.place(p.index, shard, best)) {
        moved++;
        this.s.moves = (this.s.moves ?? 0) + 1;
        this.log(`moved piece ${p.index} from ${from} to ${best.url}: ${best.pricePerGBMonth} ${unit} per GB-month${isBid(best) ? ' (bid)' : ''}, cheaper by expected cost`);
      }
    }
    if (moved) {
      await this.save();
      await this.o.publish?.(d, this.s.secret);
    }
    return moved;
  }

  /** Make every lost piece again, from the creator's own copy or k good ones, and give it to a new host. Returns pieces repaired. */
  async repair(offers: Candidate[], mint: string, unit: string): Promise<number> {
    const lost = this.s.placements.filter((p) => p.state === 'lost');
    if (!lost.length) return 0;
    const d = this.s.descriptor;
    const data = await this.bundle();
    if (!data) return 0;
    const shards = encodeBundle(data, d.k, d.n, !!d.unique);
    let repaired = 0;
    for (const p of lost) {
      const shard = shards[p.index]!;
      if (!d.unique && sha256(shard) !== d.pieces[p.index]!.sha256) throw new Error('rebuilt piece does not match its hash');
      const candidates = this.candidates(offers, mint, unit, shard.length);
      let placed = false;
      while (!placed && candidates.length) placed = await this.place(p.index, shard, candidates.shift()!);
      if (placed) {
        repaired++;
        this.s.repairs++;
        this.log(`rebuilt piece ${p.index} and moved it to ${d.pieces[p.index]!.hosts[0]}`);
      } else this.log(`no new host available for piece ${p.index}`);
    }
    await this.save();
    if (repaired) await this.o.publish?.(d, this.s.secret);
    return repaired;
  }
}

/** How large each of a backup's pieces will be, to ask hosts for quotes. */
export const pieceBytesFor = (videoBytes: number, k: number) => Math.max(1, Math.ceil(padme(videoBytes) / k));

/** The n shards of a bundle; `padded`, to one of a few sizes, so that hosts cannot tell a video by its size. */
function encodeBundle(data: Uint8Array, k: number, n: number, padded: boolean): Uint8Array[] {
  if (!padded) return encode(data, k, n).shards;
  const b = new Uint8Array(padme(data.length));
  b.set(data);
  return encode(b, k, n).shards;
}
