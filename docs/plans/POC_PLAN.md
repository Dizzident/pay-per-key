# Proof-of-concept plan

Tracking conventions: ✅ done (with date), 🔄 in progress, ⏳ not started.

## Phase 1: Baseline pay-per-key flow ✅ COMPLETED (2026-12-21)
- ✅ Packager: ffmpeg → HLS segments, a random AES-128 key and IV for each segment, and a creator-signed manifest (Ed25519 over canonical JSON).
- ✅ Seeder: a dumb static host for the public, encrypted files (a stand-in for BitTorrent or IPFS).
- ✅ Key server: Cashu NUT-24 (HTTP 402 + `X-Cashu`). It redeems each token at the mint before releasing the key.
- ✅ Viewer: checks mirror integrity before paying, pays for each segment, decrypts locally, checks the plaintext hash, enforces a budget.
- ✅ Tests against a local Nutshell mint with a fake Lightning backend:
  - replayed tokens are rejected;
  - underpayment is rejected and the payer is refunded;
  - a cheating key server is caught after one segment;
  - a tampered mirror is caught before paying;
  - the budget is enforced.

**Finding:** mint fees dominate micropayments. See `docs/FINDINGS.md`.

## Phase 2: Fee-amortised payments ✅ COMPLETED (2026-12-21)
- ✅ `src/lib/locked.ts`: the viewer prepays a batch of proofs P2PK-locked to the creator in one swap, refundable to a fresh key after a locktime.
- ✅ The key server advertises its lock in the 402 (NUT-18 `nut10`). It accepts locked proofs offline (DLEQ, sole-spender lock, locktime margin, list of used secrets) and redeems them in batches.
- ✅ The player spends prepaid proofs when the lock matches, and falls back to online payment otherwise.
- ✅ Measured: 2.67 → 1.07 sat per 1-sat key on a default-fee mint; 2 mint swaps per clip instead of 2 per segment.

**Note:** the list of used secrets is in memory; it needs to be persisted before any real use.

## Phase 3: Atomic key-for-payment exchange (NUT-14 HTLC) ✅ COMPLETED as an experiment (2026-12-21)
- ✅ The viewer hash-locks a token to the seller's hash and public key; the seller can only redeem by revealing the preimage to the mint.
- ✅ The viewer recovers the preimage from the mint's proof state (NUT-07 witness), even if the seller goes silent after being paid.
- ✅ If the seller never redeems, the viewer reclaims the token after the locktime.
- ⏳ Not yet part of the player or key server. It needs a per-sale offer step (hash + wrapped key) before the 402.

## Phase 4: Browser player ✅ COMPLETED (2026-12-21)
- ✅ hls.js with a custom loader: AES-128 key requests go to a `KeySession`, which answers the 402, pays, checks the key against the signed manifest, then hands it to hls.js.
- ✅ An in-browser Cashu wallet (cashu-ts, proofs in localStorage), topped up from the test mint.
- ✅ Both payment modes: a fresh token per segment, or a prepaid locked batch.
- ✅ Pay as you watch: nothing is bought until you press play, the buffer holds at most about 2 segments, and keys are cached so seeking back is free.
- ✅ Visible state: a segment strip, a ledger (paid to the creator vs total with fees), an activity log, and the manifest signature status.
- ✅ The manifest check and wallet code are now shared between Node and the browser (`iso.ts`, pluggable `ProofStore`).
- ✅ Checked headless in Brave: both modes play through; a budget stop halts buying before the next payment.

## Phase 5: Publishing and discovery, a YouTube-style site ✅ COMPLETED (2026-12-21)
- ✅ Creators are Nostr key pairs. Videos are announced as NIP-71 events (kind 34235) that pin the signed manifest by sha256.
- ✅ Storage on Blossom mirrors (BUD-01/02/03), addressed by hash. The player fetches each segment from the first mirror whose bytes match, and pays only after that.
- ✅ The ppk·tube site, with no backend: home, topics, search (NIP-50), channels, subscriptions kept in the browser, comments (NIP-22), and a network page to switch relays and mirrors off.
- ✅ Demo network: Relay B refuses one creator and Mirror A takes her videos down (451). She stays reachable through the others.
- ✅ Publishing CLI for any new creator; the running demo starts their key server automatically.
- ✅ Tests: Node tests for relay, Blossom and publish→discover (3); a scripted browser walk-through in Brave (17 checks); played by hand in Chrome.
- **Note:** the demo relay and Blossom server are minimal implementations of their protocols. Real ones (strfry, nostr-rs-relay, a production Blossom server) can replace them unchanged.

