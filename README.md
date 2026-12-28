# pay-per-key

> [!WARNING]
> **This is not secure. It is a demonstration, and it is not finished.**
> - **Never use it with real money.** It has only been run on test mints, where the money is fake.
> - **Do not rely on it to keep you anonymous or private,** or to protect anything that matters. That is what it aims for, not something it has been shown to do.
> - **Do not put it on the internet.** Run it on your own machine only.
> - **No human has audited it.** Reviews by AI agents have found serious flaws, some are known and still open, and more must be expected.
>
> What is known to be wrong: [docs/GAPS.md](docs/GAPS.md) and the newest review, [docs/REVIEW-55-2026-12-25.md](docs/REVIEW-55-2026-12-25.md). See also [SECURITY.md](SECURITY.md).

A proof of concept for an ad-free, gatekeeper-free web, in which you **pay tiny amounts for the data you use, anonymously, and do the work on your own machine**.

Encrypted content is public and can be mirrored by anyone. Each segment's decryption key is sold for a few sats of [Cashu](https://cashu.space) ecash over **HTTP 402** ([NUT-24](https://cashubtc.github.io/nuts/24)). The viewer decrypts and verifies everything locally. The creator's only online component is a small key server, and it never learns who the viewer is.

**New: [ppk·tube](docs/TUBE.md)**, a YouTube-style site with no platform behind it. Videos are announced on Nostr relays, stored on hash-addressed Blossom mirrors and paid for per segment. It also shows what happens when a relay and a mirror both try to drop a creator. Run it with `npm run tube:demo`. It includes three sites with different rules on the same network: a general one, a gaming-only one that pays for its viewers with an ad, and an invite-only one. Sites can take a referral commission on a video only where both the creator and the site agree to it.

Read [docs/CONCEPT.md](docs/CONCEPT.md) for the idea, [docs/FINDINGS.md](docs/FINDINGS.md) for what was measured, and [docs/plans/POC_PLAN.md](docs/plans/POC_PLAN.md) for status.

## Results so far

- The full flow works with standard parts: HLS AES-128, Cashu NUT-24/18/11/12/14, ffmpeg.
- **Mint fees and rate limits are the real obstacles to micropayments, not cryptography.** Paying online for each segment cost 2.67 sat per 1-sat key, and at a mint with default settings a creator could not serve even one viewer that way: a viewer needs some 900 swaps an hour, and a service that asks steadily gets 20 and is then shut out. Payment channels and locked payments are what makes it work.
- **Prepaid locked proofs fix both:** 1.07 sat per key, 2 mint operations per clip instead of 30, and about 8 ms per segment.
- **The key can be released atomically by the payment itself** (hash-locks): the viewer gets the key from the mint even if the creator goes silent.
- **Payment channels take the mint off the per-key path:**
  - 3 mint operations for an hour of viewing instead of 1,800;
  - 10 msat (about $0.00001) per segment on a millisat mint, with 3 msat in fees for the hour;
  - about 1 million mint operations per second at a billion viewers instead of 62 million.

  See [docs/CHANNELS.md](docs/CHANNELS.md).
- **Anyone can be paid to serve video, and supply follows demand:**
  - seeders copy videos that viewers flag as wanted, sell encrypted segments per request over the same channels, and drop them when demand ends;
  - in a simulated wave of 76 viewers, six seeders came and went, served three quarters of the bytes, and five of them made money;
  - every viewer finished, and the creator still sold every key.

  See [docs/SEEDING.md](docs/SEEDING.md), which also maps the other roles that can be paid.
- **Creators can pay seeders ahead, and that is a seeder's reputation:** an agent tests them, buys capacity from those that pass, and publishes who they are and what they delivered, counted by blind tickets that viewers get with each key. See [docs/RETAINERS.md](docs/RETAINERS.md).
- **Creators can pay to keep videos nobody is watching (experimental: keep your own copy; not safe as the only one yet):**
  - the video is stored as erasure-coded pieces with different hosts, each paid per period only after proving by random chunk checks that it still holds its piece;
  - each piece is encrypted under a key of its own, so hosts cannot share or fetch one instead of storing it;
  - failed pieces are rebuilt onto new hosts from the creator's own copy; the creator can restore everything with their key alone, others once the piece keys are released;
  - a calculator prices it against what the video is worth; six hosts cost about 77¢ a year for an hour of video today, most of it fees.

  See [docs/BACKUPS.md](docs/BACKUPS.md).
