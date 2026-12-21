/**
 * A creator's backups: a video's encrypted blobs (signed manifest and
 * segments) are erasure-coded into n pieces, any k of which rebuild it, and
 * each piece is stored with a different paid host. Once per period the agent
 * checks every host (random chunks against a Merkle root it kept) and pays
 * only those that pass; a host that fails or vanishes is replaced by
 * rebuilding its piece from k others. The record of where the pieces are is
 * published on the relays, so anyone can restore the video, even if the
 * creator has lost everything but their key.
 *
 * The agent holds no video data between repairs, only hashes, roots and
 * sizes, so it can be run by someone else for a fee (it cannot leak the
 * video: the pieces are of ciphertext).
 */
import { createHash } from 'node:crypto';
import { decode, encode, rebuild } from '../lib/erasure.ts';
import { CHUNK, merkleRoot, randomIndices, verifyProof, type ChunkProof } from '../lib/merkle.ts';
import type { ChannelPayer } from '../lib/channel-payer.ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../lib/iso.ts';
import { periodPrice } from '../lib/backup-math.ts';
import { HostLedger, effectivePrice, hostFailure, type HostRecord, type ReliabilityPrior } from '../lib/market.ts';
import { KIND, now, parseStorageBid, sign, storageRequestEvent, type NostrEvent, type RelayPool, type StorageBid, type StorageOffer } from './nostr.ts';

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
  pieces: { index: number; sha256: string; root: string; size: number; hosts: string[] }[];
}

interface Placement {
  index: number;
  host: string;
  hostKey: string;
  price: number;
  periodSec: number;
  lastCheck: number;
  /** Checks in a row the host could not be reached. */
  unreachable: number;
  state: 'ok' | 'lost';
  periodsPaid: number;
  why?: string;
}

interface State {
  descriptor: BackupDescriptor;
  placements: Placement[];
  /** Hosts that lost or faked a piece: never used again for this video. */
  banned: string[];
  spent: number;
  checks: number;
  failedChecks: number;
  repairs: number;
  moves?: number;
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

/** Anyone: fetch any k pieces from the hosts in a descriptor and rebuild every blob. */
export async function restore(d: BackupDescriptor, log: (m: string) => void = () => {}): Promise<Map<string, Uint8Array>> {
  const shards: (Uint8Array | undefined)[] = Array(d.n).fill(undefined);
  let got = 0;
  for (const p of d.pieces) {
    if (got >= d.k) break;
    for (const host of p.hosts) {
      const b = await fetchPiece(host, p.sha256);
      if (b) {
        shards[p.index] = b;
        got++;
        break;
      }
    }
  }
  if (got < d.k) throw new Error(`only ${got} of the ${d.k} pieces needed could be fetched`);
  log(`fetched ${got} of ${d.n} pieces; rebuilding`);
  return unbundle(decode(shards, d.k, d.n, d.size), d.blobs);
}

export async function fetchPiece(host: string, sha: string): Promise<Uint8Array | undefined> {
  try {
    const res = await fetch(`${host}/storage/${sha}`);
    if (!res.ok) return undefined;
    const b = new Uint8Array(await res.arrayBuffer());
    return sha256(b) === sha ? b : undefined;
  } catch {
    return undefined;
  }
}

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
export async function challengeHost(url: string, piece: { sha256: string; root: string; size: number }, chunkSize = CHUNK, samples = 16): Promise<HostCheck> {
  const indices = randomIndices(piece.size, samples, chunkSize);
  let proofs: ChunkProof[] | undefined;
  let status = 0;
  try {
    const res = await fetch(`${url}/storage/${piece.sha256}/challenge`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ indices }) });
    status = res.status;
    if (res.ok) proofs = ((await res.json()) as { proofs: ChunkProof[] }).proofs;
  } catch {
    status = 0;
  }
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
 */
export function backupEvent(d: BackupDescriptor, sk: string): NostrEvent {
  const created_at = Math.max(Math.floor(Date.now() / 1000), (lastStamp.get(d.manifestSha256) ?? 0) + 1);
  lastStamp.set(d.manifestSha256, created_at);
  return sign({ kind: KIND.backup, content: JSON.stringify(d), tags: [['d', d.manifestSha256], ['x', d.manifestSha256], ['title', d.title]], created_at }, sk);
}

