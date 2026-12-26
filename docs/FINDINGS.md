# Findings

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


All numbers come from local runs on 2026-12-21:
- two Nutshell 0.22.1 test mints in Docker, both with a fake Lightning backend: one with default fees, one with `MINT_INPUT_FEE_PPK=0`;
- a 60-second test clip split into 15 segments of 4 s each, priced at 1 sat per key.

Reproduce with `npx tsx scripts/measure.ts http://127.0.0.1:3338 http://127.0.0.1:3339`.

## 1. The core flow works with standard parts

The viewer did everything except selling keys:
- fetched encrypted segments from an untrusted mirror;
- bought each AES key with a fresh, unlinkable ecash token over HTTP 402 (Cashu NUT-24);
- decrypted and verified every segment locally.

The output is ordinary H.264/AAC MPEG-TS, and the playlist is ordinary HLS. The key server never received anything that identifies the viewer.

The automated tests cover the protocol's defences:

| Attack | Result |
|---|---|
| Replayed or double-spent token | Rejected (400), because the key server redeems at the mint before releasing the key |
| Underpayment | Rejected (400); the viewer reclaims the unspent token |
| Mirror serves tampered ciphertext | Detected against the signed manifest **before paying** |
| Creator sells a wrong key | Detected with the plaintext hash; the viewer stops after losing **one segment's price** |
| Manifest altered (price, key server, hashes) | Signature check fails. Signing uses canonical JSON, so nested fields are covered too |
| Viewer overspending | A hard budget cap stops playback |

## 2. Mint fees dominate micropayments

| Mint | Viewer cost per 1-sat key | Creator net | Lost to fees |
|---|---|---|---|
| Default Nutshell (`input_fee_ppk = 100`) | **2.67 sat** | 1 sat | 62% |
| `input_fee_ppk = 0` | **1.00 sat** | 1 sat | 0% |

Why:
- The fee is 0.1 sat per input proof, but it is rounded **up to a whole sat for each swap**.
- Each segment needs two swaps: the viewer splits off the payment, then the creator redeems it. With `includeFees`, the viewer also prepays the creator's redemption fee.
- At micropayment sizes, those round-ups cost more than the content.

**What it means:** pricing in microcents needs either:
- fee-free or sub-sat-fee mints, or
- **fewer swaps per payment**: pre-split denominations, payments handed over without a mint round trip, and batched redemption by the creator (Phase 2).

The rounding unit is also too coarse. A 1-sat minimum per swap is far above "microcents" at any plausible bitcoin price. A millisat or other sub-sat unit needs mint support.

### Fix: prepaid locked proofs (Phase 2), measured

The viewer locks the whole clip's payment to the creator's key in **one** swap. It hands over one proof per segment with no mint call. The key server accepts each proof offline and redeems them all in **one** batch.

| 15 segments, 1 sat each | Mode | Viewer cost / key | Mint fees | Mint swaps (viewer + creator) | p50 latency / segment |
|---|---|---|---|---|---|
| Default fees (100 ppk) | online (baseline) | 2.67 sat | 25 sat | 15 + 15 | 62 ms |
| Default fees (100 ppk) | **locked batch** | **1.07 sat** | **3 sat** | **1 + 1** | **8 ms** |
| No fees | online (baseline) | 1.00 sat | 0 | 15 + 15 | 49 ms |
| No fees | **locked batch** | **1.00 sat** | 0 | **1 + 1** | **8 ms** |

Batching cuts fees by 88%, the number of mint operations by 93%, and segment latency by 85% (nothing waits on the mint).

The key server accepts a locked proof offline only if all of the following hold. Each rule has a test in `test/locked.test.ts`:
- the mint's signature checks out (a NUT-12 DLEQ proof is required, so forged or unproven proofs are rejected);
- the proof is P2PK-locked to the creator **alone**, so a lock that another key could also spend is rejected;
- the viewer's refund locktime is at least 10 minutes away, so the viewer can't claw the payment back before the batch is redeemed;
- the proof hasn't been presented before. Replays are caught by a local list of used secrets.

Caveats:
- That list of used secrets lives in memory. A key-server restart before a flush would let one proof buy two keys. Production needs it on disk.
- The batch must be redeemed before the refund locktime. If the mint is unreachable for that whole window, the viewer could reclaim the proofs.
- Prepaying ties up the viewer's funds until the refund locktime passes for any proofs left unused.

## 3. Redeeming every payment at the mint doesn't scale

Nutshell's default rate limit is **20 transactions per minute per IP**. With 4 s segments, one viewer causes 15 redemptions a minute at the creator's key server. With default settings, a creator could therefore not even serve **one viewer** for long before hitting HTTP 429 (each further try, also a refused one, starts the minute anew). We had to switch the limit off (`MINT_RATE_LIMIT=FALSE`) to take the measurements.

