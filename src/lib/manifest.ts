import { canonicalJson } from './canonical.ts';
import { sha256Hex, verifyEd25519 } from './iso.ts';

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
  segments: SegmentEntry[];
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
  return { ok: true, manifest: m };
}

/**
 * Standard HLS playlist; each segment's key URI points at the (402-paywalled)
 * key server. `segmentUri` lets a client point segments somewhere other than
 * the relative paths in the manifest (e.g. hash-addressed mirrors).
 */
export function hlsPlaylist(m: Manifest, segmentUri: (s: SegmentEntry) => string = (s) => s.uri): string {
  const target = Math.ceil(Math.max(...m.segments.map((s) => s.duration)));
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
  for (const s of m.segments) {
    lines.push(`#EXT-X-KEY:METHOD=AES-128,URI="${m.keyServer}/content/${m.contentId}/key/${s.index}",IV=0x${s.iv}`);
    lines.push(`#EXTINF:${s.duration.toFixed(6)},`, segmentUri(s));
  }
  lines.push('#EXT-X-ENDLIST', '');
  return lines.join('\n');
}
