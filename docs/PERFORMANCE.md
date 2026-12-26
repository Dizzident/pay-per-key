# Performance

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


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

**Decision (2026-12-21): privacy comes first.** The default payment mode may change only to one shown to link nothing more than `online`. A channel per viewing passes `test/linkability.test.ts` (CHANNELS.md, "Linkability"), but an independent review (2026-12-22) found links the test did not model (clock skew, keyset choice, leftover channels), so **the default stays `online`**. Clock skew and keyset choice are now fixed and tested; leftover channels are decided (2026-12-22): channels of at most 16 keys, the rest given to the creator when the tab closes (CHANNELS.md, "Leftover channels"). Channels remain opt-in.

`tsx scripts/measure-viewing.ts --segments 64 --viewings 3` counts every mint request of a viewing, through the app's own purchase code (64 keys of 1 sat, fee 100 ppk):

| per viewing of 64 keys | swaps (viewer + key server) | read-only (restore, checkstate) | an hour of 4-second segments |
|---|---|---|---|
| `online`: a token per key | 106.7 (42.7 + 64.0) | 0 | about 1,500 swaps |
| a channel per viewing, 16 keys (now) | 12.0 (4.0 + 8.0) | 8.0 | about 171 swaps (57 channels of 16 keys) |
| a channel per viewing, at most 64 keys (before 2026-12-22) | 3.0 (1.0 + 2.0) | 2.0 | about 45 swaps (15 channels of 64 keys) |

A channel costs the funding swap, the close and the creator's sweep, plus a viewer sweep when there is change (a viewer who leaves early, or a channel not used up: since 2026-12-22 every channel holds 16 keys, so the last channel of a viewing to the end has change unless the video's length is a multiple of 16): 3 or 4 swaps. A channel always holds 16 keys (`CHANNEL_SEGMENTS`), so that its size says nothing about the viewer's budget or the video's length (CHANNELS.md, "Amounts and denominations"), and so that a tab closed mid-video gives at most 16 keys' worth to the creator (CHANNELS.md, "Leftover channels"); a longer video opens another after each 16. That was 64 until 2026-12-22: the smaller size costs 4 times the channel swaps and restores on a long viewing (still about 9 times fewer swaps than `online`), and adds no rebuffering against a mint 150–300 ms away (`scripts/bench-channel-size.ts`: the slowest key, one that opens a channel, took under 0.5 s against 8 s of buffer). The two restores are the key server's blocked-close checks, batched across all its channels (above); rerandomized channels need none. Online-mode tokens are sometimes paid without a swap (the wallet holds the exact amount), so the viewer makes fewer than one swap per key.

## Mint capacity

`tsx scripts/bench-mint.ts --mint <url> --container <name> [--regtest]` loads one Nutshell 0.22.1 mint with the requests the app makes. Load comes from 8 worker processes, because cashu-ts blinds in JavaScript and one process would limit the test rather than the mint. Each mint request is timed at `fetch`, body included. The mint container's CPU is sampled with `docker stats`. Each level ran for 10 s.
- **online** means one key bought in `online` mode: the viewer's send swap (1 sat plus the receiver's fee) and the key server's receive swap.
- **restore** means NUT-09 restores of fresh, unsigned outputs, the shape of the key server's batched blocked-close checks. Batches of 100 and 990 outputs.
- **checkstate** means NUT-07 for 10 proofs.

Regtest mint A (`npm run regtest:up`; LND backend, fresh SQLite database, input fee 100 ppk):

| | concurrency 1 | 4 | 16 | 64 |
|---|---|---|---|---|
| online: keys/s (swaps/s) | 15.8 (32) | 48 (96) | 56 (112) | 61 (124) |
| swap latency p50 / p99, ms | 13 / 21 | 17 / 95 | 39 / 1,248 | 131 / 5,252 |
| restore 100: restores/s; p50 ms | 21.5; 14 | 58; 36 | 71; 186 | 78; 784 |
| restore 990: restores/s; p50 ms | 2.3; 116 | 5.3; 446 | 8.0; 1,705 | 8.0; 8,245 |
| checkstate 10: requests/s; p50 ms | 382; 1.9 | 581; 5.9 | 590; 25 | 602; 102 |
| mint CPU (one core = 100%) | 28% | 79% | 92% | 100% |

The FakeWallet mint on :3338 for comparison. Its numbers are lower, for two reasons. Its database holds weeks of test runs. And it is shared with other test runs, which may have overlapped this one.

