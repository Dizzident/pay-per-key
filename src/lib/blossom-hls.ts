/**
 * The NIP-71 / Blossom form of a pay-per-key video (docs/spec/drafts): plain
 * HLS playlists stored as Blossom blobs, so a stock HLS player pointed at
 * `https://<any blossom server>/<sha256>.m3u8` finds everything else.
 *
 * - Segment URIs are RELATIVE (`<cipherSha256>.ts`): resolved against the
 *   playlist's own URL they land on the same Blossom server, so any server
 *   holding the blobs serves the whole video and the playlist never names a
 *   host. The playlist bytes (and so its hash) are the same everywhere.
 * - Key URIs are the creator's key server, as in the signed manifest. A
 *   player that cannot pay gets HTTP 402 there (NUT-24); one that can pays
 *   per key. Nothing in a playlist is specific to a viewer.
 * - With renditions, a master playlist lists one media playlist per level,
 *   also by relative hash.
 *
 * Everything here is derived from the signed manifest, which stays the
 * authority (plaintext hashes, prices, mints): a playlist adds no metadata
 * the manifest does not already publish.
 */
import { hlsMaster, hlsPlaylist, levelCount, type Manifest } from './manifest.ts';
import { sha256Hex } from './iso.ts';

/** The type a Blossom server stores the playlists under (lowercase, per NIP-94). */
export const HLS_BLOB_TYPE = 'application/x-mpegurl';
/** The `m` of the HLS imeta, written as NIP-71's own example writes it (clients should compare case-insensitively). */
export const HLS_IMETA_MIME = 'application/x-mpegURL';

export interface PlaylistBlob {
  text: string;
  bytes: Uint8Array;
  sha256: string;
}

/** Media playlist for one level, segments addressed by relative hash. */
export const blossomMediaPlaylist = (m: Manifest, level = 0) => hlsPlaylist(m, (s) => `${s.cipherSha256}.ts`, level);

const blob = (text: string): PlaylistBlob => {
  const bytes = new TextEncoder().encode(text);
  return { text, bytes, sha256: sha256Hex(bytes) };
};

/**
 * Every playlist blob for a manifest, and the one to announce (`entry`): the
 * master playlist if there are renditions, else the single media playlist.
 */
export function blossomPlaylists(m: Manifest): { entry: PlaylistBlob; blobs: PlaylistBlob[] } {
  const media = Array.from({ length: levelCount(m) }, (_, level) => blob(blossomMediaPlaylist(m, level)));
  if (media.length === 1) return { entry: media[0]!, blobs: media };
  const master = blob(hlsMaster(m, (level) => `${media[level]!.sha256}.m3u8`));
  return { entry: master, blobs: [...media, master] };
}
