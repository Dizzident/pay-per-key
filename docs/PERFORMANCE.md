# Performance

Measured on 2026-12-21. The machine was an AMD Ryzen 7 9800X3D running Node 24, with an NVMe disk on btrfs. The mint was a local Nutshell 0.22.1 test mint, and the browser was Brave, headless, with a fresh profile for each run.

Each number below comes from a script in `scripts/`, so it can be measured again. "Before" means the code at 251af82, which is where the review started.

## Key server

`tsx scripts/bench-keyserver.ts --viewers 100 --keys 120 --conc 64 --state disk|tmpfs|memory`

How the benchmark works:
- The key server runs in its own process.
- Each of 100 viewers funds a real channel at the mint and signs all of its payments in advance.
- The viewers then buy 11,900 keys over HTTP, 64 at a time, with one request in flight per viewer, as the real payer does.

| | keys/s | p50 latency | CPU per key | what limits it |
|---|---|---|---|---|
| Before, state on disk | 529 | 104 ms | 1.19 ms | a disk flush per key (63% of a core busy) |
| Before, state in memory | 1,007 | 54 ms | 1.01 ms | CPU: Schnorr checks in pure JavaScript (90% of busy time) |
| + libsecp256k1, disk | 809 | 66 ms | 0.56 ms | disk flush: 0.85 ms per key |
| + libsecp256k1, memory | 2,825 | 13 ms | 0.37 ms | CPU |
| + group commit, disk | **2,102** | **18 ms** | 0.39 ms | CPU (one flush per ~25 keys) |

Two changes made the difference:

- **Signature checks use libsecp256k1.** This is bitcoinjs's `tiny-secp256k1`, a WebAssembly build of the library Bitcoin Core uses. A check takes 140 µs, against 750 µs in noble-curves. `test/verify.test.ts` runs both on 803 good and bad signatures and gets identical answers.
  - Only servers load it. Browsers keep noble, because they sign payments rather than verify them.
  - A native addon would be faster still: about 29 µs, measured earlier in the mint's container.
- **Group commit.** State writes join a transaction that commits every 2 ms, with one disk flush for all of them. The key server and seeder send no response until that flush has completed (`StateDb.durable()`, awaited in their single `send`).
  - The crash guarantee is unchanged: a key goes out only after the payment for it is on disk. `test/state-db-group.test.ts` checks this, including a process killed with SIGKILL straight after a commit.
  - Wallet counters reach the disk before any request to the mint.

A flush on its own costs 33 µs on this disk. Under load it cost 0.85 ms, because the filesystem was also flushing other recent writes. Grouping makes the server largely independent of how slow the disk's flush is.

What is left: about 0.37 ms of CPU per key. Of that, 0.14 ms is the signature check. The rest is HTTP, JSON and the database. A key paid from prepaid credit (`aheadSegments`) needs no signature check at all, only a 4 µs HMAC.

## Mint load from a key server

The same script also counts the key server's requests to the mint.

Per channel, ordinary mode, measured with `--viewers 50 --keys 60 --conc 32`:

