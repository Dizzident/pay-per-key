# Live streams

A creator streams live, and viewers pay per segment key while the stream is being made, as they do for videos. Plan and progress: [plans/LIVE_PLAN.md](plans/LIVE_PLAN.md).

```
npm run tube:demo                                   # the network
npm run tube:live -- --name "Ada Lattice" --title "On air" --generate 120 --segment 2
                                                     # or --input file.mp4; --generate 0 runs until Ctrl-C
```

The stream appears under **Live now** on the home page of each site that carries the creator, and ends when the input does or on Ctrl-C.

## How it works

A video's manifest lists every segment and is signed once, and its ID hashes the segments. A stream has no segment list yet, so the creator signs three kinds of record instead (`src/lib/live.ts`):

| Record | Signed | What it holds | Where viewers get it |
|---|---|---|---|
| Start | once | the stream ID (random), title, key server, mints, unit, segment length, price | the mirrors, by hash; the NIP-53 announcement pins the hash, as a video's announcement pins its manifest |
| Entry | per segment | index, duration, IV, cipher hash, plain hash | the key server's window, `GET /live/<id>[?from=n]` |
| End | once | how many segments | the same window |

- Each record's body names its type, so a signature over one kind of record can't pass for another kind, or for a video's manifest.
- Each entry is checked on its own: whoever serves the window need not be trusted. An entry that fails its check stops the viewing, and nothing more is bought.

**The packager** (`src/lib/live-packager.ts`) runs ffmpeg in real time (`-re`). For each finished segment, in this order:
1. a new key and IV, and the key stored, so the key server can sell it;
2. the encrypted bytes uploaded to the creator's mirrors;
3. the signed entry added to the window.

A viewer learns of a segment only in step 3, by which time its bytes and key exist.

**The key server** reads a stream's keys again when a key it doesn't have yet is asked for (at most every 100 ms), and serves the window from the packager's file. Every key has the price in the start record.

**The announcement** is a NIP-53 live activity (kind 30311), `status` live, then ended. It carries no `streaming` tag: a stock NIP-53 client would try to play the stream, and it can only be played by paying for its keys. It goes out once the first segment can be watched. Site relays judge streams by the same rules as videos.

**The viewer** uses the same watch page as for videos (`src/web/tube/app.ts`):
- The start record stands where a video's manifest would.
- The viewer joins at the newest few entries, and polls the window every half segment.
- Each entry is checked, then added to the session (`KeySession.extend`).
- The playlist is written afresh from the checked entries each time hls.js reloads it (`payingLoader`'s `playlists`). It has no `#EXT-X-ENDLIST` until the end record says every entry is in.
- Keys are bought exactly as for a video: per segment, or by channel signature.
- Settling at the last key waits for the end record.
- Sites don't sponsor streams; a site's sponsorship is per video.

## What it links

Live links what a video of the same length links. Party by party:

| Party | Sees for a live viewing | Compared with a video |
|---|---|---|
| Key server | key purchases; the channel (by default, mode `channel`); when the viewer joined and left; window polls carrying `from` = the next index the viewer needs | The same. The polls tell it the viewer's position, which its key sales already tell it. Through OHTTP (the default), the polls carry no IP. |
| Mint | channel funding and closing swaps, through OHTTP | The same, but more often: a channel holds 16 keys, so a long stream opens one per 16 segments (32 s at 2-s segments, about a minute at 4 s). |
| Mirrors | segment fetches by hash, with the viewer's IP | The same as a video's segments. |
| Relays | the list of live streams (all of them, not per stream) | The same as the video list. The watch page doesn't ask the relay again when opened from the listing: an early version did, which would have told the relay which creator's stream was opened (found and fixed in Phase 4). |

The watch page says this to the viewer: "The key server sees when you joined and left, as it does for a video."

The linkability model checks this (`test/linkability.test.ts`, on the plain and rerandomizing mints):
- **A stream watched to its end** between two videos: no observer links anything more than for online payment, and nothing is sent for the stream once the next viewing has begun.
- **A stream left mid-stream:** the tab is closed, and the channel is given away at pagehide. It links nothing more.

## What it costs, and the trade-offs

- **Leaving:**
  - **Leaving in the app** (another page of the site) settles the channel, and the unused part comes back.
  - **Closing the tab** gives what is left in the open channel to the creator, up to 16 keys' worth, as for a video left part-way: taking it back later would link the return to the viewing. For live, almost every viewer leaves mid-stream, so this happens far more often than for videos. On average about half a channel is given away: 8 keys, 16 s of a 2-s-segment stream, 32 s of a 4-s one.
  - A viewer who minds can turn on "Check later" (CHANNELS.md), which links that check instead.
- **Mint fees:** about 4 sat per channel (open, close and sweeps on the test mints), so about 4 sat per 16 segments watched.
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

## Not done yet

- **Quality levels.** One rendition only.
- **Replay as a video** after the end, with the same keys.
- **A signing key per stream**, delegated by the creator: the creator's manifest key signs every entry, so it is online for the whole stream.
- **The window from mirrors**, cacheable, for large audiences. Every viewer now polls the creator's key server through OHTTP every half segment: 8,000 viewers at 2-s segments is 8,000 requests a second.
- **Seeders for live.**
- **Lower delay** (shorter segments, LL-HLS parts).
- **Channel size for live.** A larger channel would mean fewer mint swaps but a larger give-away at a closed tab. It stays at 16 keys, as for videos.
