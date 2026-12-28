import { canonicalJson } from './canonical.ts';
import { sha256Hex, verifyEd25519 } from './iso.ts';
import { validMinBuy } from './min-buy.ts';
import { chatProblem, type ChatTerms } from './tiers.ts';

/**
 * Public description of one piece of content. Anyone may host and mirror it
 * (together with the encrypted segments); only the creator can sign it.
 */
export interface SegmentEntry {
  index: number;
  /** Path of the encrypted segment, relative to the manifest. */
  uri: string;
  duration: number;
  /** Hex IV used for AES-128-CBC. */
  iv: string;
  /** sha256 of the encrypted bytes: lets the viewer reject a tampering mirror before paying. */
  cipherSha256: string;
  /** sha256 of the decrypted bytes: lets the viewer detect a wrong key and stop paying. */
  plainSha256: string;
  /** Price of this segment's key, in `unit`. */
  price: number;
}

/** One segment of a lower-quality rendition: same time span and same key as the main segment at its index, its own IV and hashes. */
export interface RenditionSegment {
  uri: string;
  iv: string;
  cipherSha256: string;
  plainSha256: string;
}

/** Picture size and average bitrate of a rendition (for the HLS master playlist). */
export interface VideoFormat {
  width: number;
  height: number;
  /** Average bits per second, audio included. */
  bandwidth: number;
}

/**
 * A lower-quality copy of the video, cut at the same keyframes as the main
 * segments. Its segments are encrypted with the SAME per-segment keys, so a
 * viewer pays per stretch of time watched, not per quality: switching quality
 * mid-video never buys a key twice.
 */
export interface Rendition extends VideoFormat {
  segments: RenditionSegment[];
}

export interface Manifest {
  version: 1;
  contentId: string;
  title: string;
  /** Ed25519 public key (base64url) of the creator. */
  creator: string;
  /** Base URL of the creator's key-release service. */
  keyServer: string;
  unit: string;
  /** Mints whose ecash the key server accepts. */
  mints: string[];
  createdAt: string;
  /** The least that starting it costs, in `unit` (lib/min-buy.ts). Absent or 0: no minimum. */
  minBuy?: number;
  /** The main (highest-quality) rendition. */
  segments: SegmentEntry[];
  /** Format of the main rendition (optional; present when there are `renditions`). */
  video?: VideoFormat;
  /** Lower-quality renditions for adaptive bitrate (optional), best first. */
  renditions?: Rendition[];
  /** Its chat, and the tiers that may take part (docs/CHAT.md). None: no chat. */
  chat?: ChatTerms;
}

/** Level 0 is the main rendition, level l ≥ 1 is `renditions[l − 1]`. */
export const levelCount = (m: Manifest) => 1 + (m.renditions?.length ?? 0);

/** Segment `index` at a quality level: the main entry with the rendition's uri, IV and hashes swapped in. */
export function segmentAt(m: Manifest, level: number, index: number): SegmentEntry | undefined {
  const main = m.segments[index];
  if (!main || level === 0) return main;
  const r = m.renditions?.[level - 1]?.segments[index];
  return r && { ...main, ...r };
}

export interface SignedManifest {
  manifest: Manifest;
  signature: string;
}

export function computeContentId(m: Omit<Manifest, 'contentId'>): string {
  return sha256Hex(canonicalJson({ creator: m.creator, title: m.title, createdAt: m.createdAt, segments: m.segments.map((s) => s.cipherSha256) })).slice(0, 32);
}

export type ManifestCheck = { ok: true; manifest: Manifest } | { ok: false; reason: string };

/**
 * Verify a manifest's signature and internal consistency.
 * Pass `expectedCreator` to pin the creator (e.g. from a follow list), otherwise
 * the manifest only proves it is self-consistent.
 */
export function verifyManifest(signed: SignedManifest, expectedCreator?: string): ManifestCheck {
  const m = signed?.manifest;
  if (!m || m.version !== 1) return { ok: false, reason: 'unsupported manifest version' };
  if (expectedCreator && m.creator !== expectedCreator) return { ok: false, reason: 'unexpected creator' };
  if (!verifyEd25519(canonicalJson(m), signed.signature, m.creator)) return { ok: false, reason: 'bad signature' };
  const { contentId, ...rest } = m;
  if (computeContentId(rest) !== contentId) return { ok: false, reason: 'contentId mismatch' };
  if (!m.segments.every((s, i) => s.index === i && s.price >= 0 && Number.isInteger(s.price)))
    return { ok: false, reason: 'malformed segments' };
  if (!validMinBuy(m.minBuy)) return { ok: false, reason: 'malformed minimum' };
  if (m.chat !== undefined && chatProblem(m.chat, true)) return { ok: false, reason: `malformed chat: ${chatProblem(m.chat, true)}` };
  if (m.renditions && !m.renditions.every((r) => r.segments.length === m.segments.length && r.segments.every((x) => /^[0-9a-f]{32}$/.test(x.iv) && /^[0-9a-f]{64}$/.test(x.cipherSha256))))
    return { ok: false, reason: 'malformed renditions' };
  return { ok: true, manifest: m };
}

/**
 * Standard HLS playlist; each segment's key URI points at the (402-paywalled)
 * key server. `segmentUri` lets a client point segments somewhere other than
 * the relative paths in the manifest (e.g. hash-addressed mirrors).
 */
export function hlsPlaylist(m: Manifest, segmentUri: (s: SegmentEntry) => string = (s) => s.uri, level = 0): string {
  const target = Math.ceil(Math.max(...m.segments.map((s) => s.duration)));
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
  for (const s of m.segments.map((_, i) => segmentAt(m, level, i)!)) {
    lines.push(`#EXT-X-KEY:METHOD=AES-128,URI="${m.keyServer}/content/${m.contentId}/key/${s.index}",IV=0x${s.iv}`);
    lines.push(`#EXTINF:${s.duration.toFixed(6)},`, segmentUri(s));
  }
  lines.push('#EXT-X-ENDLIST', '');
  return lines.join('\n');
}

/** HLS master playlist over every quality level; `variantUri(level)` is where that level's playlist (hlsPlaylist(m, …, level)) is. */
export function hlsMaster(m: Manifest, variantUri: (level: number) => string): string {
  const formats = [m.video, ...(m.renditions ?? [])];
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
  formats.forEach((f, level) => {
    lines.push(f ? `#EXT-X-STREAM-INF:BANDWIDTH=${f.bandwidth},RESOLUTION=${f.width}x${f.height}` : '#EXT-X-STREAM-INF:BANDWIDTH=1000000', variantUri(level));
  });
  return lines.join('\n') + '\n';
}
