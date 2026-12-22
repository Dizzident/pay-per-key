NIP-XX
======

Paid Encrypted Media
--------------------

`draft` `optional` `local draft: not submitted anywhere`

`depends on: NIP-71, NIP-92, Blossom BUD-01 and BUD-03, the NUT-24 profile in nut-24-segment-keys.md`

This NIP describes video (or audio) that anyone may host and anyone may announce, but that plays only with keys bought one segment at a time. The media is ordinary HLS with AES-128 encryption (RFC 8216 §4.3.2.4). A signed **manifest** pins every encrypted segment by hash and names the **key server** that sells the keys over HTTP 402 with Cashu ecash. The announcement is an ordinary NIP-71 video event.

Labels used below:

- **[standard]**: the existing spec, used as written.
- **[new]**: defined by this draft.
- **[extension]**: optional; specific to the reference implementation (pay-per-key). An independent client can ignore it.

## 1. Encryption [standard: HLS AES-128]

- The media is cut into MPEG-TS segments, numbered `0 … n−1`.
- Each segment gets a random 16-byte key and a random 16-byte IV, and is encrypted with AES-128-CBC with PKCS#7 padding. That is HLS `METHOD=AES-128` with an explicit IV.
- **Every segment has its own key.** Keys MUST NOT be reused across segments or across videos.
- Lower-quality renditions, if any, are cut at the same boundaries. Segment `i` of every rendition is encrypted with the same key as main segment `i`, under its own IV. A viewer therefore buys one key per stretch of time, whatever the quality.

## 2. The manifest [new]

### 2.1 Fields

The manifest is a JSON object with these fields:

| Field | Type | Meaning |
|---|---|---|
| `version` | `1` | Format version. |
| `contentId` | string | 32 lowercase hex characters: see §2.3. |
| `title` | string | |
| `creator` | string | The creator's Ed25519 public key: the 32 raw bytes in base64url without padding. |
| `keyServer` | string | The key server's base URL, without a trailing slash (`http` or `https`). |
| `unit` | string | The Cashu unit prices are in, e.g. `sat`. |
| `mints` | string[] | The mints whose ecash the key server accepts. The first is the preferred one. |
| `createdAt` | string | An ISO-8601 time. |
| `segments` | object[] | The main rendition, in order. See below. |
| `video` | object, optional | `{ width, height, bandwidth }` of the main rendition. Present when `renditions` is. |
| `renditions` | object[], optional | Lower renditions, best first: `{ width, height, bandwidth, segments: [{ uri, iv, cipherSha256, plainSha256 }] }`. There is one entry per main segment, with the same index. |

Each entry in `segments`:

| Field | Type | Meaning |
|---|---|---|
| `index` | integer | Equal to its position in the array. |
| `uri` | string | The path the packager wrote. It is informational: clients fetch by `cipherSha256` (§3). |
| `duration` | number | Seconds. |
| `iv` | string | 32 lowercase hex characters. |
| `cipherSha256` | string | sha256 of the encrypted bytes, lowercase hex. |
| `plainSha256` | string | sha256 of the decrypted bytes, lowercase hex. |
| `price` | integer ≥ 0 | The price of this segment's key, in `unit`. |

Unknown fields MUST be kept when verifying, since the signature covers them. They MAY be ignored otherwise.

### 2.2 Signature

- The manifest is published as a JSON file: `{ "manifest": <manifest>, "signature": <sig> }`.
- `sig` is the Ed25519 signature (RFC 8032), in base64url without padding.
- The signed message is the UTF-8 bytes of the manifest's canonical form, per **RFC 8785 (JCS)**:
  - object keys sorted by UTF-16 code units;
  - no whitespace;
  - ECMAScript number and string serialization.
- A manifest MUST NOT contain non-finite numbers.

Implementers in languages other than JavaScript should note that durations such as `4.004` must serialize exactly as ECMAScript's `Number.prototype.toString` writes them, which JCS requires.

### 2.3 contentId

The contentId is the first 32 hex characters of:

```
sha256( JCS({ "creator": creator, "title": title, "createdAt": createdAt,
              "segments": [ segments[0].cipherSha256, …, segments[n−1].cipherSha256 ] }) )
```

### 2.4 Verifying a manifest

A client MUST check, before paying for anything, that:

