# Review of live streams, 2026-12-23

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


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

## Round 2: the fixes reviewed (17b5ac4)

The reviewer checked each fix and looked for problems the fixes introduced. All round-1 tests pass. There is no money or privacy regression for videos.

Sound as fixed:
- the key server's shared re-read: 80 keys renamed in back to back, 25 buyers each, under a flood of requests for unknown keys, never a 404 (`test/review-live2-keys.test.ts`);
- the window's version reuse;
- a refresh of the announcement never outliving 'ended' (each version's time is set before it is signed);
- the use of the key server's Date (it can do no more than the creator already can);
- the ffmpeg wrapper;
- video comments, which are unchanged (`test/review-live2-comments.test.ts`).

It found six problems in the fixes, all now fixed:

| | Finding | Fix | Shown by |
|---|---|---|---|
| 1 (high) | A viewer who pressed play more than 20 s after the page was ready was stopped at once on a healthy stream, and so was a tab whose timers had been held back. The stall clock started with the page, not with polling, and the stall was judged before asking. | The clock starts with polling. A stall is judged only after a request that brought nothing new. | `test/review-live2-stall.test.ts` (the page's own polling code, on a mocked clock), failed before |
| 2 | One Ctrl-C under `npm run` arrives twice, and the second took the "quit at once" path. A closed terminal made the handler's log fail (EIO) and the process die. In both cases there was no end record. | `endOnSignals` (src/tube/live.ts), used by the CLI: a second signal quits only a second or more after the first, and writes to a closed terminal are ignored. | `test/review-live2-signals.test.ts` (a real terminal, under `npm run`), failed before, and now runs the CLI's handler itself rather than a copy |
| 3 | One hung mirror held every segment for its upload timeout: 1 entry per 10 s for a 1-s-segment stream. | A segment goes on as soon as one mirror has it. A mirror that fails or times out is left out for 30 s. | `test/review-live2-mirrors.test.ts`, failed before |
| 4 (low) | A page left while it loaded could still draw over the next page. | The navigation check follows every wait before the page is drawn and before anything is bought. | reasoned |
| 5 (low, privacy) | Prepaid-batch mode was moved to a channel for streams, the mode held back as opt-in for privacy. | Moved to per segment, the default, instead. | — |
| 6 (low) | The window cache was bounded by count, not size (1,000 long streams, about 2 GB), and made-up IDs entered it before the check. | Made-up IDs never enter. 64 MB of windows at most, and one load at a time per stream. | `test/review-live-window-map.test.ts` |

## Round 3: the round-2 fixes reviewed (77c5e6f)

No money or privacy regression, for videos or live. All six round-2 findings are fixed. Three low findings:

| | Finding | Fix | Shown by |
|---|---|---|---|
| 1 | Ctrl-C and then closing the window a second later quit at once (any second signal did): the end record was written, but the 'ended' announcement never went out. | Only a repeated Ctrl-C quits at once; a hangup or SIGTERM after the first signal is ignored. | `test/review-live3-signals.test.ts` (a real terminal, under `npm run`), failed 3 of 3 before |
| 2 | Channel mode, opt-in (from round 1): a window request that never answered kept the stall rule from running, so the viewing never stopped or settled. A window that failed its check stopped the viewing without settling it, leaving its channel to a closed tab. | A request unanswered for half the stale span is given up (aborted, its answer ignored). A failed check settles, as a stall does. | `test/review-live3-stall.test.ts` (the page's own code, on a mocked clock), failed before |
| 3 | Once more long ended streams than fit in the 64 MB cache are asked for in turn, each request costs a full parse (7 ms for a 2-hour stream). | Not fixed: listed in LIVE.md, "Not done yet" (windows in chunks). Load only: no money or privacy at stake. | measured by the reviewer |

Also from round 3:
- The start record and the preview frame go on 2 s after the first mirror takes them. With a hung mirror, going live took 18.9 s.
- A mirror's 30-s rest is logged each time it begins.
- Checked: every entry shown was already on a mirror at that moment. Background uploads are bounded by the upload time limit.

## Round 4: the round-3 fixes reviewed (e839676)

No money or privacy regression.
- **Measured:** with a hung mirror, going live now takes 2.9 s instead of 18.9 s, and the hung mirror holds at most 12 uploads at once before resting.
- **One edge case, fixed:** a window request given up while its answer was being read or decrypted could still add entries, since the abort no longer reaches a body that has fully arrived. In the worst case, a late end record arriving while the video was paused, the viewing settled only at navigation. The fix: liveFetch checks the abort after reading, before anything it does synchronously.
- **Sound:** the request token, the settle on a failed check, the new upload promise, and the signal handling.
- **Flaky test:** `test/review-live3-signals.test.ts` failed once in 15 runs, which looks like a pseudo-terminal timing flake in the test harness.

## Round 5: the merge-time fixes reviewed (9df087a)

No money or privacy regression in the two fixes the live smoke led to (a stopped viewing settles at once; "Keep watching" keeps its keys).
- **Carried keys:** used only for the same stream's next viewing (its address, with the start record's id checked), kept in page memory only, cleared at the next watch. The key server sees no repeat purchase of the overlap, which says the viewings follow on a little more exactly than timing does; the page already says it can tell.
- **Budget and give-away:** unchanged. The keys are a cache, so the next viewing has a fresh budget, and the give-away works on channels, not keys.
- **Settling at every stop:** better for money in every case. A budget stop, a refused channel, or a wrongly sold key now gets the change back instead of leaving it to a closed tab.
- **Info, not changed:** a settle that fails (the key server unreachable) ends the tab-close give-away, so the channel waits for the key server to close it and the rest for "Close all": the money is kept, and closing links, as labelled. This was already so at navigation and on stalls; more stop reasons reach it now.
