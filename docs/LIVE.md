# Live streams

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


A creator streams live, and viewers pay per segment key while the stream is being made, as they do for videos. Plan and progress: [plans/LIVE_PLAN.md](plans/LIVE_PLAN.md).

```
npm run tube:demo                                   # the network
npm run tube:live -- --name "Ada Lattice" --title "On air" --generate 120 --segment 2
                                                     # or --input file.mp4; --generate 0 runs until Ctrl-C
```

The stream appears under **Live now** on the home page of each site that carries the creator, and ends when the input does or on Ctrl-C. With `--chat yes` it has a chat beside it, with paid tiers: [CHAT.md](CHAT.md).

## How it works

A video's manifest lists every segment and is signed once, and its ID hashes the segments. A stream has no segment list yet, so the creator signs three kinds of record instead (`src/lib/live.ts`):

| Record | Signed | What it holds | Where viewers get it |
|---|---|---|---|
| Start | once | the stream ID (random), title, key server, mints, unit, segment length, price | the mirrors, by hash; the NIP-53 announcement pins the hash, as a video's announcement pins its manifest |
| Entry | per segment | index, duration, IV, cipher hash, plain hash, when it was made | the key server's window, `GET /live/<id>[?from=n]` |
| End | once | how many segments | the same window |

- Each record's body names its type, so a signature over one kind of record can't pass for another kind, or for a video's manifest.
- Each entry is checked on its own: whoever serves the window need not be trusted. An entry that fails its check stops the viewing, and nothing more is bought.

**The packager** (`src/lib/live-packager.ts`) runs ffmpeg in real time (`-re` for files and generated video; a camera, `--input /dev/video0`, runs at its own pace). For each finished segment, in this order:
1. a new key and IV, and the key stored, so the key server can sell it;
2. the encrypted bytes uploaded to the creator's mirrors, each upload with a time limit. The segment goes on as soon as one mirror has it; the others finish meanwhile. A mirror that fails or times out is left out for 30 s, so a hung mirror does not hold the stream. If no mirror takes it, it is retried, and later segments wait;
3. the signed entry added to the window.

A viewer learns of a segment only in step 3, by which time its key and its bytes on a mirror exist. ffmpeg stops when the packager does, however that happens (a crash or `kill -9` included): a shell watches the packager's end of a pipe. Ctrl-C (one press, also under `npm run`, which delivers it twice), SIGTERM, and a closed terminal (SIGHUP) end the stream properly, with the end record and the announcement marked ended. A second Ctrl-C a second or more after the first quits at once; a hangup or SIGTERM after the first signal is ignored, so Ctrl-C and then closing the window still ends the stream properly. The start record and the preview frame go on 2 s after the first mirror takes them, so a hung mirror does not hold going live.

**The key server** reads a stream's keys again when a key it doesn't have yet is asked for, if keys.json has changed. There is one read at a time, shared by every request waiting for it, and a second read if the one in flight began before the request. It serves the window from the packager's file, parsed again only when the file changes, and keeps at most 1,000 windows, or 64 MB of them, of streams that exist. Every key has the price in the start record.

**The announcement** is a NIP-53 live activity (kind 30311), `status` live, then ended. It carries no `streaming` tag: a stock NIP-53 client would try to play the stream, and it can only be played by paying for its keys. It goes out once the first segment can be watched.

While live, it carries a NIP-40 `expiration` 15 minutes ahead and is refreshed every 5 minutes. A stream that dies without saying so drops off Live now within 15 minutes. An announcement with no expiration counts as ended an hour after its last update, as NIP-53 suggests. Site relays judge streams by the same rules as videos.