Two ways around it:
- Accept tokens **P2PK-locked to the creator**. Only the creator can spend them, so the creator can verify them offline (DLEQ proof + lock + a local list of spent secrets) and redeem them in batches. **Implemented in Phase 2:** mint operations fell from 2 per segment to 2 per batch.
- Run the key server next to a cooperating mint.

## 4. Latency is not a problem

| Mint | p50 per segment | p90 per segment |
|---|---|---|
| Default fees | 73 ms | 96 ms |
| No fees | 57 ms | 84 ms |

These times include fetching the segment, the 402 challenge, a mint swap for the viewer, a mint swap for the creator, decryption and verification. All of it ran on localhost. With real network round trips this would be a few hundred milliseconds per segment, against 4 s of playback. Buying the next key while the current segment plays would hide it completely.

## 5. Privacy as built

- **Key server:** learns which segment of which content was bought, and when. It does not learn who bought it: the ecash is a bearer token, and the mint's blind signatures stop it linking the top-up to the spend. In ppk·tube the IP address is hidden too: requests go through an Oblivious HTTP relay (TUBE.md, "Network privacy").
- **Mirror:** sees who downloads the encrypted blobs, but can't read them.
- **Mint:** sees swaps but can't link them to the viewer. It does custody the funds.
- **Linkability:** all segments of one viewing are linked to each other, by timing and by key-server session. That is inherent to streaming.

## 6. An atomic key-for-payment exchange works on Cashu today (Phase 3)

`src/experiments/htlc-fair-exchange.ts` (tested in `test/htlc.test.ts`) swaps a key for a payment using Cashu NUT-14 hash-locks:

1. The seller picks a secret *r* and publishes `h = sha256(r)`. It sends the buyer, privately, the segment key wrapped with a value derived from *r*.
2. The buyer locks the payment to **`h` AND the seller's public key**, refundable to the buyer after a locktime.
3. The seller can only redeem by revealing *r* to the mint.
4. **The buyer reads *r* back from the mint's proof state** (the NUT-07 witness) and unwraps the key. This works even if the seller goes silent after being paid.

Verified behaviour:
- A thief who learns *r* can't redeem without the seller's signature (mint error: "no signatures in proof").
- A wrong secret is rejected ("HTLC preimage does not match").
- If the seller never redeems, the buyer can't reclaim before the locktime, but can after.

This is the closest working version of "the key is locked; whoever pays and has the right data unlocks it, with no trusted server". The mint enforces the exchange and learns *r*, but it never sees the wrapped key, so it can't decrypt anything.

What's missing for full fair exchange: proof, **before paying**, that the wrapped key is correct. That is a zero-knowledge contingent payment. It needs a SNARK showing that `sha256(r) = h` and that the unwrapped key decrypts the segment to the hash in the signed manifest. Until then, the plaintext hash in the manifest still limits the buyer's loss to one segment.

## 7. The browser player matches the command-line results

Checked headless in Brave (`scripts/browser-smoke.ts`):
- **20 s clip, paying per segment:** 5 keys, 5 sat to the creator, 13 sat in total.
- **60 s clip, prepaid locked batch:** 15 keys, 15 sat to the creator, 16 sat in total.
- **Budget of 2:** playback stops before the third payment.

Each key is verified within about 15 ms once prepaid. A standard HLS player only needed a custom loader: the video formats, the encryption and the playlist are all unchanged.

Paying as you watch needs a small buffer. hls.js normally buffers about 30 s ahead, which would mean paying for segments the viewer may never watch. The player caps the buffer at about 8 s and buys nothing until play is pressed.

**A bug the visible-window run found:** with real playback timing, hls.js sometimes cancels a key request while the key is still being bought. hls.js only asks again once the loader reports the cancellation (`onAbort`). The custom loader didn't report it, so playback froze after the first segment, having paid for a key hls.js never used. The loader now reports cancellations. A purchase already under way still completes and its key is cached, so the retry gets the key straight away without paying again. Verified in a visible Brave window: paid-to-creator equals keys bought in every run. To trace the loader in the browser console, set `localStorage.ppkDebug = "1"`.

## 8. Publishing and discovery need no platform (Phase 5)

The ppk·tube demo announces videos on Nostr relays and stores them on Blossom mirrors; see [TUBE.md](TUBE.md).