| | concurrency 1 | 4 | 16 | 64 |
|---|---|---|---|---|
| online: keys/s (swaps/s) | 13 (26) | 38 (76) | 43 (87) | 42 (102, incl. failures) |
| swap latency p50 / p99, ms | 18 / 56 | 22 / 243 | 53 / 1,882 | 116 / 5,296 |
| restore 990: restores/s | 1.1 | 2.0 | 4.1 | 6.2 |
| checkstate 10: requests/s | 63 | 141 | 127 | 121 |

What limits it:
- **One CPU core.** Swaps level off at about 110–125 a second when the mint's process reaches 100%. A swap costs about 8 ms of mint CPU. Restores cost about 0.13 ms per output, whatever the batch size: about 7,900 outputs a second. Checkstate costs about 0.17 ms per proof.
- **SQLite.** At concurrency 64 both mints started refusing requests. Regtest mint A: 15 swaps failed with `failed to acquire database locks … proofs_pending`. :3338: 181 failures. Funding 64 wallets at once also failed with `database is locked`. Nutshell can run on PostgreSQL, which was not measured. Past about 100 swaps a second, a viewer's payment fails rather than waits.
- **Lightning is not in this path.** Swaps, restores and checkstate never touch the backend, so the FakeWallet and LND numbers are comparable. A top-up (invoice paid over regtest) took about 0.9 s; a move between mints about 0.4 s (docs/REGTEST.md).

### How many viewers one mint serves

Assumptions:
- one 4-second segment per key, so a viewer buys 0.25 keys a second;
- the mint's capacity is regtest mint A's: about 8 ms of CPU per swap, 0.13 ms per restored output.

| | mint work per viewer-hour | viewers per mint at 75% CPU (p99 about 0.1 s) | at saturation (p99 over 1 s) |
|---|---|---|---|
| `online` (default) | 900 keys × 2 swaps = 1,800 swaps: 14.6 s | about **190** | about 245 |
| channel per creator, 6 minutes each (the old projection) | 10 channels × 4 swaps = 40 swaps (0.32 s), plus up to 1,280 restored outputs (0.16 s): 0.49 s | about **5,500** | about 7,400 |
| channel per viewing, 16 keys (the app now) | 57 channels × 3 swaps = 171 swaps (1.37 s), plus up to 1,824 restored outputs (2 checks of up to 16 per channel: 0.24 s): 1.6 s | about **1,700** | about 2,200 |

Notes on the table:
- **`online` is the upper estimate.** In the browser runs, the viewer's wallet often already held exact proofs and needed no swap: 3 mint requests for 5 keys (see "Real network conditions"). With that, the figure rises toward 250 at 75% CPU.
- **The channel restores are an upper estimate:**
  - up to 16 commitment outputs per check;
  - 8 checks per channel: the first, one a minute for the 6 minutes it is paid, and one at close.

  The restores are a third of a channel's mint work. Swaps are the rest.
- **The mint processes no Lightning payments here.** Top-ups (NUT-04) and withdrawals (NUT-05) come on top: a few per viewer per day. Since 2026-12-22 a top-up is minted in proofs of at most 64 sat (CHANNELS.md, "Amounts and denominations"): still one request, but about one blind signature per 64 sat (157 for 10,000 sat, against 5), at most 500 per top-up.

So one Nutshell process on SQLite serves about 200 viewers watching at once in the default `online` mode, or about 1,700 in channel mode as the app now uses it (a channel per viewing, 16 keys each; about 5,000 with the old projection's channel per creator, which links a creator's viewings). That is the cost of the privacy decisions above: in `online`, about 9 times the mint capacity per viewer of channel mode; and in channel mode, a quarter of what 64-key channels would allow, for a closed tab that costs at most 16 keys' worth and links nothing. A million concurrent viewers in `online` mode need about 5,000 mint cores, and need mints that scale past one process. Whether Nutshell on PostgreSQL with several workers does that is not measured.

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

For one viewing the relay carried 37 requests and 14.8 MB, using 45–61 ms of CPU. The browser made no request to a key server, mirror, seeder or the mint except through the relay, and since 2026-12-22 that includes thumbnails. Before that, the app loaded them as plain `<img>` requests, so mirrors saw the viewer's address with every thumbnail, and on For you or search results the set of thumbnails reflects what the viewer is shown. They are now fetched through the same wrapper and shown from a blob URL, still lazily. Nostr relays were still contacted directly over WebSocket; since 2026-12-23 they are read through the relay too, to a gateway beside each (`scripts/bench-nostr-ohttp.ts`: at 50 ms latency, a read takes 93 ms instead of 67 on an open WebSocket, 118 ms if the relay is 25 ms from the gateway; TUBE.md, "Nostr relays through OHTTP").