- **Your money stays in your wallet:** a separate-origin wallet with a 12-word backup gives sites only the allowances you approve. See [docs/WALLET.md](docs/WALLET.md).
- **No single key server:** a creator can split its keys among release agents, any two of three releasing a key; the creator still gets paid. See [docs/KEY_RELEASE.md](docs/KEY_RELEASE.md).
- **A watchtower:** each key server hands a tower the latest signed close of its channels, so they still close before expiry if the key server is down. The demo runs one on :7411. A payer can still block a close in the draft's ordinary mode, so channels close at 500 sat and start afresh; see [docs/CHANNELS.md](docs/CHANNELS.md).
- **Measured performance:** one key server sells about 2,100 keys/s on one core with crash-safe state; benchmarks for the key server, the player and the home page are in [docs/PERFORMANCE.md](docs/PERFORMANCE.md).
- **Prices set themselves:** hosts price by how full they are, seeders by demand, buyers ask for binding quotes and weigh price against shared records of hosts' checks. See [docs/MARKET.md](docs/MARKET.md). Every known gap is listed in [docs/GAPS.md](docs/GAPS.md).

Details and numbers are in [docs/FINDINGS.md](docs/FINDINGS.md).

## How it works

1. **Package** (creator): ffmpeg splits the video into HLS segments. Each segment gets its own random AES-128 key. The encrypted segments, a standard `index.m3u8` and an Ed25519-signed manifest go to `out/public/<id>` (shareable); the keys go to `out/private/<id>` (secret).
2. **Seed** (anyone): host `out/public` anywhere. The host is untrusted, and the viewer checks every byte against the signed manifest.
3. **Sell keys** (creator): `GET /content/<id>/key/<n>` answers `402` with a payment request. When retried with an ecash token in `X-Cashu`, it redeems the token at the mint and returns the 16-byte key.
4. **Watch** (viewer): for each segment, the viewer fetches the encrypted data, checks its hash, pays, gets the key, decrypts, and checks the plaintext hash. A wrong key costs the viewer one segment's price, then it stops.

## Run your part

A site, a creator or a seeder is one command each: see [docs/guide](docs/guide/README.md).

## Quick start

Requires Node 24+ (for its built-in SQLite), ffmpeg and Docker.

```bash
npm install
npm run mint:start                 # local Nutshell test mint (fake Lightning) on :3338
npm run package -- --generate 60 --title "Test pattern"   # or: --input my-video.mp4 --title "My video"
npm run keyserver -- --locked --channels &   # :8082 (also accepts prepaid batches and payment channels)
npm run seeder &                   # :8081, also builds and serves the web player
```

Then open **http://127.0.0.1:8081/player/**, click **Top up 50 sat**, pick a video and press play. A strip of cells shows each 4-second segment turning green once its key has been bought and verified. The ledger shows what the creator received and what fees cost, and you can switch between paying per segment and prepaying a locked batch. The player needs a browser that plays H.264 (tested headless in Brave; Chrome and Edge should work too).

Or watch from the command line:

```bash
npm run wallet -- --wallet out/viewer.wallet.json --topup 50
npm run play -- --wallet out/viewer.wallet.json \
  --manifest http://127.0.0.1:8081/content/$(ls out/public | head -1)/manifest.json
ffplay out/watched.ts              # the decrypted result
```

Tests (the end-to-end suite needs the test mint running):

```bash
npm run check                      # typecheck + tests
npx tsx scripts/measure.ts http://127.0.0.1:3338   # cost and latency measurements
```

GitHub runs the types and the tests on every change (`.github/workflows/tests.yml`), in ten parts at the same time, with test mints of its own. Not there: the tests that need the rerandomizing mint or a regtest Lightning network, and the browser scripts.