- **Censorship by one relay or one mirror fails, provided the viewer uses more than one.** In the demo, Relay B refuses Rosa Quill and Mirror A answers 451 for her content, yet her videos are listed ("on 1 of 2 relays") and play to the end, served by Mirror B with every segment hash-checked. Only a viewer who uses Relay B alone loses her.
- **One signature covers everything.** The video event pins the manifest by hash, and the manifest pins every segment by hash. A relay can withhold events but not forge them, and a mirror can refuse bytes but not alter them.
- **Discovery is weaker than a platform's.** There are no global view counts or trending lists, and search depends on each relay supporting it. Recommendations would have to come from curators that viewers choose.
- **The economics are unchanged.** A 20-second video paid per segment cost 5 sat to the creator and 14 sat in total, and nobody pays the mirrors yet.

## 9. Curated sites can sit on the open network (Phase 6)

See [TUBE.md](TUBE.md#sites-curation-sponsorship-and-commission).

- **A site's own relay is enough for curation.** Creators announce to it and get an immediate, explained answer. GameHub refused 8 of 11 announcements (off-topic, or #politics) and Calm Corner refused everything from creators it hadn't invited. The refused videos stayed available on Commons.
- **Ad-supported viewing works without the viewer paying or trusting the site.** On GameHub a viewer with an empty wallet watched a 24-second video. GameHub paid Pete 12 sat, and every key the site provided was checked against Pete's signed manifest.
- **Per-video commission needs both sides, and the key server enforces the creator's side.** A site that asked for 50% was credited the creator's 10%. A site the creator hadn't listed was credited nothing. Only the site's own key could claim the payout, which arrived locked to the site's payout key with fees paid by the creator.
- **The costs and gaps:**
  - In per-segment mode GameHub's wallet went down by about 24 sat to pay 12 sat, because of mint fees.
  - A 10% cut of 2-sat segments is 0.2 sat each, so commission has to accumulate before it can be paid.
  - Nothing stops a sponsoring site from reusing keys across viewers.

## 10. Payment channels remove the mint from the per-key path (Phase 7)

See [CHANNELS.md](CHANNELS.md) for the design and [GAPS.md](GAPS.md) for the other known gaps.

- **Mint operations per hour of viewing fell from 1,800 to 3.** The viewer locks funds once and signs a higher balance for each key. The key server checks the signature without asking the mint. Closing is one swap, plus a sweep by each side.
- **Microcent prices work.** On a Nutshell mint with a millisat keyset, 900 keys at 10 msat (about $0.00001 each) cost the viewer 9,003 msat, and the creator netted 9,000. Locked batches can't charge 10 msat at all, because ecash denominations are powers of two.
- **The fee is per channel, not per key.** It was 3 units for an hour of viewing, on a mint charging 100 ppk per proof. In the browser, GameHub's sponsored viewing stopped costing it double.
- **Each key is faster:** 5 ms p50 locally, against 72 ms paying with a token and 8 ms with a locked batch.
- **The creator is never needed to get change back.** The viewer recovered its change from the mint (NUT-09) after the creator closed and vanished. It took everything back after expiry when the creator never closed. Tests cover both.
- **At a billion viewers:** about 1 million mint swaps per second at peak instead of 62 million. Signature checks need about 900 cores worldwide with a native secp256k1 library (29 µs each, measured), or about 25,000 in JavaScript (0.79 ms).
- **The creator is paid before each key, not at the close.** The signature for each key is an irrevocable mint transaction only the creator can complete. A test tries every way for a served viewer to back out, and all fail; the close is only settlement. The creator's real risk is forgetting to close before expiry.
- **Viewers can prepay more per signature.** One signature for 30 seconds or a whole video cuts key-server CPU about 4–7× (a 4 µs HMAC per key instead of a signature check). The viewer risks the prepaid amount, and gets unused credit back by settling for what it used, which was checked in the browser. (A closed tab now gives the rest of its channel, at most 16 keys' worth, to the creator, since taking it back later links the viewing to that moment: CHANNELS.md, "Leftover channels".)
- **New costs:**
  - one channel's purchases are linkable to each other;
  - the creator must close before expiry;
  - its income is only cash after a close, which delays commission payouts;
  - channel state must be persisted (not yet done).

## 11. Paid seeding: supply that follows demand (Phase 8)

See [SEEDING.md](SEEDING.md).

- **Anyone can be paid to serve video, safely.** A seeder holds only ciphertext checked against the creator's signed hashes, and is paid per segment through the same payment channels as keys. A cheating seeder loses the price of one segment; it can never leak the video.
- **Demand brings seeders in and their absence sends them away.** A viewer whose free mirrors are busy posts an anonymous "wanted" note. Seeders copy a video once enough notes arrive, offer it on the relays, and drop it when nobody buys or asks.
- **A demand wave (76 viewers, peaking at 3 a second, one small free mirror):**
  - every viewer finished, with about one short wait each;
  - six seeders joined one by one between 9 and 18 seconds, served three quarters of the bytes, and had all dropped the video by 48 seconds;
  - five of the six made 47–102 sat net; the one charging double sold almost nothing;
  - the creator sold every key.
- **Seeders fund each other.** Later seeders bought their copies from earlier ones, paid per segment from their own earnings, so the first seeder of a video earns from the next.
- **The first runs failed instructively:**
  - viewers hammering a busy mirror starved the seeders of their first copy (bootstrap), fixed by a replication lane, seeder-to-seeder buying and backoff;
  - one seeder took 98% of sales, fixed by capacity limits and spreading viewers;
  - a wallet race inflated balances with spent proofs, fixed by serialising wallet and channel changes; this was a bug from before seeding.
- **Other paid roles** are mapped in SEEDING.md:
  - a watchtower that closes channels for an offline creator can be run by strangers, once channels separate the signing key from the payout key;
  - key-release agents can sell keys for an offline creator, with each key split across several agents so no single one can leak it.

## 12. Paid backups: keeping videos nobody is watching (Phase 9)

See [BACKUPS.md](BACKUPS.md).

- **A creator can pay strangers to keep a video, and pay only for proof.** It is stored as n erasure-coded pieces with n hosts. Each period every host answers a random chunk challenge against a Merkle root, and is paid by channel signature only if every chunk checks out. Lost or damaged pieces are rebuilt from k others onto new hosts.
- **Anyone can restore it** from the creator's signed record on the relays; every blob is checked against the creator's signed hashes.
- **Worth = what it will still earn, discounted.** Weighed against the chance of loss, three copies or 6-of-4 pieces usually pay for themselves. For an hour of video at today's storage prices, a 1-in-1,000-a-year backup costs about 300 sat (30¢) a year, or about 2,100 sat once if storage keeps getting 10% cheaper a year.
- **The first loss formula was optimistic by up to 1.5×, a Markov model by up to 2.3×.** Pieces lost between checks are noticed and repaired together, so their downtimes overlap. A model that steps from check to check matches a Monte Carlo of the agent within sampling error, and the calculator uses it.
- **Spreading pieces across operators matters more than the layout.** With one operator running 30% of hosts, careless placement made losses 40 to over 2,600 times likelier. The agent cannot detect one operator behind many keys.
- **A backup needs a market, not just a payer.** In a live run where hosts left and others joined, 8 of 12 vanished, 7 repairs kept the video, and the restore was byte-identical. When nobody joined, the video was lost once 10 of 12 had gone.
- **A host whose piece silently disappeared returned 500, not 404,** and so looked unreachable rather than lost. Honest hosts now report a missing file. The agent treats repeated unreachability as loss either way.

## 13. A market that prices itself (Phase 10)

See [MARKET.md](MARKET.md).

- **Storage hosts price by how full they are, seeders by demand, and buyers ask for binding quotes.** No one sets prices by hand, and a quote can't change between asking and uploading.
- **In a simulated year, price discovery worked.** New contracts started near the hosts' costs and rose as space filled. New hosts then joined (40 → about 110), which held the price.
- **Reputation is only useful shared.** One creator checks about six hosts and learns nothing about the rest. Pooled through trusted attestations, it cut repairs by 19%, but cost 3% more: flaky hosts stay empty and cheap.
- **My first simulation said reputation made things worse.** That was two mistakes: mismatched units, and a prior as pessimistic as a flaky host. The prior is now the buyer's own failure rate across all its hosts.
- **Supply moves before price.** In waves of up to 203 viewers, no seeder ever had 1.5 times its capacity in sustained demand, so demand pricing never fired. New seeders joined first.
- **At sat granularity, the minimum per period swamps small pieces** (30× the list price for a 100 MB piece paid daily). A market for small items needs a millisat mint.

## 14. Adaptive bitrate and key release (Phase 10)

- **One key per stretch of time, not per quality.** Lower renditions are encrypted with the same per-segment keys (fresh IVs), so switching quality mid-video never buys a key twice. The browser smoke switched from 360p to 144p after two keys and paid 6 sat for 6 segments. The viewer pays for time watched; the creator cannot charge more for HD (a choice: per-rendition keys would allow it, at the cost of paying again on every switch).
- **Old players still work.** The main rendition stays in `segments`, and renditions are an optional field, covered by the manifest signature.
- **Costs:** about 1.8× the storage and upload for 360p + 240p + 144p in the demo (852 + 388 + 272 kbit/s). Seeders copy every level, so a seeded copy is that much bigger. Backups keep the main level only, since the creator can re-encode the rest from it.
- **Key release** (KEY_RELEASE.md) removes the key server as the one thing to block. A video played to the end with every request to the key server blocked, and the creator was still paid. The cost: a key through agents is about twice the key server's price in the demo, and the mint's 0.1-sat input fee takes 20% of a 1-sat share.