1. the file's sha256 equals the `x` of the announcing event's manifest `imeta` (§4);
2. `version` is 1;
3. the signature verifies under `creator`;
4. `contentId` is as computed in §2.3, and equals the event's `d` tag;
5. every segment has `index` equal to its position, an integer `price` ≥ 0, a 32-hex `iv` and 64-hex hashes;
6. every rendition has as many segments as the main rendition.

**What binds the manifest to the author.** The event pins the manifest's hash (check 1), and the event is signed by the author's Nostr key. The manifest's own Ed25519 signature makes the file verifiable on its own, e.g. when it is passed around outside Nostr. Nothing here requires `creator` to be derived from the Nostr key.

## 3. Storage [standard: Blossom BUD-01, BUD-02, BUD-03]

Every public piece is a Blossom blob, addressed by its sha256:

| Blob | Type stored | Extension in URLs |
|---|---|---|
| manifest file | `application/json` | `.json` |
| encrypted segments | `video/mp2t` | `.ts` |
| HLS playlists (§5) | `application/x-mpegurl` | `.m3u8` |
| preview image (unencrypted) | `image/jpeg` | `.jpg` |

- A client fetches segment `i` as `GET <server>/<cipherSha256>` (any extension).
- It MUST check the sha256 of what it receives, and on a mismatch try another server.
- The servers to try are, in order:
  1. the origins of the event's `url` and `fallback` values;
  2. then the author's kind 10063 server list (BUD-03).
- Uploads are ordinary BUD-02 uploads. Mirrors need no knowledge of this NIP.

## 4. The announcement [standard: NIP-71, with one new `m` value]

A NIP-71 video event, normally addressable (kind `34235`, or `34236` for shorts), with:

- `d`: the `contentId`.
- `title`, and optionally `published_at`, `alt`, `t`, as NIP-71 defines them.
- **The manifest imeta (required) [new `m` value]:**
  ```
  ["imeta", "url <server>/<sha>.json", "x <sha>", "m application/vnd.pay-per-key.manifest+json",
            "dim WxH", "duration <seconds>", "image <url>", "fallback <server2>/<sha>.json", …]
  ```
  `x` is the sha256 of the manifest file.
- **The HLS imeta (recommended) [standard fields]:** see §5. It SHOULD come before the manifest imeta, so that clients picking the first playable variant pick it.
- `t pay-per-key` (recommended) lets clients find such events.

Clients MUST take the key server, prices, unit and mints from the verified manifest, never from the event.

**[extension]** The reference implementation also adds these hint tags. A client MAY show them in listings. If it uses one, it MUST refuse to play when the manifest disagrees (e.g. a manifest price above `ppk-price`).

- `["ppk-price", amount, unit, secondsPerSegment]`
- `["ppk-keyserver", url]`
- `["ppk-mint", url]`
- `["ppk-commission", maxPercent, sitePubkey…]`

## 5. The HLS form [standard: HLS, NIP-71 imeta]

### 5.1 Playlists

The publisher also stores plain HLS playlists as blobs.

**Media playlist, one per rendition:**

```
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:<ceil(max duration)>
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-KEY:METHOD=AES-128,URI="<keyServer>/content/<contentId>/key/0",IV=0x<iv of segment 0>
#EXTINF:<duration, 6 decimals>,
<cipherSha256 of segment 0>.ts
…
#EXT-X-ENDLIST
```

- Segment URIs are **relative**: `<cipherSha256>.ts`. Resolved against the playlist's own URL, they land on the same Blossom server. The playlist therefore has the same bytes (and the same hash) on every server, and names no host but the key server.
- Key URIs are the key URLs of §6. Rendition playlists use the same key URIs, with their own IVs.

**Master playlist, only when there are renditions:** one `#EXT-X-STREAM-INF:BANDWIDTH=<bandwidth>,RESOLUTION=<w>x<h>` line per level, main first, each followed by `<sha256 of that media playlist>.m3u8`.

### 5.2 The imeta

```
["imeta", "url <server>/<sha>.m3u8", "x <sha>", "m application/x-mpegURL",
          "dim WxH", "duration <seconds>", "image <url>", "fallback <server2>/<sha>.m3u8", …]
```

Here `x` is the sha256 of the master playlist, or of the only media playlist.

### 5.3 Checking a playlist

A client that has verified the manifest SHOULD check that the playlist agrees with it before paying:

- the same number of segments;
- each key URI equal to the §6 key URL;
- each IV equal to the manifest's;
- each segment URI naming the manifest's `cipherSha256`.

