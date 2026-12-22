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

The app's default payment mode is still `online`: a mint swap for every key, about 1,800 mint operations per hour of viewing against about 4 for a channel. Channels are the scalable choice, but they link one viewer's purchases from one creator (GAPS V2). **Decision (2026-12-21): privacy comes first, so the default stays `online`.** Channels remain opt-in. Any change to the default must first show it links nothing more than `online` does.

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
| channel | 10 channels × 4 swaps = 40 swaps (0.32 s), plus up to 1,280 restored outputs (0.16 s): 0.49 s | about **5,500** | about 7,400 |

Notes on the table:
- **`online` is the upper estimate.** In the browser runs, the viewer's wallet often already held exact proofs and needed no swap: 3 mint requests for 5 keys (see "Real network conditions"). With that, the figure rises toward 250 at 75% CPU.
- **The channel restores are an upper estimate:**
  - up to 16 commitment outputs per check;
  - 8 checks per channel: the first, one a minute for the 6 minutes it is paid, and one at close.

  The restores are a third of a channel's mint work. Swaps are the rest.
- **The mint processes no Lightning payments here.** Top-ups (NUT-04) and withdrawals (NUT-05) come on top: a few per viewer per day.

So one Nutshell process on SQLite serves about 200 viewers watching at once in the default `online` mode, or about 5,000 in channel mode. That is the cost of the privacy decision above: about 30 times the mint capacity per viewer. A million concurrent viewers in `online` mode need about 5,000 mint cores, and need mints that scale past one process. Whether Nutshell on PostgreSQL with several workers does that is not measured.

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

Still open: on poor 3G every run still stalls 8–9 times. hls.js stays at 240p, which the link cannot quite carry. 144p would fit, and a viewer can choose it in ppk·tube's quality menu. One suspect was hls.js's bandwidth estimate: the player fetches a segment's bytes (to check them) before buying its key, so hls.js only times the later hand-over from cache. Reporting the real fetch times to hls.js did not change the levels it chose, so that change was reverted and the cause is still unknown.

## Home page

`tsx scripts/bench-home.ts`: time until the demo site lists all 11 videos, over 2 relay connections and 8 subscription messages.

| latency | 0 ms | 50 ms | 150 ms |
|---|---|---|---|
| all videos listed | 102 ms | 335 ms | 838 ms |

That is about five round trips. Nothing here needs fixing at this scale. A real relay with millions of events would need indexed queries (NIP-50, or per-site curation), which is GAPS D3.

## Not measured yet

- Seeders and storage hosts under load. They share the channel receiver and group commit, but their throughput depends on bandwidth.
- Memory over hours of playback, and many tabs.
- Real networks beyond the three emulated profiles: Wi-Fi with bursts of loss, mobile handovers, and channel mode under loss.
