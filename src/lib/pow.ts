/**
 * NIP-13 proof of work: checking it (relays, seeders, the app) and mining it
 * (the app, the publisher, tests).
 *
 * The format and the check are the standard ones: the event id must start
 * with `difficulty` zero bits (counted by nostr-tools' `getPow`), and a
 * `["nonce", <n>, <target>]` tag commits to the target the author aimed at, so
 * an event mined for a low target that got lucky does not count as more work.
 *
 * Mining is the same loop as nostr-tools' `minePow`, with two changes that
 * matter in a browser: the SHA-256 state of the serialized event up to the
 * nonce is computed once and cloned per try (so a try hashes the nonce and
 * what follows it, not the whole event), and it runs in slices that can yield,
 * report progress, be cancelled, and be split across workers by nonce
 * (worker k of n tries k, k + n, k + 2n, …). Its output is an ordinary NIP-13
 * event: the tests check it with nostr-tools' `getPow` and `verifyEvent`.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { getPow } from 'nostr-tools/nip13';

export { getPow };

/** What a NIP-13 check needs of an event. */
export interface PowEvent {
  id: string;
  kind: number;
  tags: string[][];
}

/** The target an event commits to in its nonce tag, or undefined if none. */
export function committedTarget(ev: { tags: string[][] }): number | undefined {
  const tag = ev.tags.find((t) => t[0] === 'nonce');
  if (!tag || tag[2] === undefined || !/^\d{1,3}$/.test(tag[2])) return undefined;
  return Number(tag[2]);
}

/**
 * The work an event can be credited with: its leading zero bits, but no more
 * than the target it committed to (NIP-13), and 0 without a commitment. The id
 * must already have been checked against the event (verifyEvent).
 */
export function creditedPow(ev: PowEvent): number {
  const target = committedTarget(ev);
  if (target === undefined) return 0;
  return getPow(ev.id) >= target ? target : 0;
}

/**
 * Does this event carry at least `min` bits of committed work? Returns a
 * refusal in NIP-01's `pow:` form, or undefined. The id must already have
 * been checked against the event (verifyEvent).
 */
export function checkPow(ev: PowEvent, min: number): string | undefined {
  if (!(min > 0)) return undefined;
  const target = committedTarget(ev);
  if (target === undefined) return `pow: kind ${ev.kind} needs ${min} bits of proof of work (NIP-13) with a committed target; this event has none`;
  if (target < min) return `pow: committed target ${target} is less than ${min}`;
  const got = getPow(ev.id);
  if (got < target) return `pow: difficulty ${got} is less than its committed target ${target}`;
  return undefined;
}

/** An event before signing, as nostr-tools' `minePow` takes it. */
export interface UnsignedEvent {
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
}

export interface Mined extends UnsignedEvent {
  id: string;
  /** Hashes tried to find it (by this miner; with several workers, by this one). */
  tries: number;
}

const enc = new TextEncoder();

/**
 * A resumable miner for one event and one difficulty. `run(n)` tries up to n
 * nonces and returns the mined event or undefined. Any existing nonce tag is
 * replaced.
 */
export class Miner {
  readonly difficulty: number;
  tries = 0;
  private nonce: number;
  private readonly stride: number;
  private readonly base: UnsignedEvent;
  private readonly prefix: ReturnType<typeof sha256.create>;
  private readonly suffix: Uint8Array;
  private readonly digits = new Uint8Array(20);

  constructor(ev: UnsignedEvent, difficulty: number, opts: { start?: number; stride?: number } = {}) {
    if (!(difficulty >= 0 && difficulty <= 256)) throw new Error(`bad difficulty ${difficulty}`);
    this.difficulty = difficulty;
    this.nonce = opts.start ?? 0;
    this.stride = opts.stride ?? 1;
    const tags = ev.tags.filter((t) => t[0] !== 'nonce');
    this.base = { pubkey: ev.pubkey, created_at: ev.created_at, kind: ev.kind, tags, content: ev.content };
    // NIP-01 serialization, split around the nonce (the nonce tag goes last):
    // [0,"<pubkey>",<created_at>,<kind>,[...tags,["nonce","<n>","<target>"]],"<content>"]
    const pre = `[0,${JSON.stringify(ev.pubkey)},${ev.created_at},${ev.kind},[${tags.map((t) => JSON.stringify(t) + ',').join('')}["nonce","`;
    const post = `",${JSON.stringify(String(difficulty))}]],${JSON.stringify(ev.content)}]`;
    this.prefix = sha256.create().update(enc.encode(pre));
    this.suffix = enc.encode(post);
  }

  run(n: number): Mined | undefined {
    const d = this.difficulty;
    const full = d >> 3;
    const mask = (0xff00 >> (d & 7)) & 0xff; // the top (d % 8) bits of the next byte
    for (let i = 0; i < n; i++) {
      const nonce = this.nonce;
      this.nonce += this.stride;
      this.tries++;
      // The nonce as ASCII digits, without allocating a string.
      let len = 0;
      let x = nonce;
      do {
        this.digits[19 - len++] = 48 + (x % 10);
        x = Math.floor(x / 10);
      } while (x > 0);
      const h = this.prefix.clone();
      h.update(this.digits.subarray(20 - len));
      h.update(this.suffix);
      const hash = h.digest();
      let ok = true;
      for (let b = 0; b < full; b++)
        if (hash[b] !== 0) {
          ok = false;
          break;
        }
      if (ok && (mask === 0 || (hash[full]! & mask) === 0)) {
        return { ...this.base, tags: [...this.base.tags, ['nonce', String(nonce), String(d)]], id: bytesToHex(hash), tries: this.tries };
      }
    }
    return undefined;
  }
}

/** Mine synchronously (Node, tests, the publisher). Blocks until done. */
export function mineSync(ev: UnsignedEvent, difficulty: number): Mined {
  const m = new Miner(ev, difficulty);
  for (;;) {
    const r = m.run(1 << 16);
    if (r) return r;
  }
}

/** Expected hashes to reach `difficulty` bits. */
export const expectedTries = (difficulty: number) => 2 ** difficulty;

export interface MineOptions {
  /** Called now and then with the hashes tried so far and the expected total. */
  onProgress?: (tried: number, expected: number) => void;
  signal?: AbortSignal;
  /** Milliseconds of work per slice before yielding to the event loop. */
  sliceMs?: number;
}

/**
 * Mine without blocking: slices of about `sliceMs` with a yield between them.
 * Used on the browser's main thread when workers are unavailable, and inside
 * each worker (so it can report progress and be stopped).
 */
export async function mineSliced(ev: UnsignedEvent, difficulty: number, o: MineOptions & { start?: number; stride?: number } = {}): Promise<Mined> {
  const m = new Miner(ev, difficulty, { start: o.start, stride: o.stride });
  const sliceMs = o.sliceMs ?? 12;
  let batch = 256;
  for (;;) {
    if (o.signal?.aborted) throw new Error('mining cancelled');
    const t = performance.now();
    const r = m.run(batch);
    if (r) return r;
    const took = performance.now() - t;
    // Aim each slice at sliceMs, whatever the device's speed.
    batch = Math.max(64, Math.min(1 << 20, Math.round(batch * (took > 0 ? Math.min(4, sliceMs / took) : 4))));
    o.onProgress?.(m.tries, expectedTries(difficulty));
    await new Promise((r) => setTimeout(r, 0));
  }
}