## Phase 6: Curated sites, sponsorship and commission ✅ COMPLETED (2026-12-21)
- ✅ Site policy: topics (any-of / none-of), creators (open with a block list, or invite-only), per-video accept and reject. One function is shared by the site's relay, its server and the browser.
- ✅ Each site's relay accepts or refuses announcements by that policy, with the reason in the NIP-01 `OK` message. The policy also applies when events are read, and every decision goes into the site's public submissions log.
- ✅ Sponsorship: the site's server buys keys for its viewers (with per-viewing and daily caps) after showing an ad. The viewer checks the site's keys like their own, and pays only if the site stops paying.
- ✅ Commission: the creator sets terms per video (maximum percent, optional list of sites), published in the announcement and enforced by the key server. The site sets its rate and can waive it per video. The key server credits in millisats and pays out with ecash locked to the site's payout key (NIP-98-style auth, sender pays fees).
- ✅ Demo: Commons, GameHub and Calm Corner over the same network, plus a gaming creator with one #politics video.
- ✅ Tests: Node tests for the policy, the site relay, and key-server commission with a locked payout (4); a browser walk-through of the sites (24 checks); GameHub played by hand in Chrome.
- **Deviation:** commission is credited by the creator's key server and paid out later, not split atomically at payment time. Cashu has no one-step split to two payees, and sub-sat cuts must accumulate anyway.