Payment channels and prices below 1 sat (docs/CHANNELS.md):

```bash
npm run mint:start:msat            # second test mint on :3340 with a millisatoshi keyset
npx tsx scripts/measure.ts http://127.0.0.1:3338 http://127.0.0.1:3340@msat:10
npx tsx scripts/measure-channels.ts               # an hour of viewing, and the projection to a billion viewers
```

The channel tests run against the msat mint too, and skip it if it isn't running. In ppk·tube, choose **Network & wallet → Payment channel**.

Paid seeding (docs/SEEDING.md):

```bash
npx tsx scripts/swarm-sim.ts       # a wave of demand: seeders join, earn and leave
npm run tube:demo -- --mirror-capacity 2   # the demo with busy mirrors, so its two seedboxes come into play
```

Paid backups (docs/BACKUPS.md), with the demo running:

```bash
npm run tube:backup -- --name "Ada Lattice" --title "Conway" [--watch | --status | --restore --out dir]
npx tsx scripts/backup-sim.ts      # durability: Monte Carlo against the model, correlated failure, a live run
```

## The video site (ppk·tube)

```bash
npm run mint:start      # if not already running
npm run tube:demo       # 2 relays, 2 mirrors, 2 search nodes, 4 creators, 11 videos, 3 sites; first run publishes them
```

| Site | URL | Rules |
|---|---|---|
| Commons | http://127.0.0.1:8090/ | Everything; viewers pay; 5% commission where allowed |
| GameHub | http://127.0.0.1:8091/ | Gaming only, no politics; free to watch (the site pays, after an ad); 10% commission where allowed |
| Calm Corner | http://127.0.0.1:8092/ | Invite-only; viewers pay |