| per channel | swaps | restores (NUT-09, read-only): one per channel | batched (now) |
|---|---|---|---|
| open (the viewer's funding swap) | 1 (viewer) | | |
| first key: blocked-close check | | 1 | 0.10 |
| each further key | | | |
| each minute the channel is paid: periodic blocked-close check | | 1 | 0.02 |
| close: check, close swap, creator's sweep | 2 | 1 | 0.02 |
| viewer's change sweep | 1 (viewer) | | |

A channel therefore costs 4 swaps (the old projection counted 3). A channel paid for 6 minutes, the average if a viewer watches 10 creators in an hour, used to cost about 8 restores as well; the blocked-close checks, added because of a flaw in the draft's ordinary mode (see CHANNELS.md), were the largest number of mint requests.

They are now batched. The periodic check sends the commitment outputs of every due channel together, up to the mint's array limit (`maxProofs`, 990 outputs) per restore, and maps the answers back by `B_`; NUT-07 is asked only about channels with a signed output. Closes at expiry are pre-checked the same way, together. A channel's first key no longer waits for its check: the check runs right after the key goes out, batched with other new channels' (10 ms window), and the channel's later payments wait for it, so a channel blocked from the start gets one key (`test/channel-checks.test.ts`). With 50 channels, that is 5 restores for the first checks and 1 for each periodic check or batch of closes: about ceil(outputs / 990) a minute per key server, instead of one per channel. Rerandomized channels are never checked.

**Decision (2026-12-21): privacy comes first.** The default payment mode may change only to one shown to link nothing more than `online`. A channel per viewing passes `test/linkability.test.ts` (CHANNELS.md, "Linkability"), but an independent review (2026-12-22) found links the test did not model (clock skew, keyset choice, leftover channels), so **the default stays `online`**. Clock skew and keyset choice are now fixed and tested; leftover channels wait for the user's choice among measured options (CHANNELS.md, "Leftover channels"). Channels remain opt-in.

`tsx scripts/measure-viewing.ts --segments 64 --viewings 3` counts every mint request of a viewing, through the app's own purchase code (64 keys of 1 sat, fee 100 ppk):

| per viewing of 64 keys | swaps (viewer + key server) | read-only (restore, checkstate) | an hour of 4-second segments |
|---|---|---|---|
| `online`: a token per key | 106.7 (42.7 + 64.0) | 0 | about 1,500 swaps |
| a channel per viewing | 3.0 (1.0 + 2.0) | 2.0 | about 45 swaps (15 channels of 64 keys) |

A channel per viewing costs the funding swap, the close and the creator's sweep, plus a viewer sweep when there is change (a viewer who leaves early): 3 or 4 swaps, whatever the length up to 64 keys. A channel never holds more than 64 keys, so that its size depends on the video alone (not on the viewer's budget); a longer video opens another after each 64. The two restores are the key server's blocked-close checks, batched across all its channels (above); rerandomized channels need none. Online-mode tokens are sometimes paid without a swap (the wallet holds the exact amount), so the viewer makes fewer than one swap per key.

## Player (browser)

`PPK_BENCH_LATENCY=0|50 tsx scripts/bench-player.ts` plays "Conway's Game of Life" (24 s, six 4-second segments) in each payment mode. It reports the median of 3 runs. The simulated latency is added to every request from the click on the video onwards.

| at 50 ms latency, channel mode | before | after |
|---|---|---|
| first frame after clicking | 645 ms | 629 ms |
| key-server requests per key | 2.0 | **1.2** |
| segment fetched, paid and checked | 179 ms | **116 ms** |

Changes:

- **Bug fixed: play pressed while the player was loading did nothing.** On a slow network a viewer who pressed play straight away fired the play event before the player's handler existed, and the video never started. At 50 ms latency it reliably stuck on "Press play". It now starts.
- **Bug fixed: an early "Top up" click was lost.** The button was in the page before its handler was attached, which waits for the wallet to open. It is now disabled until it works. After the fix, a top-up completes 448 ms after the page opens at 50 ms latency, and 1.2 s after at 150 ms.
- **One round trip less per key.** After the first key, channel mode reuses the price from the first 402 and pays straight away. A refusal falls back to asking.
- **Segment hashes use WebCrypto.** A 3 MB 1080p segment hashes in 1.3 ms, against 7.3 ms in JavaScript. Each segment is hashed twice, once as ciphertext and once as plaintext.

With no added latency, every mode shows a first frame in 230–350 ms. A channel segment takes 20–33 ms and an online-mode segment 75–81 ms, because each key waits for the key server's mint swap.

## Network privacy (OHTTP)

`tsx scripts/bench-ohttp.ts --runs 9 --latency 0,50` measures what the Oblivious HTTP relay costs the player (docs/TUBE.md, "Network privacy"). It runs its own network rather than the demo: a Blossom mirror and a key server with their gateways, a gateway in front of the test mint, and the relay in a separate process, so its CPU is counted on its own. The viewer is the browser's `KeySession` in a Node worker thread, paying per segment with fresh ecash (the default mode), with a delay added to each of its requests. Direct and OHTTP runs alternate, so both see the same machine load (the machine was shared with other work; load average 6–11). Medians of 9 runs:

