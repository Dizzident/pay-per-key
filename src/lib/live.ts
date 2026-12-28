/**
 * Live streams (docs/LIVE.md). A video's manifest lists every segment and is
 * signed once; a stream has no final list. Instead the creator signs:
 *
 *  - a start record (what the stream is, who sells its keys, at what price),
 *    pinned by hash in the stream's Nostr announcement;
 *  - one entry per segment as it is made (its hashes and IV);
 *  - an end record once it is over.
 *
 * Each is checked on its own, so whoever serves the window of recent entries
 * (lib/keyserver.ts, `/live/<id>`) need not be trusted. Every body carries its
 * `type`, so a signature over one kind of record cannot pass for another (nor
 * for a video's manifest, which has no `type`).
 *
 * Isomorphic: the player checks entries in the browser. Signing is in
 * lib/live-packager.ts (Node).
 */
import { chatProblem, type ChatTerms } from './tiers.ts';
import { canonicalJson } from './canonical.ts';
import { verifyEd25519 } from './iso.ts';
import type { Manifest, SegmentEntry } from './manifest.ts';
import { validMinBuy } from './min-buy.ts';

export interface LiveStart {
  version: 1;
  type: 'live-start';
  /** Fixed at the start (random): a video's contentId hashes its segments, which a stream does not have yet. */
  streamId: string;
  title: string;
  /** Ed25519 public key (base64url) that signs this record and every entry. */
  creator: string;
  keyServer: string;
  unit: string;
  mints: string[];
  startedAt: string;
  segmentSeconds: number;
  /** Price of every segment's key, in `unit`. */
  price: number;
  /** The least that starting to watch costs, in `unit` (lib/min-buy.ts): such a stream is sold by payment channel only. Absent or 0: no minimum. */
  minBuy?: number;
  /** Its chat (docs/CHAT.md). */
  chat?: ChatTerms;
}

export interface LiveEntry {
  type: 'live-entry';
  streamId: string;
  index: number;
  duration: number;
  /** Hex IV used for AES-128-CBC. */
  iv: string;
  cipherSha256: string;
  plainSha256: string;
  /**
   * When the segment was made (Unix seconds, the creator's clock). A viewer
   * joins only a stream whose newest entry is recent, so a stream that died
   * without its end record (a crash) is not sold as live (review M2).
   */
  madeAt: number;
}

export interface LiveEnd {
  type: 'live-end';
  streamId: string;
  /** How many segments the stream has: entries 0 … segments − 1. */
  segments: number;
  endedAt: string;
}

export interface Signed<T> {
  body: T;
  signature: string;
}

/** What `GET <keyServer>/live/<streamId>` returns. */
export interface LiveWindow {
  start: Signed<LiveStart>;
  entries: Signed<LiveEntry>[];
  end?: Signed<LiveEnd>;
}

/** The most entries one window answer holds (`?from=`). */
export const LIVE_WINDOW = 30;
/** Entries in an answer without `from`: where a viewer who just arrived starts (a few segments behind the newest). */
export const LIVE_TAIL = 4;

export const LIVE_START_MIME = 'application/vnd.pay-per-key.live+json';

const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export type Check<T> = { ok: true; value: T } | { ok: false; reason: string };

const signedBy = (s: Signed<unknown>, key: string) => typeof s?.signature === 'string' && verifyEd25519(canonicalJson(s.body), s.signature, key);

export function verifyLiveStart(s: Signed<LiveStart>, expectedCreator?: string): Check<LiveStart> {
  const b = s?.body;
  if (!b || b.version !== 1 || b.type !== 'live-start') return { ok: false, reason: 'not a live start record' };
  if (expectedCreator && b.creator !== expectedCreator) return { ok: false, reason: 'unexpected creator' };
  if (!HEX32.test(b.streamId)) return { ok: false, reason: 'malformed stream id' };
  if (!Number.isSafeInteger(b.price) || b.price < 0) return { ok: false, reason: 'malformed price' };
  if (!validMinBuy(b.minBuy)) return { ok: false, reason: 'malformed minimum' };
  if (b.chat !== undefined && chatProblem(b.chat, true)) return { ok: false, reason: `malformed chat: ${chatProblem(b.chat, true)}` };
  if (!(b.segmentSeconds > 0 && b.segmentSeconds <= 60)) return { ok: false, reason: 'malformed segment length' };
  if (typeof b.keyServer !== 'string' || !Array.isArray(b.mints)) return { ok: false, reason: 'malformed start record' };
  if (!signedBy(s, b.creator)) return { ok: false, reason: 'bad signature' };
  return { ok: true, value: b };
}

