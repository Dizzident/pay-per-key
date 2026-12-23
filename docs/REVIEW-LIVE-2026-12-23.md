# Review of live streams, 2026-12-23

An independent adversarial review of the `live` branch (Phases 1–4 and the delay fix) looked for money and privacy problems, then correctness. It found **no regressions to the video path**. The shared changes are KeySession's `live` option, the paying loader's `playlists` callback and the key server's `load()`; each behaves as before for videos.

Everything below is about the new live feature. Every item is fixed. Tests marked "failed before" were run against the code before the fix and failed.

## Money

| | Finding | Fix | Shown by |
|---|---|---|---|
| M1 | Prepaid-batch mode prepaid the whole budget for a stream (`left()` is unbounded), and the unused locked proofs could never come back. 3 keys cost 41 sat. | No prepaid batch for a stream: the session pays each key on its own, and the app pays a stream by channel. The page says so. | `test/review-live-locked.test.ts`, failed before |
| M2 | A stream that died without its end record (a crash, `kill -9`, SIGTERM, an error in the packager, or a key server withholding the end) stayed "Live now" forever. Viewers paid for stale segments, never settled, and ffmpeg ran on as an orphan. | Each entry carries a signed time. The viewer does not join a stream whose newest segment is old (by the key server's clock), and stops and settles a viewing that gets no new segment. The announcement expires unless refreshed (NIP-40). ffmpeg dies with the packager, through a shell watching a pipe. SIGTERM and SIGHUP end the stream properly, and an error in the packager ends it at the entries shown. | `kill -9` experiment, before and after; live smoke ("opened by its link once ended: nothing is bought") |
| M3 | Several viewers asking for a just-made key: the 100 ms re-read timer answered 404 to all but the first, and a 404 stops a viewing. 3 of 12 viewers were stopped. | The re-read is shared by every waiting request and done only when keys.json changed; a second read covers one that began before the request. | `test/review-live-keys-race.test.ts`, failed before |
| M4 | A segment whose upload failed was shown anyway, and every viewer stopped there. An upload had no time limit. | The entry is signed only once a mirror holds the bytes. Failures are retried (later segments wait), and uploads have a time limit. | `test/review-live-upload.test.ts`, failed before |

## Privacy

| | Finding | Fix |
|---|---|---|
| P1 | A stream page left while it loaded carried on. It polled the key server after the viewer had gone, and could overwrite the next page's cleanup, leaving that page's channel unsettled. | A navigation counter: a watch page whose navigation is over starts nothing (no session, no polling, no cleanup). |
| P2 | Where a viewing stops at its budget shows the budget, a lasting setting, when it is not the default. | Documented in LIVE.md ("What it links"). The same holds for a video longer than the budget. |
| P3 | LIVE.md said relays learn nothing per stream. In fact the page asked for seeder offers and release agents by the stream's ID, and for its comments. | Seeder offers and release agents are not asked for a stream (it has neither). The comments query stays, as for videos; the doc now says so. |
| P4 | The window was polled from page open, before play and while paused. | Polling starts at the first play and pauses with the player. |

## Correctness

| | Finding | Fix |
|---|---|---|
| C1 | The default budget (40 sat) ended every live viewing after 80 s, and said nothing about it. | The page says how long the budget lasts. At the budget it offers "Keep watching: another N sat", a new viewing from the newest segment. Shown in the live smoke. |
| C2 | The key server kept a window cache entry for every stream ID ever asked for, real or made up: 12 MB per 60,000. | Only streams that exist are kept, at most 1,000 of them. Each window is parsed again only when its file changes. `test/review-live-window-map.test.ts` failed before (run with `--expose-gc`). |
| C3 | Comments on streams were posted under the stream's address but looked for under a video's. | The page and the comment's root kind use the stream's kind. `test/review-live-comments.test.ts` failed before. |
| C4 | If the last key was bought before the end record came, the viewing settled only at the player's end. | It settles when the end record comes. |
| C5 | A window with entries out of order was retried forever. | It fails the stream's check: the viewing stops. |
| C6 | The mint choice took the highest price over a sparse array and got NaN for streams. | Holes are skipped. |
| C7 | The label read "about 0 min" for short segments, and described a channel give-away in every payment mode. | Spans are given in seconds or minutes. The label is per mode and says what the budget covers. |
| C8 | The start record was not checked against the announcement's `d`. | It must be the stream ID. (Like a video's manifest, it is not bound to the announcing key: money still goes only to the key server it names.) |

## The doc's claims

The review checked the claims in LIVE.md.

**True:**
- record types can't pass for one another, or for a video's manifest;
- entries are checked one by one and can't be replayed across streams;
- the packager's order;
- prices come from the start record;
- there's no `streaming` tag;
- the viewer joins at the newest entries;
- there's no ENDLIST before the end record;
- there's one channel per 16 keys;
- polls go through OHTTP;
- the linkability scenarios pass.

**False, now corrected:**
- "by which time its bytes and key exist" (M4);
- relays learn nothing per stream (P3);
- "keys are bought exactly as for a video" (M1);
- the polls tell the key server the viewer's position: they carry the live edge;
- the poll interval.