| | Game of Life (6 segments, 1.5–4.4 MB) | | "Why I publish…" (5 segments, 72 KB) | |
|---|---|---|---|---|
| | direct | OHTTP | direct | OHTTP |
| **0 ms latency** | | | | |
| first key after the click | 72 ms | 90 ms | 61 ms | 73 ms |
| key server's 402 | 0.5 ms | 3.9 ms | 0.5 ms | 2.7 ms |
| paid key request (waits for the key server's swap) | 47 ms | 48 ms | 50 ms | 49 ms |
| segment request | 0.9 ms | 8.0 ms | 0.7 ms | 3.3 ms |
| segment fetched, paid and checked | 96 ms | 108 ms | 92 ms | 95 ms |
| **50 ms latency** | | | | |
| first key after the click | 320 ms | 394 ms | 318 ms | 377 ms |
| key server's 402 | 51 ms | 55 ms | 51 ms | 54 ms |
| segment request | 52 ms | 59 ms | 51 ms | 54 ms |
| segment fetched, paid and checked | 295 ms | 314 ms | 291 ms | 301 ms |
| **The relay, per viewing** | | | | |
| requests | | 30 | | 26 |
| bytes (both ways) | | 14.8 MB, 1.9% over the segments | | 0.43 MB, 18% over |
| CPU | | 59 ms: 2.0 ms per request, 4.0 ms per MB | | 16–22 ms: 0.6–0.9 ms per request |

"First key" runs from the click to the first key checked: the manifest, the key server's terms, segment 0 fetched and checked, a swap at the mint, the paid request. It is the browser player's first frame without the decoder.

What the numbers say:

- **At 50 ms, OHTTP added 59–74 ms to the first frame.** Most of it was one round trip: the key server's gateway key, fetched through the relay on first contact (the mint's and mirrors' were fetched when the page loaded). Gateway keys are now pinned in the signed records the app has already read, and that round trip is gone: see "Pinned gateway keys" below.
- **Each later request costs 2–8 ms more:** HPKE (an X25519 exchange per request), Binary HTTP, AES-GCM over the body, and two more HTTP hops. A 4.4 MB segment costs the most: about 8 ms.
- **The paid key request costs the same either way.** It waits about 45 ms for the key server's own swap at the mint.
- **The relay carries all the video.** At 4 ms of CPU per MB, one core relays about 250 MB/s. The 18% overhead on small videos is the 1 KiB padding floor on key and mint messages. Large segments are padded by at most 12% (Padmé); here 1.9% in total.
- **A relay elsewhere on the internet adds its hop to every request.** With 25 ms between relay and gateway (`--hop 25`, 7 runs, load average 3) at 50 ms latency, each request through the relay took about 28 ms more: the first key came 197 ms later (514 ms against 317 ms for Game of Life, 499 against 308 for the short video), and a segment fetched, paid and checked 110 ms later (405 against 287 ms). Per-segment payment makes four requests a segment (the segment, the 402, a swap at the mint, the paid request), so a payment channel that skips the 402 and the mint (CHANNELS.md) would halve that. The relay's CPU was the same: 1.6 ms per request, 3.3 ms per MB.

### Pinned gateway keys

Gateway keys used to come from the relay, unauthenticated; they are now pinned in signed records (TUBE.md, "Network privacy"), so the client fetches no key before its first request. It still asks the relay for each gateway's keys once, alongside that request, to check them for consistency. `tsx scripts/bench-ohttp.ts --runs 9 --latency 0,50 --only direct,fetched,pinned,pinned-first` compares the three ways through the relay with direct, interleaved, on a quiet machine (load average 1–3). "Fetched" is the old behaviour; "pinned" is the default; "pinned-first" makes the first request to each gateway wait for its consistency check. First key after the click, medians of 9:

| | Game of Life | "Why I publish…" |
|---|---|---|
| **0 ms latency** | | |
| direct | 69 ms | 61 ms |
| OHTTP, keys fetched through the relay (before) | 84 ms | 67 ms |
| OHTTP, keys pinned (now) | 85 ms | 67 ms |
| OHTTP, keys pinned, first request waits for the check | 86 ms | 67 ms |
| **50 ms latency** | | |
| direct | 321 ms | 316 ms |
| OHTTP, keys fetched through the relay (before) | 389 ms (+68) | 379 ms (+63) |
| OHTTP, keys pinned (now) | **337 ms (+16)** | **324 ms (+8)** |
| OHTTP, keys pinned, first request waits for the check | 391 ms (+70) | 376 ms (+60) |

- **Pinning removes 52–55 ms from the first frame at 50 ms latency**: what OHTTP adds falls from 63–68 ms to 8–16 ms. On a local network there is no round trip to save.
- **Waiting for the consistency check costs the round trip back**, so the check runs alongside the first request (the default; TUBE.md says why that is safe enough).
- **Later requests cost the same** whichever way the keys came: a segment fetched, paid and checked took 307 against 309 ms (Game of Life) and 293 against 297 ms at 50 ms, against 295 and 290 ms direct.
- **The relay does the same work**: 30 and 26 requests per viewing, 3 key-configuration requests (now consistency checks), 1.1–1.25 ms of CPU per request and 2.2–2.5 ms per MB of large segments in every mode.

**Decision (2026-12-21): OHTTP is the default** (Network & wallet → Network privacy → Required), for key purchases, segments, seeders, release agents and the mint. Under the rule that privacy comes first, a first frame later by one round trip (8–16 ms at 50 ms latency since keys are pinned), and a few milliseconds a request, are an acceptable price for no server seeing the viewer's address. **Off** remains for viewers who want the speed. In the browser (`PPK_BENCH_OHTTP=off|require PPK_BENCH_MODES=online tsx scripts/bench-player.ts --runs 3`, Brave headless against the demo, Game of Life, medians of 3):

| latency per request | | first frame | segment fetched, paid and checked |
|---|---|---|---|
| 0 ms | direct | 277 ms | 90 ms |
| 0 ms | OHTTP | 289 ms | 100 ms |
| 50 ms | direct | 512 ms | 225 ms |
| 50 ms | OHTTP | 630 ms (one run 1,039 ms) | 229 ms |

For one viewing the relay carried 37 requests and 14.8 MB, using 45–61 ms of CPU. The browser made no request to a key server, mirror, seeder or the mint except through the relay, and since 2026-12-22 that includes thumbnails. Before that, the app loaded them as plain `<img>` requests, so mirrors saw the viewer's address with every thumbnail, and on For you or search results the set of thumbnails reflects what the viewer is shown. They are now fetched through the same wrapper and shown from a blob URL, still lazily. Nostr relays are still contacted directly over WebSocket (GAPS V1).

With gateway keys pinned in signed records and the first request to each gateway waiting for the key-consistency check (the default since 2026-12-22), the browser at 50 ms per request measured a first frame of 630 ms through OHTTP against 528 ms direct (medians of 5), and 232 against 227 ms per segment. Pinning saved the key fetch (52–55 ms in `bench-ohttp.ts`), and waiting for the check spends about the same round trip again. That trade is deliberate: a key served to one viewer alone is refused before anything is sent with it. `check: 'background'` would save that round trip at the cost of catching such a key one request late. On the Network & wallet page every server the demo uses showed "key pinned … the same key everyone gets", and 0 requests went direct.

Timing mitigation measured (`--paced --batch 3`): buying keys three at a time turns one key request every 4 s into two bursts (keys 1–3 at 0.7–2.0 s, keys 4–5 at 8.8–10.3 s). The first frame is unchanged, since key 0 is still bought alone. The cost is up to two unwatched keys when a viewer stops. It is not the default (see TUBE.md).

## Home page

`tsx scripts/bench-home.ts`: time until the demo site lists all 11 videos, over 2 relay connections and 8 subscription messages.

| latency | 0 ms | 50 ms | 150 ms |
|---|---|---|---|
| all videos listed | 102 ms | 335 ms | 838 ms |

That is about five round trips. Nothing here needs fixing at this scale. A real relay with millions of events would need indexed queries (NIP-50, or per-site curation), which is GAPS D3.

## Not measured yet

- Seeders and storage hosts under load. They share the channel receiver and group commit, but their throughput depends on bandwidth.
- A mint under the projected load. The figures above count requests; they don't measure Nutshell's capacity.
- Memory over hours of playback, and many tabs.
- Real networks: the latency here is emulated, with no packet loss or bandwidth limit.