export function verifyLiveEntry(s: Signed<LiveEntry>, start: LiveStart): Check<LiveEntry> {
  const b = s?.body;
  if (!b || b.type !== 'live-entry') return { ok: false, reason: 'not a live entry' };
  if (b.streamId !== start.streamId) return { ok: false, reason: 'entry of another stream' };
  if (!Number.isSafeInteger(b.index) || b.index < 0) return { ok: false, reason: 'malformed index' };
  // ffmpeg cuts at forced keyframes: a segment is about its length, the last one shorter.
  if (!(b.duration > 0 && b.duration <= start.segmentSeconds * 2)) return { ok: false, reason: 'malformed duration' };
  if (!HEX32.test(b.iv) || !HEX64.test(b.cipherSha256) || !HEX64.test(b.plainSha256)) return { ok: false, reason: 'malformed entry' };
  if (!Number.isSafeInteger(b.madeAt) || b.madeAt <= 0) return { ok: false, reason: 'malformed time' };
  if (!signedBy(s, start.creator)) return { ok: false, reason: 'bad signature' };
  return { ok: true, value: b };
}

/**
 * How long a stream may go without a new segment before a viewer treats it as
 * stopped: it neither joins it nor buys more of it, and settles (review M2).
 * Generous to a creator's slow upload; short next to a viewer's patience.
 */
export const liveStaleSeconds = (start: LiveStart) => Math.max(20, start.segmentSeconds * 6);

export function verifyLiveEnd(s: Signed<LiveEnd>, start: LiveStart): Check<LiveEnd> {
  const b = s?.body;
  if (!b || b.type !== 'live-end') return { ok: false, reason: 'not a live end record' };
  if (b.streamId !== start.streamId) return { ok: false, reason: 'end of another stream' };
  if (!Number.isSafeInteger(b.segments) || b.segments < 0) return { ok: false, reason: 'malformed end record' };
  if (!signedBy(s, start.creator)) return { ok: false, reason: 'bad signature' };
  return { ok: true, value: b };
}

/** The nominal path of a live segment (fetched from mirrors by its hash; this only names it in the playlist). */
export const liveSegmentUri = (index: number) => `seg${String(index).padStart(5, '0')}.ts`;

/**
 * A stream as a Manifest, for KeySession: `contentId` is the stream ID, and
 * `segments` fills in as entries arrive (addLiveEntry). Indexes before the
 * viewer's first entry stay empty.
 */
export function liveManifest(start: LiveStart): Manifest {
  return {
    version: 1,
    contentId: start.streamId,
    title: start.title,
    creator: start.creator,
    keyServer: start.keyServer.replace(/\/$/, ''),
    unit: start.unit,
    mints: start.mints,
    createdAt: start.startedAt,
    ...(start.minBuy && { minBuy: start.minBuy }),
    segments: [],
    ...(start.chat && { chat: start.chat }),
  };
}

export function liveSegment(e: LiveEntry, start: LiveStart): SegmentEntry {
  return { index: e.index, uri: liveSegmentUri(e.index), duration: e.duration, iv: e.iv, cipherSha256: e.cipherSha256, plainSha256: e.plainSha256, price: start.price };
}

/**
 * The HLS playlist of a stream as far as the viewer knows it: from its first
 * entry to the newest one in a row, no ENDLIST until the end record says the
 * last entry is in. An EVENT playlist (it only grows), so hls.js reloads it
 * and plays near its end.
 */
export function livePlaylist(m: Manifest, start: LiveStart, first: number, ended: boolean, segmentUri: (s: SegmentEntry) => string = (s) => s.uri): string {
  // TARGETDURATION may not change between reloads: one more than the stream's segment length covers any cut.
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${Math.ceil(start.segmentSeconds) + 1}`, `#EXT-X-MEDIA-SEQUENCE:${first}`, '#EXT-X-PLAYLIST-TYPE:EVENT'];
  for (let i = first; m.segments[i]; i++) {
    const s = m.segments[i]!;
    lines.push(`#EXT-X-KEY:METHOD=AES-128,URI="${m.keyServer}/content/${m.contentId}/key/${s.index}",IV=0x${s.iv}`);
    lines.push(`#EXTINF:${s.duration.toFixed(6)},`, segmentUri(s));
  }
  if (ended) lines.push('#EXT-X-ENDLIST');
  lines.push('');
  return lines.join('\n');
}
