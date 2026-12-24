# Live streaming

**Goal:** a creator streams live; viewers pay per segment key, as they do for videos, while the stream is being made.

**Owner's steer (2026-12-23):** "attempt to build it as a feature and see if we can get it working; if we need a looser set of rules for this mode to make it work, that would be fine."

**Rules that still hold:**
- Test mints only.
- No Tor.
- Fail-first tests for fixes.
- The repo stays private.

Live is an opt-in mode, and what it links is labelled. Where live needs a looser rule than videos, this plan and docs/LIVE.md say which rule, and why.

## What a video assumes that a stream cannot

| Video | Live |
|---|---|
| `contentId` hashes every segment (`manifest.ts:86`) | an ID fixed at the start (random) |
| one signed manifest lists every segment | a signed start record, then one signed entry per segment, then a signed end record |
| a VOD playlist with `#EXT-X-ENDLIST` | a playlist that grows, with no ENDLIST until the end record |
| the key server loads a video's keys once (`keyserver.ts:484`) | keys are read again when a newer segment is asked for |
| settle once every key is bought (round 2) | only after the end record, when every key is bought |
| reserve funds for the segments left (R9) | the segments left are unknown: the budget alone bounds it |

## Format

- **Start** (`LiveStart`, signed with the creator's manifest key):
  - stream ID, title, creator, key server, unit, mints;
  - segment length, price per segment, start time.

  It is uploaded to the creator's mirrors as a blob. The Nostr announcement pins it by hash, as a video's announcement pins its manifest.
- **Entry** (`LiveEntry`, signed with the same key): stream ID, index, duration, IV, cipher and plain hashes. The bytes are on the mirrors by hash before the entry is shown.
- **End** (`LiveEnd`, signed): stream ID, segment count, end time.
- **Window:** `GET <keyServer>/live/<streamId>?from=<index>` returns the start, up to 30 entries from `from` (the newest few without it), and the end once it exists. Viewers fetch it as they fetch keys (through OHTTP when on), so it tells the key server nothing that the key purchases do not. Every entry is checked on its own: the window itself need not be trusted.
- **Announcement:** NIP-53 live activity (kind 30311), with `status` live → ended, `t pay-per-key`, the `ppk-*` tags, and an imeta pinning the start record.

## Phases

### Phase 1: format, packager, key server ✅ COMPLETED (2026-12-23)
- `src/lib/live.ts`: types, signing and checking, the live playlist, a manifest view for KeySession.
- `src/lib/live-packager.ts`: ffmpeg reads in real time (`-re`) and writes HLS. Each finished segment is encrypted with a new key, the key is stored, the bytes are handed to an uploader, and the entry is signed and added to the window. On stop or end, the last segment, then the end record.
- `keyserver.ts`: live content (`start.json`), keys read again when a newer index is asked for, and the `/live/<id>` window route.
- Tests: entries signed by another key or altered are refused; a key made after the first sale is sold; the window pages from `from`.

### Phase 2: going live from the demo ✅ COMPLETED (2026-12-23)
- `src/tube/live.ts`: start record and segments to the mirrors, the NIP-53 announcement once the first segment exists (with a preview frame), `ended` at the end.
- `npm run tube:live -- --name … --title … [--seconds N | --input file]`.
- Site relays carry live announcements under the same rules as videos.

### Phase 3: watching ✅ COMPLETED (2026-12-23)
- The app lists live streams (LIVE first) and opens them.
- Polls the window, checks each entry, grows the session and the playlist.
- hls.js plays it as a live stream.
- Settles at the end, or when the viewer leaves in the app; a closed tab gives the rest away, as for videos.
- `scripts/live-smoke.ts`: a stream started mid-test is watched in the browser, keys bought while it runs, the end reached, and the channel settled with the change back.

### Phase 4: what it links, docs, review
- A live viewing in the linkability model.
- docs/LIVE.md; labels; an independent review.

### Later (not in this round)
- Quality levels for live.
- Replay as a video after the end, with the same keys.
- A signing key per stream, delegated by the creator, so the main key stays offline.
- The window from mirrors, cacheable, for large audiences.
- Seeders for live.
- Lower delay (shorter segments, LL-HLS parts).

## Progress

- 2026-12-23, Phase 1: `src/lib/live.ts`, `src/lib/live-packager.ts`, the key server's stream support and `/live/<id>`. `test/live.test.ts` has 7 tests, all passing. ffmpeg (`-re`) shows the first 1 s segment well before a 4 s stream ends.
- 2026-12-23, Phase 2:
  - `src/tube/live.ts` (goLive) and `npm run tube:live`.
  - The NIP-53 announcement (kind 30311) has no `streaming` tag, since a stock NIP-53 client could not play the stream without paying. It goes out once the first segment is on the mirrors, and is marked ended at the end.
  - Site relays judge streams as they judge videos; privacy-relay pins cover streams.
  - The test goes live on a real relay, mirror and key server.
- 2026-12-23, Phase 3:
  - The app lists streams under "Live now" and opens them at `#/live/<pk>/<id>`. The watch page is shared with videos: the start record stands for the manifest, the window is polled, and each entry is checked and added to the session (`KeySession.extend`). The playlist is written afresh on each reload by the paying loader. Settling at the last key waits for the end record; there is no sponsorship.
  - `test/live-session.test.ts` pays for a stream by channel through the real session.
  - `scripts/live-smoke.ts` passes 16 checks. Measured: the viewer plays 3 s after the announcement, joins mid-stream near the newest segment, buys keys while the stream is made, and gets the change back at the end; the player runs about 10 s behind the newest segment.
  - The video smokes still pass: tube 17 of 17, channel 27 of 27.
  - **Found:** a stream longer than 16 keys opens a channel per 16 keys, about 4 sat of fees each (2 channels for 18 keys in the smoke).
- 2026-12-23, Phase 4 (before review):
  - Two live viewings were added to the linkability model, on both mints: one watched to its end between two videos, one left mid-stream with its channel given away. Neither links anything more than online payment.
  - `docs/LIVE.md` covers the design, what live links party by party, the costs (a channel per 16 keys, the give-away at a closed tab), the measured numbers, and what is not done yet.
  - Labels: the viewer's watch page has a live note, and `tube:live` tells the creator what live keeps online.
  - **Fixed (found writing the docs):** opening a stream asked the relay for that creator's streams again, which would have told the relay which stream was opened. It now asks only when the stream is not already known from the listing, as for videos.
- 2026-12-23, review round 1 (docs/REVIEW-LIVE-2026-12-23.md):
  - An independent review found no regressions to the video path. In the new live feature it found M1–M4 (money), P1–P4 (privacy) and C1–C8 (correctness); all are fixed.
  - Tests that failed before: `test/review-live-locked`, `keys-race`, `upload`, `window-map` (run with `--expose-gc`) and `comments`. The budget test now checks the chosen design: stop at the budget, offer to keep watching.
  - A `kill -9` experiment: before the fix ffmpeg kept running; after it, ffmpeg is gone within 3 s.
  - The live smoke gained the budget stop, keeping on, and an ended stream refused by its link.
  - The two live linkability scenarios still pass on both mints.
  - A bug in the fix was caught by the budget test: the stop reason starts with "segment N:", so the page's check missed it.
- 2026-12-23, review round 2: six problems in the round-1 fixes, all fixed. The worst was a false stall stop: a viewer who pressed play late was stopped on a healthy stream. The others: Ctrl-C under npm and closed terminals; a hung mirror; a stale page's render; locked mode now goes to per segment, not channel; the window cache bounded by size. The round-2 tests failed before and pass now; see docs/REVIEW-LIVE-2026-12-23.md.
- 2026-12-23, review round 3: no money or privacy regression. Two low findings are fixed: Ctrl-C followed by a hangup, and the stall rule with hung requests or failed checks in channel mode. One, the parse cost of evicted long windows, is listed as "windows in chunks".
- 2026-12-23, at the merge: the live smoke on a fresh demo found two gaps, both fixed.
  - A viewing stopped by its budget left its channel open until the page changed: a stopped stream viewing now settles at once.
  - "Keep watching" rejoined two segments behind and paid for one segment again: the next viewing now keeps the keys already bought.
  - The smoke now keeps watching after every budget stop until the end, and checks that no segment is paid for twice: 20 of 20 pass. The other 9 smokes pass too.