A stock player that only reads the HLS imeta gets none of the manifest's guarantees except the hashes in the segment names (BUD-03: clients take the last 64-hex string in a URL as the blob's hash).

## 6. Keys [new; payment per the NUT-24 profile]

- The key for segment `i` is at `GET <keyServer>/content/<contentId>/key/<i>`.
- It is sold as described in `nut-24-segment-keys.md`. The answer is the raw 16 key bytes.

A client:

1. fetches and verifies the ciphertext first (§3), so it never pays for a segment no server will give it;
2. buys the key, refusing a request whose amount is above the segment's `price` in the manifest, whose unit differs, or whose mints exclude all of the manifest's;
3. decrypts with the key and the IV for the rendition it fetched;
4. checks the plaintext's sha256 against `plainSha256`. **On a mismatch it MUST stop buying keys from that key server for that content.** A cheating key server gains at most one segment's price.

Keys MAY be cached for the client's own use. They are the same for every buyer, so a client SHOULD NOT share them.

**[extension]** These alternative ways to get keys are not needed by a minimal client:

- key-release agents that hold threshold shares of the keys and sell them while the creator's key server is down (reference: `docs/KEY_RELEASE.md`, kind 30067);
- payment channels (see the NUT-24 profile).

## 7. Where this does not fit NIP-71 as written

1. **No NIP-71 field says "encrypted" or "paid".**
   - The HLS imeta looks like any other HLS variant.
   - A NIP-71 client without NUT-24 shows the video and fails at the first key, with HTTP 402.
   - The only signals are the manifest imeta on the same event, the `t pay-per-key` tag and `alt` text.
   - A future revision could add an imeta field, e.g. `encryption hls-aes128` or `payment nut24`. This draft does not, to stay within NIP-71's field list.
2. **The manifest imeta's `url` is not playable media.**
   - NIP-71 treats each imeta as a variant of the video.
   - Clients that do not know `application/vnd.pay-per-key.manifest+json` must skip it: NIP-71 implies this but does not say it.
3. **`x` covers only the playlist or manifest file, not the segments.** Segment integrity comes from the manifest (or from the hash names in the playlist), which NIP-71 has no notion of.
4. **There are no price fields.** The price lives in the signed manifest, and optionally in extension tags.
5. **`size` and `bitrate` do not describe the media** when `url` is a playlist or a manifest, so they are left out. `dim` and `duration` are kept.
6. **`service`**: NIP-71 names only `nip96` for hash lookup. Blossom lookup by hash works from any URL ending in the hash (BUD-03), so no `service` value is needed. The reference implementation writes `service blossom` on the manifest imeta only.

## 8. Privacy considerations

What is public, as with any NIP-71 video:

- the event (title, summary, tags, duration, dimensions, preview image, author, time);
- every blob's hash;
- the manifest (segment count and durations, prices, key server URL, accepted mints, creator key).

The HLS form publishes nothing the manifest does not already publish.

Who learns what:

- **A Blossom server** sees the IP address of everyone who fetches a blob from it. If it sees segments fetched, it learns that someone is watching that video (by hash), but not who paid.
- **The key server** sees the IP address, the segment index and the time of each key request.
  - The ecash itself is unlinkable to its withdrawal (blind signatures).
  - Clients SHOULD NOT send identifying headers or cookies.
- **Generic-player prefetch.** A generic HLS player that starts loading when the video is merely shown (e.g. hls.js with its default `autoStartLoad`) requests the first key, and gets a 402, before the viewer presses play. That tells the key server, and anyone watching the network, that this address displayed the video.
  - Clients SHOULD NOT load HLS variants of paid media until the viewer asks to play.
  - Publishers who do not want this exposure can omit the HLS imeta: the manifest form alone is never fetched by clients that do not understand it.
- **BUD-03 fallback** asks relays for the author's server list, which tells a relay which author the client is interested in, as profile lookups already do.

## 9. Security considerations

- Mirrors cannot alter bytes undetected: every blob is checked against a hash the author signed, directly or through the manifest.
- A key server can sell a wrong key. Checking `plainSha256` limits the loss to one segment (§6).
- The key server can refuse service. That is the creator's own risk: see the [extension] release agents.
- Anyone who bought a key can republish it. Per-segment keys limit what one leak gives away. This scheme does not prevent copying by paying viewers.