export function parseBackup(ev: NostrEvent): BackupDescriptor | undefined {
  try {
    const d = JSON.parse(ev.content) as BackupDescriptor;
    return ev.kind === KIND.backup && d.v === 1 && d.pieces.length === d.n ? d : undefined;
  } catch {
    return undefined;
  }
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
  /** Unreachable for this many checks in a row: treated as gone. */
  unreachableLimit?: number;
  /** Called with the descriptor whenever it changes (e.g. to publish it on relays). */
  publish?: (d: BackupDescriptor) => Promise<void>;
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
  get report() {
    const { spent, checks, failedChecks, repairs } = this.s;
    return { spent, checks, failedChecks, repairs, moves: this.s.moves ?? 0, pieces: this.s.placements.map((p) => ({ index: p.index, host: p.host, hostKey: p.hostKey, state: p.state, price: p.price, periodSec: p.periodSec, periodsPaid: p.periodsPaid, why: p.why })) };
  }

  static async load(o: AgentOptions & { store: Store }): Promise<BackupAgent | undefined> {
    const raw = await o.store.load();
    return raw ? new BackupAgent(JSON.parse(raw) as State, o) : undefined;
  }

  /** Pick n distinct hosts (cheapest first, never two pieces with one operator), encode, upload. */
  static async create(
    o: AgentOptions & { blobs: Uint8Array[]; manifestSha256: string; title: string; k: number; n: number; offers: Candidate[]; mint: string; unit: string },
  ): Promise<BackupAgent> {
    const { data, refs } = bundle(o.blobs);
    const enc = encode(data, o.k, o.n);
    const descriptor: BackupDescriptor = {
      v: 1, manifestSha256: o.manifestSha256, title: o.title, k: o.k, n: o.n, size: data.length, shardSize: enc.shardSize, chunkSize: CHUNK, blobs: refs,
      pieces: enc.shards.map((s, index) => ({ index, sha256: sha256(s), root: merkleRoot(s), size: s.length, hosts: [] })),
    };
    const agent = new BackupAgent({ descriptor, placements: [], banned: [], spent: 0, checks: 0, failedChecks: 0, repairs: 0 }, o);
    const candidates = agent.candidates(o.offers, o.mint, o.unit, enc.shardSize);
    agent.log(`choosing from ${candidates.length} hosts by expected cost: ${candidates.slice(0, o.n).map((c) => `${c.name ?? c.url} ${c.pricePerGBMonth}${isBid(c) ? ' (bid)' : ''}`).join(', ')}`);
    if (candidates.length < o.n) throw new Error(`need ${o.n} independent storage hosts, found ${candidates.length}`);
    for (const [i, shard] of enc.shards.entries()) {
      let placed = false;
      while (!placed && candidates.length) placed = await agent.place(i, shard, candidates.shift()!);
      if (!placed) throw new Error(`no host accepted piece ${i}`);
    }
    agent.log(`stored as ${o.n} pieces of ${(enc.shardSize / 1024).toFixed(0)} KiB (any ${o.k} rebuild it) with ${o.n} different hosts`);
    await agent.save();
    await o.publish?.(descriptor);
    return agent;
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
    const used = new Set([...this.s.placements.filter((p) => p.state === 'ok').map((p) => p.hostKey), ...this.s.banned]);
    const best = new Map<string, { x: Candidate; cost: number }>();
    for (const x of offers) {
      if (x.mint !== mint || x.unit !== unit || x.maxBytes < bytes || used.has(x.host) || (isBid(x) && x.validUntil < now())) continue;
      const cost = this.expectedMonthly(x.host, bytes, x.pricePerGBMonth, x.periodSec);
      const had = best.get(x.host);
      if (!had || cost < had.cost) best.set(x.host, { x, cost });
    }
    return [...best.values()]
      .map((b) => ({ ...b, r: Math.random() }))
      .sort((a, b) => a.cost - b.cost || a.x.pricePerGBMonth - b.x.pricePerGBMonth || a.r - b.r)
      .map(({ x }) => x);
  }

  private async place(index: number, shard: Uint8Array, host: Candidate): Promise<boolean> {
    const piece = this.s.descriptor.pieces[index]!;
    try {
      const res = await fetch(`${host.url}/storage/${piece.sha256}`, { method: 'PUT', body: shard as unknown as BodyInit, headers: isBid(host) ? { 'X-PPK-Bid': host.id } : {} });
      if (!res.ok) return false;
      const r = (await res.json()) as { root: string; size: number; price: number; periodSec: number };
      if (r.root !== piece.root || r.size !== piece.size) return false; // it did not store what we sent
      this.s.placements = this.s.placements.filter((p) => p.index !== index);
      this.s.placements.push({ index, host: host.url, hostKey: host.host, price: r.price, periodSec: r.periodSec, lastCheck: Date.now(), unreachable: 0, state: 'ok', periodsPaid: 0 });
      piece.hosts = [host.url];
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Check every host whose period is up: a few random chunks against the
   * root; pay for the period only if they all verify. Returns the pieces found
   * lost in this round.
   */
  async check(force = false): Promise<number> {
    const due = this.s.placements.filter((p) => p.state === 'ok' && (force || Date.now() - p.lastCheck >= p.periodSec * 1000));
    let lost = 0;
    await Promise.all(
      due.map(async (p) => {
        const piece = this.s.descriptor.pieces[p.index]!;
        this.s.checks++;
        p.lastCheck = Date.now();
        const r = await challengeHost(p.host, piece, this.s.descriptor.chunkSize, this.o.samples ?? 16);
        if (r === 'unreachable') {
          // Maybe a blip. Not paid; gone after a few in a row.
          this.s.failedChecks++;
          this.o.ledger?.hosts.record(p.hostKey, false);
          if (++p.unreachable >= (this.o.unreachableLimit ?? 2)) lost += this.markLost(p, 'unreachable');
          return;
        }
        p.unreachable = 0;
        this.o.ledger?.hosts.record(p.hostKey, r === 'ok');
        if (r !== 'ok') {
          this.s.failedChecks++;
          lost += this.markLost(p, HOST_CHECK_WHY[r]);
          return;
        }
        try {
          const { res } = await this.o.payer.buy(p.host, `${p.host}/storage/${piece.sha256}/pay`, p.price, { capacity: p.price * 24, lifetime: 86_400 });
          if (res.ok) {
            p.periodsPaid++;
            this.s.spent += p.price;
          } else this.log(`could not pay ${p.host} (${res.status} ${await res.text()})`);
        } catch (e) {
          this.log(`could not pay ${p.host}: ${(e as Error).message}`);
        }
      }),
    );
    await this.save();
    await this.o.ledger?.save?.();
    return lost;
  }

  private markLost(p: Placement, why: string) {
    p.state = 'lost';
    p.why = why;
    this.s.banned.push(p.hostKey);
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
      const shard = await fetchPiece(p.host, d.pieces[p.index]!.sha256);
      if (!shard) continue; // its next check will deal with it
      const from = p.host;
      if (await this.place(p.index, shard, best)) {
        moved++;
        this.s.moves = (this.s.moves ?? 0) + 1;
        this.log(`moved piece ${p.index} from ${from} to ${best.url}: ${best.pricePerGBMonth} ${unit} per GB-month${isBid(best) ? ' (bid)' : ''}, cheaper by expected cost`);
      }
    }
    if (moved) {
      await this.save();
      await this.o.publish?.(d);
    }
    return moved;
  }

  /** Rebuild every lost piece from k good ones and give it to a new host. Returns pieces repaired. */
  async repair(offers: Candidate[], mint: string, unit: string): Promise<number> {
    const lost = this.s.placements.filter((p) => p.state === 'lost');
    if (!lost.length) return 0;
    const d = this.s.descriptor;
    const shards: (Uint8Array | undefined)[] = Array(d.n).fill(undefined);
    let got = 0;
    for (const p of this.s.placements.filter((x) => x.state === 'ok')) {
      if (got >= d.k) break;
      const b = await fetchPiece(p.host, d.pieces[p.index]!.sha256);
      if (b) {
        shards[p.index] = b;
        got++;
      }
    }
    if (got < d.k) {
      this.log(`cannot repair yet: only ${got} of the ${d.k} pieces needed are reachable`);
      return 0;
    }
    let repaired = 0;
    for (const p of lost) {
      const shard = rebuild(shards, d.k, d.n, p.index);
      if (sha256(shard) !== d.pieces[p.index]!.sha256) throw new Error('rebuilt piece does not match its hash');
      const candidates = this.candidates(offers, mint, unit, shard.length);
      let placed = false;
      while (!placed && candidates.length) placed = await this.place(p.index, shard, candidates.shift()!);
      if (placed) {
        repaired++;
        this.s.repairs++;
        this.log(`rebuilt piece ${p.index} from ${d.k} others and moved it to ${d.pieces[p.index]!.hosts[0]}`);
      } else this.log(`no new host available for piece ${p.index}`);
    }
    await this.save();
    if (repaired) await this.o.publish?.(d);
    return repaired;
  }
}