**The viewer** uses the same watch page as for videos (`src/web/tube/app.ts`):
- The start record stands where a video's manifest would.
- **Joining:** the viewer joins at the newest few entries. It does not join a stream that has ended, or whose newest segment is older than 6 segments (at least 20 s) by the key server's clock: what it would sell is its last few segments, old.
- **Polling:** it polls the window every quarter segment (at least 500 ms), from the first play and not while paused. Each entry is checked, then added to the session (`KeySession.extend`). An entry out of order stops the viewing, as a failed check does.
- **A stalled stream:** if a request for new segments brings none, and none has come for that long, the stream has stopped without saying so (a crash, or a key server withholding the end record). Nothing more is bought, and the viewing settles. This is judged only after asking, never before: a page played late, or a tab whose timers were held back while hidden or asleep, asks first. A request unanswered for half that span is given up, as a failed one. A window that fails its check stops the viewing and settles it, as a stall does.
- **The playlist** is written afresh from the checked entries each time hls.js reloads it (`payingLoader`'s `playlists`). It has no `#EXT-X-ENDLIST` until the end record says every entry is in.
- **Paying:** keys are bought per segment (the default) or by channel signature (opt-in), as for a video. They are not bought by prepaid batch: a batch covers the rest of what is watched, a stream has no rest to bound it, and its unused keys, locked to the creator, could not come back. With "Prepaid batch" chosen, a stream is paid per segment, and the page says so. It is not moved to a channel, which stays the viewer's own choice.
- **A minimum to start** (`--min-buy`, none by default): such a stream is sold by payment channel only, since keys that do not exist yet cannot be sold in a bundle. The first payment on a channel covers it, rounded up to whole keys, and does not come back; the keys that follow are taken from it. A viewer who pays per segment is never moved to a channel silently: the page says what a channel links and asks, for that stream alone. A long viewing uses several channels and each begins with the minimum again, so the last one may be partly unused.
- **The budget:** it covers one viewing. At the budget, buying stops, the viewing settles at once (its channel's change back, nothing left to a closed tab), and the page offers "Keep watching: another N sat". That is a new viewing from the newest segments. It keeps the keys already bought, so a segment is never paid for twice where it rejoins a little behind.
- **Settling:** settling at the last key waits for the end record. If the last key was bought before the end record came, it settles when the record comes.
- **No sponsorship or release agents:** sites don't sponsor streams (a site's sponsorship is per video). The page does not ask for seeder offers or release agents for a stream: asking would name the stream to the relay. It asks for the creator's retained seeders, for all of its videos at once.
- **Navigation:** a stream page left while it loads starts nothing: no session, no polling.

## What it links

Live links what a video of the same length links. Party by party:

| Party | Sees for a live viewing | Compared with a video |
|---|---|---|
| Key server | key purchases (per segment by default; in channel mode, opt-in, the channel); when the viewer joined and left; window polls while it plays, carrying `from` = the next entry the viewer lacks (the live edge for everyone watching live) | The same, plus the polls. They show how long the stream played, not paused, which its key sales already show. Through OHTTP (the default), the polls carry no IP. Where a viewing stops at its budget, it shows the budget, a lasting setting, when it is not the default (as on a video longer than the budget, but here on almost every long viewing). |
| Mint | channel funding and closing swaps, through OHTTP | The same, but more often: a channel holds 16 keys, so a long stream opens one per 16 segments (32 s at 2-s segments, about a minute at 4 s). |
| Mirrors | segment fetches by hash, with the viewer's IP | The same as a video's segments. |
| Relays | the list of live streams (all of them); then the stream's comments (by its address); through OHTTP since 2026-12-23, so without the viewer's IP | The same as a video, minus two queries a video page makes and a stream page does not (seeder offers and release agents, both by the video's ID). The watch page doesn't ask the relay for a stream it already knows from the listing: an early version did. |

The watch page says this to the viewer: "The key server sees when you joined and left, as it does for a video."

The linkability model checks this (`test/linkability.test.ts`, on the plain and rerandomizing mints):
- **A stream watched to its end** between two videos: no observer links anything more than for online payment, and nothing is sent for the stream once the next viewing has begun. (The model drives its own loop; in the app, the same holds because a page left while it loads starts nothing.)
- **A stream left mid-stream:** the tab is closed, and the channel is given away at pagehide. It links nothing more.

## What it costs, and the trade-offs

- **Leaving:**
  - **Per segment (the default):** each key is paid on its own, so leaving, however it happens, costs nothing more.
  - **Channel mode, leaving in the app** (another page of the site): the channel settles, and the unused part comes back.
  - **Channel mode, closing the tab:** gives what is left in the open channel to the creator, up to 16 keys' worth, as for a video left part-way: taking it back later would link the return to the viewing. For live, almost every viewer leaves mid-stream, so this happens far more often than for videos. On average about half a channel is given away: 8 keys, 16 s of a 2-s-segment stream, 32 s of a 4-s one.
  - A viewer who minds can turn on "Check later" (CHANNELS.md), which links that check instead.
- **Mint fees:** per segment, a payment's fee per key (1–2 sat per key on the test mints, measured in `test/review-live-locked.test.ts`). In channel mode, about 4 sat per channel (open, close and sweeps), so about 4 sat per 16 segments watched.
- **Delay:** about 5 s from the camera to the viewer's screen with 2-s segments (measured below). Paying adds almost nothing: a key costs about 5 ms by channel, and pressing play to the first picture took 0.2–0.3 s. Where the delay comes from:
  - **The segment itself:** a frame waits for its segment to be cut, up to one segment length.
  - **Learning of it:** new entries are polled every quarter segment, and hls.js reloads the playlist once per segment.
  - **Where the player sits:** two segments behind the newest. hls.js's default is three target durations, 9 s here, which gave 10 s in all.
  - **Shorter is worse:** one segment plus 1 s gave 3.9 s, but with 4 stalls in 40 s.
  - **After a stall:** the player catches up by playing up to 10% faster, never by jumping ahead, which would skip segments whose keys are already bought.

## Measured (scripts/live-smoke.ts, 2-s segments, 1 sat per segment)

| | |
|---|---|
| Announcement to playing | 3.0 s |
| Camera to screen (webcam, 640×480; a headless viewer for 40 s, same demo) | before the fix, 10.2 s (10.0–10.4); after, 4.9–5.2 s (4.7–5.7), no stalls after the start |
| Joined at | segment 2, with 6 segments out (the newest few) |
| Keys bought before the stream ended | yes, every segment as it appeared |
| 18 keys | 25 sat: 18 for keys, 7 in fees for 2 channels |
| After the end | the channels are closed and forgotten, the change is back, and the stream is no longer under Live now |

## Review, 2026-12-23

An independent review found 4 money issues, 4 privacy issues and 8 correctness issues in the first version. None were regressions to the video path. All are fixed, each with a test that failed before (`test/review-live-*.test.ts`) or a check in the live smoke. See [REVIEW-LIVE-2026-12-23.md](REVIEW-LIVE-2026-12-23.md).

## Not done yet

- **Quality levels.** One rendition only.
- **Replay as a video** after the end, with the same keys.
- **A signing key per stream**, delegated by the creator: the creator's manifest key signs every entry, so it is online for the whole stream.
- **The window from mirrors**, cacheable, for large audiences. Every viewer now polls the creator's key server through OHTTP every quarter segment (at least 500 ms) while playing: 8,000 viewers at 2-s segments is 16,000 requests a second.
- **Windows in chunks.** The window is one file, rewritten whole at each segment and parsed whole by the key server. Once a creator has more than about 30 long ended streams (over the key server's 64 MB window cache), asking for them in turn costs a full parse each time: about 7 ms of CPU for a 2-hour stream, so about 140 requests a second keep a core busy (review round 3). Fixed-size chunk files would bound both the packager's writes and the key server's parses.
- **Seeders viewers pay themselves.** Seeders a creator pays ahead do serve streams ([RETAINERS.md](RETAINERS.md)); their OHTTP keys come with the creator's list.
- **Lower delay** (shorter segments, LL-HLS parts).
- **Channel size for live.** A larger channel would mean fewer mint swaps but a larger give-away at a closed tab. It stays at 16 keys, as for videos.
