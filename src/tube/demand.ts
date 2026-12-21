/**
 * How a seeder weighs "wanted" notes (GAPS D8).
 *
 * A wanted note is anonymous, signed by a throwaway key, so counting notes or
 * keys counts nothing an attacker cannot make for free. Two things make the
 * count mean something:
 *
 *  - Work: a note counts only with at least `minPow` bits of committed NIP-13
 *    proof of work, and weighs 1 at that level, twice as much per extra bit,
 *    up to `maxWeight`. A flood of notes without work weighs nothing.
 *  - The seeder's own evidence: notes can bring a copy, but only sales keep
 *    it. A copy made on notes that then sells nothing is a strike against that
 *    video: its threshold is multiplied by `strikeFactor` per strike, for
 *    `strikeMs`. So faked demand costs the seeder at most one copy per video
 *    per strike period, and each repeat needs `strikeFactor` times the work.
 *    (The seeder also limits how many unproven copies it holds at once; see
 *    seeder.ts.)
 *
 * Proof of work prices notes in CPU time; it does not prove a person is
 * watching. A determined attacker with fast hardware can still pay for the
 * threshold; the sales check is what bounds the damage.
 */
import { creditedPow } from '../lib/pow.ts';
import type { NostrEvent } from './nostr.ts';

export interface DemandOptions {
  /** Weight of notes within the window needed to start a copy (one note at `minPow` weighs 1). */
  threshold: number;
  windowMs: number;
  /** Least committed NIP-13 work, in bits, for a note to count at all. */
  minPow: number;
  /** Most one note can weigh. Default 4. */
  maxWeight?: number;
  /** Each unsold copy multiplies this video's threshold by this. Default 4. */
  strikeFactor?: number;
  /** Strikes are forgotten after this long. Default an hour. */
  strikeMs?: number;
}

export class DemandBook {
  /** manifest sha -> wanter pubkey -> its heaviest recent note. */
  private notes = new Map<string, Map<string, { weight: number; at: number }>>();
  private strikes = new Map<string, { n: number; at: number }>();
  constructor(readonly o: DemandOptions) {}

  /** What one note weighs: 0 without enough work. */
  weigh(ev: NostrEvent): number {
    const bits = creditedPow(ev);
    if (bits < this.o.minPow) return 0;
    return Math.min(this.o.maxWeight ?? 4, 2 ** (bits - this.o.minPow));
  }

  /** Weight a video needs now (the threshold, raised by its strikes). */
  needed(sha: string, at = Date.now()): number {
    const s = this.strikes.get(sha);
    const n = s && at - s.at < (this.o.strikeMs ?? 3_600_000) ? s.n : 0;
    return this.o.threshold * (this.o.strikeFactor ?? 4) ** n;
  }

  /** Recent weight of notes for a video. */
  total(sha: string, at = Date.now()): number {
    let t = 0;
    for (const x of this.notes.get(sha)?.values() ?? []) if (at - x.at < this.o.windowMs) t += x.weight;
    return t;
  }

  /** Record a note (already weighed > 0). Returns the video's recent total and what it needs. */
  add(sha: string, ev: NostrEvent, weight: number, at = Date.now()): { total: number; needed: number } {
    const byKey = this.notes.get(sha) ?? new Map<string, { weight: number; at: number }>();
    const old = byKey.get(ev.pubkey);
    if (!old || at - old.at >= this.o.windowMs || old.weight < weight) byKey.set(ev.pubkey, { weight, at });
    this.notes.set(sha, byKey);
    return { total: this.total(sha, at), needed: this.needed(sha, at) };
  }

  /** A copy made on notes sold nothing: strike the video. */
  unsold(sha: string, at = Date.now()) {
    const s = this.strikes.get(sha);
    const n = s && at - s.at < (this.o.strikeMs ?? 3_600_000) ? s.n : 0;
    this.strikes.set(sha, { n: n + 1, at });
    this.notes.delete(sha); // the notes that brought it are spent
  }

  strikesOf(sha: string, at = Date.now()): number {
    const s = this.strikes.get(sha);
    return s && at - s.at < (this.o.strikeMs ?? 3_600_000) ? s.n : 0;
  }

  /** Forget expired notes and strikes. */
  prune(at = Date.now()) {
    for (const [sha, byKey] of this.notes) {
      for (const [k, x] of byKey) if (at - x.at >= this.o.windowMs) byKey.delete(k);
      if (!byKey.size) this.notes.delete(sha);
    }
    for (const [sha, s] of this.strikes) if (at - s.at >= (this.o.strikeMs ?? 3_600_000)) this.strikes.delete(sha);
  }
}
