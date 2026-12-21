# Findings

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

## 3. Redeeming every payment at the mint doesn't scale

Nutshell's default rate limit is **20 transactions per minute per IP**. With 4 s segments, one viewer causes 15 redemptions a minute at the creator's key server. With default settings, a creator could therefore serve **about one concurrent viewer** before hitting HTTP 429. We had to switch the limit off (`MINT_RATE_LIMIT=FALSE`) to take the measurements.

Two ways around it, the first of which is planned as Phase 2:
- Accept tokens **P2PK-locked to the creator**. Only the creator can spend them, so the creator can verify them offline (DLEQ proof + lock + a local list of spent secrets) and redeem them in batches.
- Run the key server next to a cooperating mint.

## 4. Latency is not a problem

| Mint | p50 per segment | p90 per segment |
|---|---|---|
| Default fees | 73 ms | 96 ms |
| No fees | 57 ms | 84 ms |

These times include fetching the segment, the 402 challenge, a mint swap for the viewer, a mint swap for the creator, decryption and verification. All of it ran on localhost. With real network round trips this would be a few hundred milliseconds per segment, against 4 s of playback. Buying the next key while the current segment plays would hide it completely.

## 5. Privacy as built

- **Key server:** learns which segment of which content was bought, and when. It does not learn who bought it: the ecash is a bearer token, and the mint's blind signatures stop it linking the top-up to the spend. The IP address is still visible; use Tor or Oblivious HTTP to hide it.
- **Mirror:** sees who downloads the encrypted blobs, but can't read them.
- **Mint:** sees swaps but can't link them to the viewer. It does custody the funds.
- **Linkability:** all segments of one viewing are linked to each other, by timing and by key-server session. That is inherent to streaming.