## Phase 7: Known gaps, and payment channels for scale ✅ COMPLETED (2026-12-21)
- ✅ `docs/GAPS.md`: every known gap, with what it means at a billion viewers and its status.
- ✅ Chosen: per-key mint load and fees (P1–P5). Options compared in `docs/CHANNELS.md`.
- ✅ One-way payment channels on Cashu, after the NUT-XX "Offline Spilman channel" draft (cashubtc/nuts #296):
  - 2-of-2 `SIG_ALL` funding with a refund key after expiry;
  - deterministic commitment outputs from an ECDH secret;
  - offline checks at open and for each payment;
  - close plus sweeps at the mint;
  - NUT-09 recovery of the viewer's change, and a refund after expiry.
- ✅ Key server: `/channel/info`, `/channel/open`, `X-PPK-Channel` payments, a signed cooperative close, closing before expiry, and closing idle channels to fund commission payouts.
- ✅ Viewer side (`ChannelPayer`): opens on first use, pays by signature, recovers if the key server closed a channel, settles. The CLI player, browser session, ppk·tube (a "Payment channel" option) and GameHub's sponsorship all use it.
- ✅ A millisat test mint (`npm run mint:start:msat`) for prices below 1 sat.
- ✅ Tests: 17 channel tests on the sat and msat mints (arithmetic, attacks, cooperative close, recovery without the creator, refund after expiry, creator closing mid-use); `scripts/channel-smoke.ts` (15 browser checks); measurements in `scripts/measure.ts` and `scripts/measure-channels.ts`.
- ✅ Signing ahead: one signature prepays several keys; later requests carry an HMAC request code. A cooperative close settles for what was used, refunding unused credit, also after a closed tab. There is a test showing a served viewer can't back out.
- **Deviation:** plain keys instead of the draft's blinded keys, binary amount splits, and no MuSig2 cooperative close. Interoperability needs the exact draft.

## Phase 8: Paid seeding, and a map of paid roles ✅ COMPLETED (2026-12-21)
- ✅ The channel receiver is shared (`src/lib/channel-receiver.ts`), so any service can sell per request.
- ✅ Nostr: "wanted" notes (ephemeral kind 20065, throwaway key) and seeding offers (addressable kind 30065, with an expiry); `RelayPool.subscribe`.
- ✅ Seeder (`src/tube/seeder.ts`):
  - counts wants and copies a video past a threshold, checking every byte;
  - buys from other seeders when the free mirrors are busy, with its earnings as working capital;
  - sells pieces as they arrive, has an upload capacity (503 before payment), and drops idle videos.
- ✅ Mirrors: optional capacity, plus a replication lane for seeders.
- ✅ Viewer (`KeySession`):
  - free sources first, then paid seeders (cheapest, with ties spread at random, staying with one that works);
  - at most two seeder channels, a free check before opening one, and payments taken back on refusal;
  - buffering instead of failing while everything is busy.
- ✅ Channels: an unused channel closes cooperatively at zero; when short of cash, the payer closes its other channels.
- ✅ Wallet: operations serialised (a race could inflate the balance with spent proofs).
- ✅ ppk·tube: discovers offers, posts wanted notes, shows bandwidth in the ledger and seeders on the network page. The demo runs two seedboxes; `--mirror-capacity` makes its mirrors busy past a rate.
- ✅ Tests: `test/seeder.test.ts`; `scripts/seed-smoke.ts` (13 browser checks); `scripts/swarm-sim.ts` (a demand wave).
- ✅ Designed, not built: a watchtower (needs separate hot channel and cold payout keys) and key-release agents with split keys.
- ✅ Token-paid seeders (2026-12-23, review R4): a seeder also takes a fresh ecash token per segment, redeemed before it serves; a Per-segment viewer may turn on buying from seeders that way, never by channel. Opt-in, because the mint learns which seeder was paid (SEEDING.md, "Token-paid seeders"). Tests: `test/token-seeder.test.ts`, `test/linkability.test.ts`; `scripts/seed-smoke.ts --online`.

## Phase 9: Paid backups ✅ COMPLETED (2026-12-21)
- ✅ Erasure coding (`src/lib/erasure.ts`, systematic Reed–Solomon over GF(256)) and Merkle chunk proofs (`src/lib/merkle.ts`).
- ✅ Storage hosts (`src/tube/storage.ts`, on the seeder): Nostr storage offers (kind 10066); store, challenge, pay per period by channel; unpaid pieces dropped; a missing file reported as 404.
- ✅ Backup agent (`src/tube/backup.ts`): places pieces on distinct hosts, checks and pays per period, repairs onto new hosts, publishes a signed record (kind 30066); `restore` for anyone.
- ✅ Valuation (`src/lib/backup-math.ts`): video value, a check-to-check loss model, cost, one-time price; checked against a Monte Carlo.
- ✅ `npm run tube:backup` (backup, watch, status, restore); the demo runs 8 storage hosts; ppk·tube has a calculator on the publish page and lists storage hosts.
- ✅ Tests: `test/erasure.test.ts`, `test/backup.test.ts`; `scripts/backup-sim.ts`; `scripts/backup-smoke.ts` (13 checks).
**Note:** the first loss formula was optimistic by up to 1.5×; it was replaced by a model that matches the simulation.

## Phase 10: Hardening, and the roles that keep creators online ⏳ IN PROGRESS (2026-12-21)
- ✅ **Persistence (E1):** `src/lib/state-db.ts` (Node's built-in SQLite, WAL, synchronous=FULL). The receiver stores each channel before accepting a payment; the key server stores unredeemed locked proofs, used secrets, its purse and commission owed. Unrecorded closes are recovered from the mint (NUT-09); service wallets use deterministic secrets (NUT-13) with a persistent counter, so unsaved swap results are restored at start-up. Wallet operations are serialised. Seeders get the same. `test/persistence.test.ts` crashes a key server three times, at the worst moments.
- ✅ **Channels follow the Cashu draft exactly (E5)** (2026-12-21): `src/lib/spilman/` implements NUT-XX (cashubtc/nuts PR #296 at 0b88306) in its ordinary mode and passes its test vectors (`test/spilman-vectors.test.ts`, `test/spilman-mint.test.ts`). `channel-payer.ts` and `channel-receiver.ts` now run on it, with a new JSON wire format (`src/lib/channel-wire.ts`); `src/lib/channel.ts` is gone. Per-proof blinded keys also fix most of V3. **Not built:** the rerandomized mode and the draft's planned V3 extension. Channels from before the switch are ignored, not migrated.
- ✅ **Key-release agents (T1)** (docs/KEY_RELEASE.md):
  - Shamir shares from an audited library;
  - 2-of-2 locked payments the agent cannot spend;
  - the viewer falls back when the key server is unreachable;
  - the creator collects from the agents.

  Tests: `test/release.test.ts`, `scripts/release-smoke.ts`.
- ✅ **Watchtower (T2)** (2026-12-21): `src/tube/watchtower.ts` holds each channel's close (a complete swap, both signatures) per creator account and submits it before expiry; key servers upload through `channels.watchtower` and pay its fee from the purse, and recover their outputs from the mint on restart (`test/channel-guard.test.ts`).
- ✅ **Review of the channels** (2026-12-21): proof-count caps, cheap rejection of hostile opens, canonical C, keyset expiry, the inverse scan, signature counts, crash windows (`test/spilman-review.test.ts`). The review found that a payer can block the close in the draft's ordinary mode: now detected (checks at the mint, `blocked` channels refused, `closeAbove`), not fixed; the fix is the rerandomized mode.
- ✅ **Rerandomized channels: the blocked close fixed (E5)** (2026-12-21): the draft's rerandomized commitment mode (`commitment_mode: "rerandomized"`, TLV 26) on the NUT-03 PR #463 extension (SatsAndSports/nuts 1d528eb): the tagged authorization digest, `rerandomize: true` closes, `t(R)` and unblinding with `r + t`, recovery by the `R` NUT-07 reports (`src/lib/spilman/rerandomize.ts`). All the rerandomized vectors pass (the skipped one included) and all of #463's (`test/nut03-rerandomized-vectors.test.ts`). Against Nutshell PR #1220 (b7e5bf0, `npm run mint:build:rr` / `mint:start:rr`, port 3341) the attack no longer blocks the close and the creator gets its full balance; the same attack on an ordinary channel there still does (`test/spilman-rerandomized.test.ts`, which also covers a watchtower close and recovery, and a refund). Payers pick the mode when the mint advertises it and the offer accepts it (`commitmentMode`); receivers can require it (`requireRerandomized`); the output check and `closeAbove` apply to ordinary channels (`capRerandomized` to extend the cap). **Note:** the demo's 0.22.1 mints lack the extension, so its channels stay ordinary (and exposed) until Nutshell ships it. The draft's claim stays a failing `todo` test for ordinary mode.
- ✅ **A working market** (docs/MARKET.md):
  - supply-curve storage prices, demand-priced seeding, and binding quotes in answer to requests for bids (Nostr kinds 20067/20068);
  - a host ledger from checks, with an empirical-Bayes prior and trusted attestations (kind 30067);
  - moving a piece to a clearly cheaper host by expected cost.

  Tests: `test/market.test.ts`. Simulation: `scripts/market-sim.ts`; `scripts/swarm-sim.ts --price-ceiling`.
- ✅ **Adaptive bitrate (M1):**
  - renditions with shared keys, a master playlist, quality selection, and seeders that copy every level;
  - `test/renditions.test.ts`, `scripts/abr-smoke.ts`.
- ✅ **Backup endowments (D10)** (2026-12-21, docs/BACKUPS.md "Endowments"):
  - each host's pay for N periods locked up front: NUT-11 P2PK, main path any k of n auditors, locktime at the period's end plus grace, refund to the host, `SIG_ALL` (`src/lib/endowment.ts`);
  - hosts take the payments (`POST /storage/<sha>/endow`), keep the piece while paid, and claim each period after its locktime (`src/tube/storage.ts`);
  - auditors (`src/tube/endowment.ts`, `npm run tube:auditor`) check every host with the backup agent's chunk check, co-sign a move only after their own checks, and the lead repairs onto a new host and moves the failed host's remaining pay; `npm run tube:backup -- --endow N --auditors …`;
  - NUT-11 checked on Nutshell 0.22.1: the main path stays open after the locktime; `n_sigs` binds only the main path (`n_sigs_refund` the refund path); SIG_INPUTS signatures work with any outputs, hence SIG_ALL;
  - cost against the calculator (`endowmentCost`): no interest, fixed amounts, a fee per claim; 10 years monthly locks about 2.2× the one-time price.

  Tests: `test/endowment.test.ts` (live mint: paid with every auditor gone, no early claim, a 2-of-3 move, one auditor can't, signatures bind outputs, forged outputs refused, the locktime race), `test/endowment-backup.test.ts` (a cheat caught and replaced with one auditor gone).
  **Not built:** separate auditor sets per piece, replacing an auditor, several mints, moving healthy hosts to cheaper ones, auditors publishing new piece locations, P2BK blinded keys.
- ✅ **A wallet outside the page (V5)** (docs/WALLET.md):
  - its own origin, with a 12-word backup;
  - allowances by popup, with a daily limit per site;
  - sites return their change.

  Tests: `test/vault.test.ts`, `scripts/vault-smoke.ts`.
- ✅ **Spam and fake demand (D2, D8)** (2026-12-21; TUBE.md "Spam and fake demand", SEEDING.md "Fake demand"):
  - NIP-13 proof of work on comments (20 bits) and wanted notes (18), chosen from measurements in Node and Brave (`scripts/pow-bench.ts`);
  - relays enforce a minimum per kind, with the committed target, and advertise it in NIP-11; sites set it in their policy and exempt their follows and creators on their own videos;
  - the app mines in Web Workers (main-thread slices as a fallback) with progress, and hides comments without work unless it trusts the author;
  - seeders weigh notes by work and keep copies only on sales; unsold copies raise a video's threshold.

  Tests: `test/antispam.test.ts`, `test/fake-demand.test.ts` (failed first against the old seeder); `scripts/swarm-sim.ts --fake`.
  **Note:** the miner is nostr-tools' loop with a precomputed SHA-256 prefix, 3.5× faster than `minePow`; its output is checked with nostr-tools. Found while simulating: probation must start when a copy completes, or slow copies count as unsold. Not built: paid comments (NIP-61 nutzaps), follows of follows, relay rate limits.

## Phase 11: Resilience of money and identity ✅ COMPLETED (2026-12-21)
- ✅ **Money at several mints (P6)** (docs/WALLET.md):
  - key servers accept several mints (`mints`), keep one purse per mint (`src/lib/mint-purse.ts`) and report per-mint balances; channels open at the payer's mint (`/channel/info?mint=`);
  - viewers keep a wallet per mint (`MultiMintWallet`, `src/lib/multi-mint.ts`) and pay at a mint the creator accepts, preferred or fullest; ppk·tube shows and manages them when a site lists several mints;
  - a cap per mint (`maxPerMint`): refuse there, or move the excess;
  - moves are NUT-05 melt into NUT-04 mint, recorded step by step and resumed after a crash; a payment in flight is held aside, not lost;
  - `npm run tube:demo -- --extra-mints http://127.0.0.1:3339` (off by default).

  Tests: `test/multi-mint.test.ts`, against two independent local mints.
- ✅ **One secret per creator, and recovery (D5)** (docs/TUBE.md):
  - 12 words → the Nostr key (NIP-06); the lock key and manifest key derived from it (HKDF); the lock key announced in NIP-61 `kind:10019`;
  - recovery by the open NIP-D8 draft (PR #2114): a cold recovery key committed at creation (`kind:260`) names a successor (`kind:261`), and `npm run tube:rotate` re-announces under the new key;
  - the app and site relays follow the chain (`src/tube/identity.ts`, `src/web/tube/resilience.ts`); conflicting commitments make it contested, and clients pin on first use.

  Tests: `test/identity.test.ts`.
- **Finding:** two FakeWallet mints cannot pay each other. Each marks its own invoices paid and "pays" any invoice without contacting anyone, so the moves are tested for protocol and bookkeeping, not for value crossing mints.
- **Finding:** no Nostr key-rotation NIP is merged (checked 2026-12-21). NIP-D8 is the open draft that keeps the identity key as the identifier.
- **Deviation:** no OpenTimestamps. Conflicts are contested instead of ordered, and pins are trust on first use.

## Phase 12: Discovery without surveillance (D3) ✅ COMPLETED (2026-12-21)
Goal: recommendations, curators and search with no server learning a viewer's history or interests (docs/TUBE.md, "Discovery without surveillance").
- ✅ **Recommendations on the device** (`src/tube/discovery.ts`, `#/foryou`): subscriptions, followed lists, an opt-in local history and their tags; popularity only from seeders and lists with proof of work; reasons on each card. The requests are fixed: the same for every viewer.
- ✅ **Curators** (`src/tube/curation.ts`, `src/tube/curator.ts`, `#/lists`, `npm run tube:curate`): NIP-51 video curation sets (kind 30005) with `a` tags; follow locally; publish your own from the app with a lists-only key; the demo publishes two curators. Curators earn the creator-allowed commission through `X-PPK-Referrer` if the viewer opts in.
- ✅ **Search on the device** (`src/tube/search-index.ts`): the default; NIP-50 to relays only on request or by setting.
- ✅ **Commission totals by epoch** (`referralEpochSec`, an hour by default; 20 s in the demo): a referrer can't time viewings by polling.
- ✅ **Subscriptions page** asks for every video and filters locally (it used to ask relays for the followed creators).
- ✅ Local state (`src/web/tube/local-state.ts`): history off by default, 200 entries, 90 days, "Forget my history"; search and curator crediting off by default.

  Tests: `test/discovery.test.ts`, `test/sites.test.ts` (epochs); `scripts/discovery-privacy-check.ts` (the real app's frames, in a browser, against its own relay).
  **Decision:** history is off by default, following the project's rule that defaults stay the most private; recommendations still work from subscriptions, lists and public popularity. **Still open:** the watch page tells relays which video was opened (its comments, offers and release terms); "ask for everything" does not scale; no in-app commission claim for lists published from the browser.

## Phase 13: Network privacy with Oblivious HTTP (V1, D9) ✅ COMPLETED (2026-12-21)
- ✅ **Library chosen:** ohttp-ts 1.0.0 (RFC 9458, Binary HTTP RFC 9292, chunked OHTTP draft; tested against the RFC's and ohttp-js's vectors; actively maintained) over panva's hpke 1.1.10 (RFC 9180 on WebCrypto, no dependencies; about 945,000 downloads a month). No install scripts. Rejected: ohttp-js (last release 2023, pinned old noble versions) and hand-rolled HPKE.
- ✅ **Gateways** (`src/lib/ohttp-gateway.ts`) on key servers, Blossom mirrors, seeders and release agents (`ohttp`, default on; the key kept beside each server's state), forwarding to the server itself over loopback; a standalone gateway for the mint (`src/cli/ohttp-gateway.ts`), which must be the mint operator's.
- ✅ **Relay** (`src/lib/ohttp-relay.ts`, `src/cli/ohttp-relay.ts`): forwards encapsulated bytes and nothing else, serves gateways' key configurations from a shared cache, keeps no logs, and reports totals at `/stats`. The demo runs it as its own process on :7501, standing for an independent operator (`--no-ohttp` turns it off).
- ✅ **Client** (`src/lib/ohttp.ts`, `src/web/network-privacy.ts`): wraps the page's `fetch`, so key purchases, segments, channels, the mint (cashu-ts) and release agents all go through the relay; settings Required (default), Preferred, Off. The vault does the same. `app.ts` gained one setup call and one panel.
- ✅ **Measured** (`scripts/bench-ohttp.ts`, PERFORMANCE.md): +59–74 ms on the first frame at 50 ms latency, +2–8 ms per request, relay 4 ms of CPU per MB. **Decision:** OHTTP on by default.
- ✅ **What is left, measured:** the relay can identify videos from padded sizes (`scripts/size-fingerprint.ts`: cheap padding doesn't help); batching keys blurs the key server's timing view (`--paced --batch 3`), not made default.
- ✅ Tests: `test/ohttp.test.ts` (what the gateway and the server receive; what the relay handles; open-proxy refusal, key rotation, Required/Preferred; end to end on the test mint).
**Not built (each would need asking first):** a second hop, so the relay doesn't learn which key server; Nostr subscriptions through the relay; spreading one viewing over several relays, or cover traffic, against size fingerprinting. (Thumbnails go through the relay since 3fbd904; gateway keys are pinned since the next step.)

### Phase 13b: Authenticated gateway keys ✅ COMPLETED (2026-12-21)
- ✅ **Fail first** (`test/ohttp-keys.test.ts`): a relay that serves its own key configuration, decrypts, re-encrypts to the real gateway and passes the answer back. Against the code before this step it read every key purchase in clear, ecash token included, through `installOhttp` and through `OhttpClient`.
- ✅ **Pins** (`src/lib/ohttp.ts`): `["ohttp", origin, key config (RFC 9458 §3.1, base64url), expiry]` tags in records the viewer already verifies: the creator's video event (key server, mirrors), server list (kind 10063) and release terms (release agents); a seeder's offer and storage offer; the site's `config.json` (its mirrors, the mint's gateway). A record pins only servers it names; at most 3 keys per server; the site's pins first, then the watched creator's, else only keys all signers agree on. The app takes them from every verified Nostr event (`RelayPool.onVerified`, one line in `app.ts`) and focuses the watched creator (one more line).
- ✅ **Required sends nothing** to a server with no pinned key, not even a key fetch. Preferred uses the relay's key, labelled unauthenticated.
- ✅ **Rotation** (`src/lib/ohttp-gateway.ts`): keys valid 90 days, successor 30 days before; `rotateGatewayKey` / `ohttp-gateway --rotate` keeps old keys 7 days; gateways serve all current keys with their expiry; `refreshOhttpPins` re-signs a creator's records (the demo runs it at every start, which also upgrades records from before this step).
- ✅ **Consistency** (RFC 9540 §7.1; draft-ietf-privacypass-key-consistency §4.2.2 and -consistency-mirror §5.2, both expired): each pinned key is checked against the relay's shared cache alongside the first request; a gateway serving another key or more than 3 is refused for the session.
- ✅ **Measured** (`scripts/bench-ohttp.ts --only direct,fetched,pinned,pinned-first`, PERFORMANCE.md): at 50 ms latency the first key comes 8–16 ms after direct (it was 63–68 ms): the first-contact key fetch is gone. Waiting for the consistency check would cost it back (60–70 ms).
**Decision:** pinned keys only under Required. The consistency check runs before the first request to each gateway (`check: 'first'`, changed 2026-12-22, privacy first): a key served to one viewer alone is refused before anything is sent with it, at about one round trip on first contact.

## Phase 14: Real conditions: Lightning, mint capacity, networks, audit packet ✅ COMPLETED (2026-12-21)
- ✅ **Mints on real (test) Lightning** (docs/REGTEST.md):
  - `npm run regtest:up` / `regtest:down`: bitcoind, two LND nodes with a channel, a Nutshell mint on each. Images pinned by digest; everything bound to 127.0.0.1.
  - `test/regtest.test.ts`: value leaves mint A and arrives at mint B, and the channel balances move by exactly the amount; refused payments; payments hung in flight across a restart; a key server's hung move.
  - The existing channel and key-server tests pass unchanged against a regtest mint (`test/lib/regtest-payer.ts`).
- ✅ **Two bugs FakeWallet hid, fixed:**
  - a hung melt blocked the purse's lock;
  - a pending melt's change was lost after a crash.

  Melts now run outside the lock, the key server settles moves every 30 s, and a move records its change outputs' exact NUT-13 counters.
- ✅ **Mint capacity** (docs/PERFORMANCE.md, `scripts/bench-mint.ts`): one Nutshell process on SQLite serves about 200 concurrent viewers in `online` mode, or about 5,000 with channels (a channel per creator; about 1,700 with the app's channels per viewing of at most 16 keys, Phase 15). It is CPU-bound, and above about 100 swaps/s SQLite lock errors appear.
- ✅ **Real network conditions** (docs/PERFORMANCE.md, `scripts/bench-network.ts`): kernel netem (latency, rate, loss) in an unprivileged network namespace. The single-video player now has every quality level, as ppk·tube has.
- ✅ **Security review packet** (docs/SECURITY_REVIEW.md). Three of its observations were confirmed and fixed:
  - a proof listed twice in one locked payment counted twice;
  - locked proofs without a locktime could be replayed once their record expired;
  - a move's crash recovery could re-add outputs the purse had handed out.

## Phase 15: Leftover channels (V2) ✅ COMPLETED (2026-12-22)
The user's choice among the measured options (docs/CHANNELS.md, "Leftover channels"): smaller channels, and the rest given to the creator when the tab closes. The default payment mode stays `online`.
- ✅ **Measured first** (`scripts/bench-channel-size.ts`): full 64-key viewings in channel mode at 16, 32 and 64 keys per channel, through OHTTP, against a mint 150–300 ms away, with a player keeping 8 s buffered: no rebuffering at any size (the slowest key, one opening a channel, under 0.5 s); 4 + 26 mint requests per viewing at 16 against 1 + 14 at 64. **Chosen: 16** (`CHANNEL_SEGMENTS`).
- ✅ **Fail first:** `test/linkability.test.ts` (two viewings cut short and given away, then a later visit: no link for any observer, the same as a finished per-viewing channel; the key server closes each at full capacity; the device keeps nothing of them) and `test/channel-giveaway.test.ts` (at most 16 keys per channel; the give-away encapsulated for the OHTTP relay in advance and sent in one synchronous call with keepalive and no credentials). Both failed on the code before.
- ✅ **Built:** `src/web/give-away.ts` (made ready after each payment, sent at `pagehide` and Chromium's `freeze`, the channel forgotten), `OhttpClient.prepare` and `installOhttp`'s `prepare` (routed as `fetch` routes), `ChannelPayer.giveAwayRequest` / `forget`, and the receiver taking a final balance above the latest as a payment before closing. "Close all" stays for channels the give-away did not reach, and says it links them; the channel-mode label says a closed tab gives up to 16 keys' worth to the creator.
- **Not built:** giving away on `visibilitychange` (a tab switch would give away a viewing that goes on; the user accepted `freeze` only).
- ✅ **Follow-ups (2026-12-22), fail first** (`test/channel-giveaway.test.ts`, `test/linkability.test.ts`):
  - **Commission on given-away money:** the key server records each channel's referring site and percent from its first paid key, and credits that percent of anything a close keeps beyond the keys sold. The site is now an observer in the linkability model: no link.
  - **Two copies** of each give-away (separate encapsulations; the key server closes and credits once). Measured with a lossy relay in Brave (`scripts/giveaway-smoke.ts --trials 50`): at 30% loss, 50 of 50 arrived with two copies, 45 of 50 with one.
  - **Opt-in "Check later that money left in a closed tab reached the creator"** (off by default): the record is kept and checked at the mint alone, one channel at a time, at random moments after its lifetime; change from a lost give-away comes back. Links each such viewing to its check for the mint and for the key server and mint together; never two viewings to each other; looks the same as the default while watching.
  - **Not offered:** a viewer-chosen channel size (it would set the viewer apart in every funding).

## Research: distributed, paid search (D3) ✅ COMPLETED (2026-12-22)
Goal: search a whole catalogue through nodes paid to host an index, without anyone learning more about the searcher than on-device search reveals ([DISTRIBUTED_SEARCH.md](../DISTRIBUTED_SEARCH.md)). Branch `dindex`; nothing in the app changes.
- ✅ Sharded index with Merkle proofs and a signed commitment (kind 30069); paid search nodes (kind 10069, a fresh token per request, redeemed before answering); a funder paying for storage after chunk checks; a client with `full`, `bucket` and `query` modes that checks every answer.
- ✅ Nodes relay for each other (OHTTP); routes never pair one operator's relay and node; nodes pay relays a share of what they carry, in hourly channel batches.
- ✅ Measured at 10k, 100k and 1M synthetic videos; collusion and timing measured; PIR evaluated (ChalametPIR, YPIR+SP, Respire).
- **Finding:** only `full` reveals nothing more than on-device search. `bucket` reveals the words (the node works them out from the shards). `query` reveals the words to the node, and how common they are to the relay.
- **Deviation:** no in-app PIR prototype; a Rust harness at the index's shapes instead.
- ✅ **Follow-up (2026-12-23, branch `search`):** `bucket` dropped as an offered mode (kept as the measured record); `full` made append-only, so a viewer updates by fetching only the packs added (2.7 MB after 1% new videos at 100k); `query` answers made one size (256 KiB) from fixed-size proven pieces, and held to a fixed time, so the relay no longer learns how common the words were. Each with a fail-first test.
- ✅ **December review fixes (2026-12-24, branch `search`):** the client accepts only the one right `query` answer (it fills it again over what was sent), so a node can refuse but not choose what to leave out; a search whose headers do not fit is one checked lookup, not one per node; the hold starts after payment; at most 100 results asked; numbers in answers must be safe integers; requests padded by bytes; nothing sent that a node refuses, and refusals padded and held; words over 100 letters indexed by their prefixes only. Fail-first: `test/review-dec-search.test.ts` and `test/dsearch-answer.test.ts`.
- ✅ **December review, second round (2026-12-24, branch `search`):** a false `over` is caught (each term shard's largest header is in the manifest; when `over` is not certain from it, a second node is asked); a node that keeps a payment and refuses is flagged; every lookup body is one size (20 KiB); payment refusals padded and held; one video adds at most 4,096 terms. Fail-first: `test/review-dec2-search.test.ts` and `test/dsearch-answer.test.ts`.

## Phase 16: Amounts and denominations (V2 review items 4 and 5) ✅ COMPLETED (2026-12-22)
What payment amounts and coin denominations show the mint and the key server, in `online` and channel mode (docs/CHANNELS.md, "Amounts and denominations"). The default payment mode stays `online`.
- ✅ **Model first, fail first** (`test/linkability-model.ts`, `test/linkability.test.ts`): the model records every mint request's amounts; (a) predicts what the mint sees of a viewing (checked against recorded viewings, both modes, every ending, plain and rerandomized) and counts anonymity sets over a synthetic catalogue of 10,000 videos; (b) follows proofs by amount in a crowd of 16 wallets; (c) a wallet short of a channel, a wallet holding one large proof. Failed on the code before: a channel sized by the rest of the video narrowed 93.6% of viewings that ended early more than `online`; halving opened a 4-key channel for a 10-sat wallet; a 4,096-sat wallet was followed to 2 activities in both modes.
- ✅ **Every channel 16 keys at the price** (`channelCapacity`), seeders' too: grouped by viewing, channel mode now shows no more than `online` in every ending; a channel given away shows no more request by request either. Cost: a closed tab gives 8.0 keys on average instead of 7.0 (10.5 instead of 4.6 on videos under 16 segments); one more swap on a viewing to the end of a video whose length is not a multiple of 16.
- ✅ **No halving** (`ShortOfFunds`, checked before any request to the key server): a wallet short of a channel pays per key, as an `online` viewer does. Cost: `online`'s mint load for that viewing; no paid seeder for it.
- ✅ **Standard amounts** (`standardDenominations`, top-ups and tokens received in proofs of at most 64 sat) and **one proof per funding** (`inputsFor`): the 4,096-sat wallet is followed to 17 activities, no wallet of the crowd is linked (16-key channels alone had linked one by the pieces of its top-up's odd amount), and in channel mode 17 viewers show 2 distinct sequences of amounts instead of 5. Cost: about one output per 64 sat at top-up; moving the whole balance out pays about 0.1 sat per proof.
- **Open** (a `todo` test): request by request, a channel closed below its capacity shows the keys bought on it (paying up, or a later sweep by the key server, reduce it at a cost, measured; a mint hiding amounts would end it). In `online`, a viewing's sequence of swaps reflects the wallet's small proofs (weak).
- **Note:** the crowd scenarios of (b) and (c), and the catalogue, run on the plain mint only (a rerandomized close moves the same amounts); the short-wallet test and the recorded viewings run on both.

## Later / open
- The channel draft's V3 extension (MuSig2 cooperative close).
- Watchtower: close expiring channels for offline creators (separate channel and payout keys first).
- Key-release agents holding key shares (k-of-k XOR), each paid per share.
- Backups: spreading pieces by operator, network or region; endowments over several mints with separate auditor sets per piece.
- Commission escrow or atomic splits, so a site need not trust the creator's key server to pay what it owes.
- Paying mirrors per byte with the same 402 flow; pay-to-comment against spam (NIP-61 nutzaps).
- Discovery at scale: coarse requests that many viewers share (tag or time buckets); per-video data on the watch page without telling relays which video.
- OpenTimestamps (NIP-03) on key-rotation events, so conflicting commitments can be ordered.
- Federated mints; Nutshell on PostgreSQL with several workers (mint capacity past one core).
- ⏳ A threshold key-release committee, so the creator doesn't need to stay online.
- ⏳ A ZK eligibility proof (age) via Longfellow ZK or Self.
- ⏳ Manifest discovery and distribution over Nostr; segment distribution over BitTorrent or IPFS.
- ⏳ ZK contingent payment: a SNARK proving that the released secret decrypts the segment.

## Phase 15: Backup repairs ✅ COMPLETED (2026-12-25)
- ✅ The agent: looks daily, tries a miss again within the hour, time and size limits, holds hosts to their price, restores chunk by chunk, keeps the creator's own copy.
- ✅ Unique pieces (a key each), and a record on the relays only the creator can read.
- ✅ Optional checkers for a creator who is away, with pay locked to each host.
- ✅ Tests: ten attacks of `test/backup-attacks.test.ts` now fail; `test/checker.test.ts`, `test/unique-pieces.test.ts`.
- ✅ Endowment auditors: records signed by the creator, and a silent host loses its pay only after auditors have seen a long silence themselves.
- **Left:** piece keys at release agents, rarer payments by default, pieces spread by network.

## Phase 16: Lost downloads, and the open tests ✅ COMPLETED (2026-12-25)
- ✅ A paid segment whose answer is lost is asked for again with the same token (SEEDING.md, "Asking again").
- ✅ Junk uploads neither fill a storage host nor move its price.
- ✅ A key paid on an open channel no longer waits for a slow mint to collect another channel's change (`ChannelPayer.collectAside`).
- ✅ Wallet: finished operations are noted in IndexedDB, so a tab with an old copy of storage cannot take one back again (audit B4, F3); "Restore from words" drops what the mint shows spent (I1).
- **Still `todo`, on purpose:** H2 (two devices with the same words: nothing tells whose proofs are whose, and choosing could lose money); a tab closed while its channel closes loses the change (keeping it would link viewings); a channel's close shows the mint something of how much was watched; two flaws of the Spilman channel draft itself (NUTs PR #463).

## Phase 17: Security review of the whole project ✅ COMPLETED (2026-12-25)
- ✅ 23 findings by an independent AI reviewer, each reproduced or read here, fixed but for part of M8 (docs/REVIEW-55-2026-12-25.md).
- **Left:** its "Still open" list; a human audit before real money.

## Phase 18: Limiting what fake seeders cost ✅ COMPLETED (2026-12-25)
- ✅ Channel payments follow the token rules: wrong or stopped bytes are paid once (one fake was paid for every segment before).
- ✅ A device-only record of seeders: those that served come first, fakes are refused for a while, four losses a day at most (SEEDING.md, "Fake seeders").
- ✅ Ctrl-C ends a live stream properly on a busy computer (npm scripts start node directly).

## Phase 19: Retainers (2026-12-25)
- ✅ Delivery tickets, signed blind, one for each key sold; capacity bought ahead; the creator's signed list and chained records (docs/RETAINERS.md).
- ✅ An agent that finds, tests, pays, endorses, renews and drops seeders by the creator's policy; the video page and the demo (`--retain`).
- ✅ Seeders for brand-new videos, chosen for their work on the creator's others.
- ✅ Loyalty bonus for a long good run.
- ✅ Retained seeders for live streams.
- ✅ A hostile review (40 findings, all fixed, 2026-12-26): tickets made out to one seeder, orders checked before payment, an agent that believes less.
- ✅ Two more reviews (2026-12-26), one of everything built lately and a third of the retainers: 60 findings, fixed with a test each that failed before. The worst were older than the retainers: one locked payment could buy many keys, a site sponsor's daily limit could be passed, release agents took shares from anyone.
- **Note:** most of the third review's findings showed only when the agent is left alone for days: budgets outgrown, outages held against seeders, silence when it could do nothing.
- **Left:** storage hosts; time stamps for the records; records that outgrow a relay's limit.
