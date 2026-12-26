/**
 * The market for storage and bandwidth: how sellers set prices, and how
 * buyers compare offers from sellers they may never have used.
 *
 * Sellers price by a supply curve, not by hand: a storage host's price rises
 * with how full it is, from its floor (what the space costs it) to its
 * ceiling; a seeder's rises with how many buyers it is turning away. Buyers
 * get a falling price as hosts join and a rising one as space runs out,
 * with no auctioneer. A static curve (rather than a controller that reacts to
 * its own last move) cannot oscillate.
 *
 * Buyers compare by expected cost, not list price: a host that may lose its
 * piece costs a repair. The chance of that is estimated from the buyer's own
 * checks of the host (every check is a proof that passed or failed), plus
 * what attesters the buyer trusts have published, starting from a cautious
 * prior for hosts nobody has seen. A sybil can publish praise for its own
 * hosts, so strangers' attestations count for nothing unless trusted.
 */

export interface SupplyCurve {
  /** Price when empty: the seller's cost. */
  floor: number;
  /** Price when full. */
  ceiling: number;
  /** Shape: 1 rises evenly, 2 stays near the floor longer, then climbs. */
  exponent?: number;
}

/** Price at a utilisation between 0 (idle) and 1 (full). */
export function curvePrice(c: SupplyCurve, utilisation: number): number {
  const u = Math.min(1, Math.max(0, utilisation));
  return c.floor + (c.ceiling - c.floor) * u ** (c.exponent ?? 2);
}

/**
 * A seeder's price per segment, in whole units: the floor while it can serve
 * everyone, then in proportion to demand over capacity. `load` is requests
 * (served plus turned away) per second over capacity per second, over a
 * recent window.
 */
export function loadPrice(floor: number, ceiling: number, load: number): number {
  return Math.min(ceiling, Math.max(floor, Math.round(floor * Math.max(1, load))));
}

/** What a buyer knows about a host: proofs checked, and how many failed. */
export interface HostRecord {
  checks: number;
  failures: number;
  /** Unix seconds. */
  firstSeen: number;
  lastSeen: number;
}

export interface ReliabilityPrior {
  /**
   * Failure chance per check assumed for a host with no history. Default:
   * the buyer's own failure rate across every host it has checked (once it
   * has 100 checks), else 1 in 100.
   */
  failure?: number;
  /** How many checks that prior is worth. Default 20. */
  weight?: number;
}

/** Estimated chance a host fails its next check (a Beta posterior mean). */
export function failureChance(records: HostRecord[], prior: ReliabilityPrior = {}): number {
  const p = prior.failure ?? 0.01;
  const w = prior.weight ?? 20;
  const checks = records.reduce((t, r) => t + r.checks, 0);
  const failures = records.reduce((t, r) => t + r.failures, 0);
  return (failures + p * w) / (checks + w);
}

/**
 * Expected cost per period of a host at `price`: the price, plus the chance
 * of losing the piece times what replacing it costs (fetching k pieces,
 * rebuilding, a new contract), expressed in periods of this piece's price.
 */
export function effectivePrice(price: number, failure: number, repairCostPeriods = 10): number {
  return price * (1 + failure * repairCostPeriods);
}

/** A buyer's ledger of hosts it has checked, shared across all its backups. */
export class HostLedger {
  private constructor(private records: Record<string, HostRecord>) {}
  /** What was seen since the last `saveTo`. */
  private news: [host: string, passed: boolean, now: number][] = [];

  static from(json?: string | null): HostLedger {
    return new HostLedger(json ? (JSON.parse(json) as Record<string, HostRecord>) : {});
  }
  toJSON() {
    return this.records;
  }
  get(host: string): HostRecord | undefined {
    return this.records[host];
  }
  entries(): [string, HostRecord][] {
    return Object.entries(this.records);
  }
  /** Failure rate across every host checked: what a typical host does (undefined below `min` checks). */
  pooled(min = 100): number | undefined {
    let checks = 0;
    let failures = 0;
    for (const r of Object.values(this.records)) {
      checks += r.checks;
      failures += r.failures;
    }
    return checks >= min ? failures / checks : undefined;
  }
  record(host: string, passed: boolean, now = Math.floor(Date.now() / 1000)) {
    this.news.push([host, passed, now]);
    this.note(host, passed, now);
  }
  private note(host: string, passed: boolean, now: number) {
    const r = (this.records[host] ??= { checks: 0, failures: 0, firstSeen: now, lastSeen: now });
    r.checks++;
    if (!passed) r.failures++;
    r.lastSeen = Math.max(r.lastSeen, now);
  }
  /**
   * Into a file that other programs keep too (a run for each video): what was
   * seen since the last time is added to what the file has now. If it cannot
   * be written, that is added the next time.
   */
  async saveTo(file: { load: () => Promise<string | null | undefined>; save: (json: string) => Promise<unknown> }) {
    const there = await file.load();
    const n = this.news.length;
    if (there) this.records = JSON.parse(there) as Record<string, HostRecord>;
    if (there) for (const x of this.news) this.note(...x);
    await file.save(JSON.stringify(this.records));
    this.news.splice(0, n);
  }
}

/**
 * Score a host for a buyer: own experience, plus attestations from trusted
 * attesters (others' records of the same host), against the prior.
 */
export function hostFailure(host: string, own: HostLedger, attested: Map<string, HostRecord[]>, prior: ReliabilityPrior = {}): number {
  const mine = own.get(host);
  // A stranger is assumed typical of the hosts this buyer has seen (empirical Bayes).
  const p = { ...prior, failure: prior.failure ?? own.pooled() };
  return failureChance([...(mine ? [mine] : []), ...(attested.get(host) ?? [])], p);
}