With gateway keys pinned in signed records and the first request to each gateway waiting for the key-consistency check (the default since 2026-12-22), the browser at 50 ms per request measured a first frame of 630 ms through OHTTP against 528 ms direct (medians of 5), and 232 against 227 ms per segment. Pinning saved the key fetch (52–55 ms in `bench-ohttp.ts`), and waiting for the check spends about the same round trip again. That trade is deliberate: a key served to one viewer alone is refused before anything is sent with it. `check: 'background'` would save that round trip at the cost of catching such a key one request late. On the Network & wallet page every server the demo uses showed "key pinned … the same key everyone gets", and 0 requests went direct.

Timing mitigation measured (`--paced --batch 3`): buying keys three at a time turns one key request every 4 s into two bursts (keys 1–3 at 0.7–2.0 s, keys 4–5 at 8.8–10.3 s). The first frame is unchanged, since key 0 is still bought alone. The cost is up to two unwatched keys when a viewer stops. It is not the default (see TUBE.md).

## Real network conditions

`tsx scripts/bench-network.ts` plays a 40 s clip (ten 4-second segments in three qualities: 360p, 240p at ~300 kbit/s and 144p at ~120 kbit/s) in the single-video player, in `online` mode (the app's default). It runs on three network profiles. The kernel applies the latency, bandwidth limit and packet loss (netem), in both directions, on everything the browser sends and receives.

How, without root: the browser runs in its own network namespace (`unshare -rn`, an unprivileged user namespace) with netem on its loopback (MTU 1500, offloads off, so packets have real sizes). Its only way out is socat relays over UNIX sockets to the key server, the file server and the mint on the host. These stay unimpaired, as a server's links would be.

Privacy effect: none on the product. The namespace has no route anywhere else (not the internet, not other local services), and the script only measures. No proxy or container sits in the path.

| profile | round trip | rate | loss |
|---|---|---|---|
| home broadband | 20 ms | 50 Mbit/s | 0.1% |
| 4G | 70 ms | 12 Mbit/s | 0.5% |
| poor 3G | 400 ms | 750 kbit/s | 2% |

Medians of 3 runs:

| profile | player | first frame | stalls | time stalled | wall / clip |
|---|---|---|---|---|---|
| broadband | before (top quality only) | 496 ms | 0 | 0 | 1.01 |
| broadband | all qualities, hls.js picks the start | 326 ms | 0 | 0 | 1.01 |
| broadband | all qualities, **start at the lowest** | 441 ms | 0 | 0 | 1.01 |
| 4G | before | 971 ms | 0 | 0 | 1.02 |
| 4G | all qualities, hls.js picks the start | 1,160 ms | 0 | 0 | 1.02 |
| 4G | all qualities, **start at the lowest** | **843 ms** | 0 | 0 | 1.02 |
| poor 3G | before | 8,173 ms | 9 | 48.6 s | 2.41 |
| poor 3G | all qualities, hls.js picks the start | 9,796 ms | 9 | 21.6 s | 1.91 |
| poor 3G | all qualities, **start at the lowest** | **4,203 ms** | 9 | 23.8 s | 1.69 |
| poor 3G | all qualities, 16 s buffer | 8,608 ms | 9 | 24.4 s | 1.81 |
| poor 3G | all qualities, start by bandwidth estimate (`-1`) | 10,141 ms | 9 | 26.2 s | 1.90 |

In every run, all 10 keys were bought, with 2 key-server requests per key (the 402 and the paid request) and 0.6 mint requests per key.

Where the time goes on poor 3G: a key takes 870 ms to buy, and a 240p segment (~195 KB) takes 3.6–4.0 s to fetch. Bytes, not payments, are the bottleneck. At 400 ms and 2% loss, TCP delivers about 250–400 kbit/s, less than 240p needs in practice (~390 kbit/s). On broadband a key takes 75–80 ms and a 360p segment (~420 KB) about 95–170 ms; on 4G, 200 ms and 220–730 ms.

Changes, both kept because of these measurements:

- **The single-video player now offers every quality level** (a master playlist, as ppk·tube already had). It used to load only the top level, so hls.js could not step down. On poor 3G, time stalled halved (48.6 s to 21.6 s) and the whole clip took 1.9× its length instead of 2.4×.
- **Both players start at the lowest quality** (`startLevel: 0`), and hls.js steps up after the first segment. Time to first frame:
  - poor 3G: 9.8 s down to 4.2 s;
  - 4G: 1.16 s down to 0.84 s;
  - broadband: up from 0.33 s to 0.44 s, and the first 4 seconds play at 144p.

  Letting hls.js pick the start from its bandwidth estimate (`-1`) was worse on every slow profile.
  One check run with the new default and no override gave 325 ms, 765 ms and 4,813 ms on broadband, 4G and poor 3G.

Not changed:

- **Buffer length** (`maxBufferLength` 8 s). A 16 s buffer was no better on poor 3G (24.4 s stalled against 21.6 s): the link cannot fill even an 8 s buffer. A longer buffer would also buy keys further ahead of what is watched, and a viewer who stops early would have paid for keys they never use.
- **How far ahead keys are bought.** On every profile, a key takes a fraction of a segment's fetch time (0.9 s against 3.6–4 s on poor 3G). Channel mode's `aheadSegments` was not measured here, because the app's default is `online`.

**The cause, found 2026-12-25.** Our loader answered hls.js with a new timing record, while hls.js kept the one the loader was born with, whose start stayed 0. So hls.js chose qualities on wrong timings (and an earlier attempt to report real fetch times never reached it). The loader now fills in the record hls.js holds, with each segment's real download time. Before and after, the same day on a busy machine (medians of 3 runs on 3G, 2 on the others):

| profile | | first frame | stalls | time stalled | quality after the first segment | segments fetched, of 10 |
|---|---|---|---|---|---|---|
| poor 3G | before | 4,481 ms | 9 | 24.2 s | 240p | 11 |
| poor 3G | after | 5,311 ms | 6 | **6.7 s** | 144p | 10 |
| 4G | before | 1,538 ms | 0 | 0 | 240p | 11 |
| 4G | after | 1,287 ms | 0 | 0 | 240p, then 360p in one run | 10 |
| broadband | before | 560 ms | 0 | 0 | 240p | 11 |
| broadband | after | 730 ms | 0 | 0 | **360p (the best there is)** | 10 |

First-frame differences are within what the machine's load moves them by between runs: the first segment is fetched the same way. Still open: a 750 kbit/s link with 2% loss stalls about 6 times even at 144p.

## Home page

`tsx scripts/bench-home.ts`: time until the demo site lists all 11 videos, over 2 relay connections and 8 subscription messages.

| latency | 0 ms | 50 ms | 150 ms |
|---|---|---|---|
| all videos listed | 102 ms | 335 ms | 838 ms |

That is about five round trips. Nothing here needs fixing at this scale. A real relay with millions of events would need indexed queries (NIP-50, or per-site curation), which is GAPS D3.

## Distributed search

`tsx scripts/bench-dsearch.ts` (details and every number in [DISTRIBUTED_SEARCH.md](DISTRIBUTED_SEARCH.md#measurements)): synthetic catalogues of signed events, one node and one relay, each request paid with a fresh token.

| Per search, median, latency 0 | 10k videos | 100k | 1M |
|---|---|---|---|
| `query`: time, download, node CPU | 116 ms, 66 KB, 27 ms | 161 ms, 262 KB, 45 ms | 232 ms, 524 KB, 108 ms |
| `bucket` (dropped): time, download, requests | 0.4 s, 0.8 MB, 5 | 2.6 s, 6.0 MB, 34 | 1.9 s, 6.2 MB, 24 |
| `full`: search after a sync of | 14 ms; 22 MB in 0.8 s | 73 ms; 197 MB in 4.1 s | 99 ms; 1.83 GB in 30 s |
| On-device over all events: search, memory | 3.4 ms, 141 MB | 49 ms, 763 MB | 502 ms, 6.1 GB |

Paying is most of the time of a `query` (21 ms free against 116 ms paid at 10k) and nearly all of `bucket`'s: two swaps per request. One mint (about 100 swaps a second) carries about 50 paid requests a second.

Since then (2026-12-23, on a more loaded machine): every `query` answer is 256 KiB and leaves the node no sooner than 250 ms after its request (since 2026-12-24: after it is paid for, so the mint's time adds to it), so a `query` takes 0.4 to 0.6 s; the client checks it by filling it again (0.5 ms median at 100k, at most 13 ms); every lookup request is 20 KiB (since the second review round, 2026-12-24); `full` updates by fetching only what was added, 290 KB and 2.7 MB after 1% new videos at 10k and 100k. `bucket` is no longer offered.

## Not measured yet

- Seeders and storage hosts under load. They share the channel receiver and group commit, but their throughput depends on bandwidth.
- Memory over hours of playback, and many tabs.
- Real networks beyond the three emulated profiles: Wi-Fi with bursts of loss, mobile handovers, and channel mode under loss.
