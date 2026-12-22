/**
 * A small catalogue of real, signed NIP-71 video events from a few creators,
 * for the distributed-search tests (test/dsearch*.test.ts).
 */
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../../src/lib/iso.ts';
import { parseVideo, pubkeyOf, sign, videoEvent, type VideoInfo } from '../../src/tube/nostr.ts';

const WORDS = [
  'fractal', 'sierpinski', 'triangle', 'drifting', 'across', 'retro', 'palettes', 'colour', 'speedrun', 'dungeon', 'procedural', 'game', 'characters', 'vote',
  'calm', 'river', 'forest', 'night', 'city', 'lights', 'piano', 'lesson', 'cooking', 'bread', 'sourdough', 'garden', 'tomatoes', 'mountain', 'bike', 'repair',
  'chess', 'opening', 'endgame', 'physics', 'quantum', 'orbit', 'planets', 'jazz', 'guitar', 'chords', 'pixel', 'art', 'tutorial', 'live', 'concert', 'café',
  'Zürich', 'naïve', 'élan', 'fra', 'fr', 'f', 'x',
];
const TAGS = ['math', 'gaming', 'speedrun', 'retro', 'procgen', 'calm', 'music', 'food', 'science', 'diy', 'art', 'politics'];
const NAMES = ['Ada Lattice', 'Pete Pixel', 'Rosa Quill', 'Kit Fox'];

/** A seeded random generator, so the catalogue is the same on every run. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

export interface Catalogue {
  videos: VideoInfo[];
  names: Map<string, string>;
  creators: { sk: string; pubkey: string; name: string }[];
}

export function catalogue(n = 60, seed = 7): Catalogue {
  const r = rng(seed);
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const words = (k: number) => Array.from({ length: k }, () => pick(WORDS)).join(' ');
  const creators = NAMES.map((name) => {
    const sk = bytesToHex(generateSecretKey());
    return { sk, pubkey: pubkeyOf(sk), name };
  });
  const base = 1_760_000_000;
  const videos: VideoInfo[] = [];
  for (let i = 0; i < n; i++) {
    const c = creators[i % creators.length]!;
    const ev = sign(
      videoEvent({
        contentId: `video-${i}`,
        title: i === 0 ? 'Drifting across a Sierpiński fractal' : words(3 + Math.floor(r() * 4)),
        summary: words(6 + Math.floor(r() * 10)),
        hashtags: [...new Set([pick(TAGS), pick(TAGS)])],
        duration: 20,
        manifestSha256: bytesToHex(new Uint8Array(32).map(() => Math.floor(r() * 256))),
        manifestUrls: [`http://127.0.0.1:7999/${i}`],
        thumbnailUrls: [],
        dim: '640x360',
        price: { amount: 1, unit: 'sat', perSeconds: 4 },
        keyServer: 'http://127.0.0.1:7998',
        mint: 'http://127.0.0.1:3338',
        publishedAt: base + i * 60, // distinct, so "newest first" is a total order
      }),
      c.sk,
    );
    videos.push(parseVideo(ev)!);
  }
  return { videos, names: new Map(creators.map((c) => [c.pubkey, c.name])), creators };
}

/** Queries covering whole words, prefixes, several words, a phrase, tags only, accents, misses and one-letter words. */
export const QUERIES = [
  'fractal', 'fra', 'fr', 'f', 'x', 'sierpinski fractal', 'drifting across', '#math', '#mat', '#retro speedrun', 'zurich', 'naive elan', 'cafe',
  'ada', 'pete pixel', 'rosa', 'nothinglikethis', 'piano lesson', 'quantum orbit planets', 'game #gaming', 'tom', 'pixel art tutorial',
];
