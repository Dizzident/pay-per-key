/**
 * A synthetic catalogue of signed NIP-71 video events at any size, for
 * measuring distributed search (scripts/bench-dsearch.ts,
 * docs/DISTRIBUTED_SEARCH.md).
 *
 * Words follow Zipf's law over a vocabulary of made-up words (syllables), so
 * the number of distinct words grows with the catalogue the way a real one's
 * does (Heaps' law), and a few words ("the", "and") are in nearly every
 * description, as in real text: those make the largest index entries.
 * Titles 3–9 words, descriptions 8–60, 1–4 tags from 4,000, creators about
 * one per 20 videos (some far more prolific), each with a two-word name.
 *
 * Events are really signed (libsecp256k1 via tiny-secp256k1, about 20× faster
 * than the pure-JS signer), so a client checking them works as in the app.
 * Deterministic for a seed (but for the signatures' random nonces).
 */
import * as ecc from 'tiny-secp256k1';
import { getEventHash } from 'nostr-tools/pure';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { parseVideo, videoEvent, type NostrEvent, type VideoInfo } from '../../src/tube/nostr.ts';

/** A seeded generator (xorshift-multiply): the same catalogue on every run. */
export function rng(seed: number) {
  let s = BigInt(seed) | 1n;
  return () => {
    s ^= s << 13n;
    s &= 0xffffffffffffffffn;
    s ^= s >> 7n;
    s ^= s << 17n;
    s &= 0xffffffffffffffffn;
    return Number(s >> 11n) / 2 ** 53;
  };
}

const ONSETS = ['', 'b', 'c', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'm', 'n', 'p', 'r', 's', 't', 'v', 'w', 'z', 'br', 'ch', 'cl', 'cr', 'dr', 'fl', 'gr', 'pl', 'pr', 'sh', 'sl', 'sp', 'st', 'th', 'tr'];
const VOWELS = ['a', 'e', 'i', 'o', 'u', 'ai', 'ea', 'ee', 'io', 'ou', 'oo', 'y'];
const CODAS = ['', '', '', 'n', 'r', 's', 't', 'l', 'm', 'nd', 'ng', 'st', 'ck', 'rt'];

/** A vocabulary of `n` distinct made-up words, the commonest the shortest (as in real languages). */
export function vocabulary(n: number, seed = 1): string[] {
  const r = rng(seed);
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const out: string[] = [];
  const seen = new Set<string>();
  while (out.length < n) {
    const rank = out.length;
    const syll = rank < 200 ? 1 + Math.floor(r() * 2) : rank < 5000 ? 1 + Math.floor(r() * 3) : 2 + Math.floor(r() * 3);
    let w = '';
    for (let k = 0; k < syll; k++) w += pick(ONSETS) + pick(VOWELS) + (k === syll - 1 || r() < 0.3 ? pick(CODAS) : '');
    if (w.length < 2 || seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  return out;
}

/** Zipf sampler over ranks 0..n-1 with exponent s: rank k with probability ∝ 1/(k+1)^s. */
export function zipf(n: number, s: number, r: () => number) {
  const cdf = new Float64Array(n);
  let t = 0;
  for (let k = 0; k < n; k++) cdf[k] = t += 1 / (k + 1) ** s;
  return () => {
    const x = r() * t;
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid]! < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
}

export interface SynthOptions {
  seed?: number;
  /** Distinct words that can occur (default 400,000). */
  vocab?: number;
}

export interface Synth {
  /** Video number i (0 = newest), signed. */
  video(i: number): VideoInfo;
  names: Map<string, string>;
  words: string[];
  /** A word's rank sampler (the same distribution as the text), for queries. */
  sampleWord: () => string;
}

/**
 * A catalogue of `n` videos, made one at a time (newest first) so a million
 * need not be held at once: `video(i)` must be called with i = 0, 1, 2, … .
 */
export function synthCatalogue(n: number, o: SynthOptions = {}): Synth {
  const seed = o.seed ?? 7;
  const r = rng(seed);
  const words = vocabulary(o.vocab ?? 400_000, seed);
  const word = zipf(words.length, 1.05, r);
  const tagWords = vocabulary(4_000, seed + 1).map((w, i) => (i % 3 === 0 ? `${w}${vocabularyTail(i)}` : w));
  const tag = zipf(tagWords.length, 1.0, r);
  const nameWords = vocabulary(3_000, seed + 2).map((w) => w[0]!.toUpperCase() + w.slice(1));
  const creators = Math.max(4, Math.round(n / 20));
  const creator = zipf(creators, 0.8, r);
  const keys: { sk: Uint8Array; pubkey: string; name: string }[] = [];
  const names = new Map<string, string>();
  const keyOf = (c: number) => {
    while (keys.length <= c) {
      const sk = sha256(utf8ToBytes(`ppk-synth-${seed}-${keys.length}`));
      const pubkey = bytesToHex(ecc.xOnlyPointFromScalar(sk));
      const name = `${nameWords[Math.floor(r() * nameWords.length)]} ${nameWords[Math.floor(r() * nameWords.length)]}`;
      keys.push({ sk, pubkey, name });
      names.set(pubkey, name);
    }
    return keys[c]!;
  };
  // Every creator exists from the start (so `names` is complete before the index is built).
  for (let c = 0; c < creators; c++) keyOf(c);
  const text = (k: number) => Array.from({ length: k }, () => words[word()]!).join(' ');
  const base = 1_790_000_000;
  let next = 0;
  return {
    names,
    words,
    sampleWord: () => words[word()]!,
    video(i: number) {
      if (i !== next++) throw new Error('synthCatalogue: videos must be made in order');
      const c = keyOf(creator());
      const tmpl = videoEvent({
        contentId: `synth-${i}`,
        title: text(3 + Math.floor(r() * 7)),
        summary: text(8 + Math.floor(r() ** 2 * 52)),
        hashtags: [...new Set(Array.from({ length: 1 + Math.floor(r() * 4) }, () => tagWords[tag()]!))],
        duration: 60 + Math.floor(r() * 1200),
        manifestSha256: bytesToHex(sha256(utf8ToBytes(`m${seed}-${i}`))),
        manifestUrls: [`https://blossom.example/${bytesToHex(sha256(utf8ToBytes(`b${i}`)))}`],
        thumbnailUrls: [],
        dim: '1920x1080',
        price: { amount: 1, unit: 'sat', perSeconds: 4 },
        keyServer: `https://ks.example/${c.pubkey.slice(0, 16)}`,
        mint: 'https://mint.example',
        publishedAt: base - i * 30,
      });
      const ev = { ...tmpl, created_at: base - i * 30, pubkey: c.pubkey } as Omit<NostrEvent, 'id' | 'sig'>;
      const id = getEventHash(ev);
      const sig = bytesToHex(ecc.signSchnorr(Uint8Array.from(Buffer.from(id, 'hex')), c.sk));
      return parseVideo({ ...ev, id, sig } as NostrEvent)!;
    },
  };
}

function vocabularyTail(i: number) {
  return ['tv', 'hq', 'live', '101', 'diy'][i % 5];
}