To publish your own (every site's relay answers accept or refuse):

```bash
npm run tube:publish -- --name "Your Name" --input video.mp4 --title "My video" --tags gaming --price 1 --commission 10
```

To curate (a NIP-51 list viewers can follow; viewers who choose to credit curators pay you the commission creators allow):

```bash
npm run tube:curate -- --name "Your Name" --title "My picks" --videos "Rule 110,Game of Life" --commission 5
npm run tube:curate -- --name "Your Name" --claim
```

How publishing and discovery work, and the limitations, are in [docs/TUBE.md](docs/TUBE.md). A chat beside a video, with paid tiers: [docs/CHAT.md](docs/CHAT.md).

## Layout

| Path | What it is |
|---|---|
| `src/lib/packager.ts` | ffmpeg → per-segment AES-128 HLS + signed manifest |
| `src/lib/manifest.ts`, `canonical.ts` | Manifest format, Ed25519 signing over canonical JSON |
| `src/lib/keyserver.ts` | NUT-24 HTTP 402 key server |
| `src/lib/seeder.ts` | Untrusted static mirror |
| `src/lib/viewer-wallet.ts` | Minimal Cashu wallet (top up, pay, reclaim) |
| `src/lib/player.ts` | Viewer: verify, pay, decrypt, check, with a budget |
| `src/lib/spilman/`, `channel-wire.ts`, `channel-payer.ts`, `channel-receiver.ts` | Payment channels: Cashu NUT-XX (Spilman) exactly, in its ordinary mode (2-of-2 funding, signed commitments checked offline, close/recover/refund); our HTTP wire format; the payer's channel manager; the receiving side any service can use |
| `src/lib/locked.ts` | Fee-amortised mode: prepaid proofs locked to the creator, accepted offline, redeemed in batches |
| `src/web/` | Browser player: `session.ts` (buy, check and cache keys), `paying-loader.ts` (hls.js loader that pays on 402), `main.ts` (UI) |
| `player/` | Player page and styles (`app.js` is built by `npm run build:web` / the seeder) |
| `scripts/browser-smoke.ts` | Headless browser check of the player in both payment modes and with a budget stop |
| `src/tube/nostr.ts` | Discovery layer: relay client, NIP-71 video events, NIP-22 comments, Blossom upload auth |
| `src/tube/relay.ts`, `blossom.ts` | Minimal Nostr relay and Blossom server for the demo (can block an author / take content down) |
| `src/tube/site.ts`, `site-server.ts` | Site policy (topics, creators, per-video decisions, sponsorship, commission) and the site server (curated relay, sponsor API, commission collection) |
| `src/tube/seeder.ts` | Paid seeder: copies videos in demand, sells segments per request over channels, buys from other seeders, drops idle videos |
| `src/tube/storage.ts`, `backup.ts` | Paid storage on a host (pieces, chunk challenges, pay per period); the creator's backup agent (place, check, pay, repair, publish, restore) |
| `src/lib/erasure.ts`, `merkle.ts`, `backup-math.ts` | Reed–Solomon pieces; Merkle chunk proofs; what a backup is worth and costs |
| `src/tube/publish.ts` | Creator identities; encrypt → upload to mirrors → announce on relays |
| `src/web/tube/`, `tube/` | The ppk·tube site (static, no backend) |
| `src/cli/tube-demo.ts`, `tube-publish.ts`, `tube-backup.ts` | Run the demo network; publish a video to it; back it up, watch it, restore it |
| `scripts/channel-smoke.ts` | Browser walk-through of channel payments: a viewer, and prepaying and leaving early, a site sponsoring through its channel (15 checks) |
| `scripts/measure-channels.ts` | An hour of channel payments on the sat and msat mints, per-payment CPU, state size, projection to a billion viewers |
| `scripts/seed-smoke.ts` | Browser walk-through of paid seeding: busy mirrors, a wanted note, seeders coming in, paid playback (13 checks); `--online`: a Per-segment viewer pays seeders a fresh token per segment, no channel |
| `scripts/swarm-sim.ts` | A wave of demand against a small free mirror and six seeders (`--fake`: a flood of fake demand) |
| `src/tube/discovery.ts`, `curation.ts`, `curator.ts`, `search-index.ts`, `src/web/tube/discover-ui.ts`, `local-state.ts`, `src/cli/tube-curate.ts` | Discovery without surveillance: recommendations ranked in the browser from fixed requests, curators' NIP-51 lists (and their commission), search on the device, local-only history; `scripts/discovery-privacy-check.ts` records the app's requests in a browser |
| `src/lib/pow.ts`, `src/tube/demand.ts`, `src/web/tube/pow-client.ts`, `scripts/pow-bench.ts` | Against spam and fake demand: NIP-13 checks and mining; how seeders weigh wanted notes; mining in Web Workers and filtering comments in the app; mining speed in Node and a browser |
| `src/lib/release.ts`, `src/tube/release-agent.ts` | Threshold key release: agents each hold a share of every key; viewers fall back to them when the key server is unreachable |
| `src/lib/market.ts`, `scripts/market-sim.ts` | Supply curves, demand pricing, reliability scores; a simulated year of the storage market |
| `src/tube/dsearch/`, `src/web/tube/full-search.ts`, `full-search-ui.ts` | Distributed search ([docs/DISTRIBUTED_SEARCH.md](docs/DISTRIBUTED_SEARCH.md)): a signed index kept by paid nodes; in the app, the opt-in "Search the whole index", downloaded and searched on the device |
| `scripts/fullsearch-smoke.ts`, `bench-fullsearch.ts` | "Search the whole index" in a browser: a walk-through against the demo; its download, time and memory at 10,000 videos |
| `scripts/backup-sim.ts`, `backup-smoke.ts` | Backup durability (Monte Carlo, correlated failure, live run); backups against the demo plus the calculator in a browser (13 checks) |
| `scripts/sites-smoke.ts` | Browser walk-through of the three sites (24 checks) |
| `scripts/tube-smoke.ts` | Browser walk-through: discovery, search, paid playback past a censoring mirror, comments, subscriptions |
| `src/experiments/htlc-fair-exchange.ts` | Atomic key-for-payment swap enforced by the mint (NUT-14 hash-locks) |
| `scripts/measure.ts` | Cost / mint-load / latency measurements: token per key, locked batch, channel |
| `test/` | Offline unit tests + end-to-end tests against a local mint |

## License

MIT
