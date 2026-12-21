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

## Phase 2: Fee-amortised payments ⏳
- Prepay a batch of 1-sat proofs P2PK-locked to the creator, with the viewer able to reclaim them after a locktime.
- Hand over one locked proof per segment without a mint round trip. The key server verifies it offline (DLEQ + lock), tracks spent secrets locally, and redeems in batches.
- Measure the cost per key against Phase 1.

## Phase 3: Atomic key-for-payment exchange (NUT-14 HTLC) ⏳
- The viewer hash-locks a token to the seller's hash; the seller can only redeem by revealing the preimage to the mint.
- The viewer recovers the preimage from the mint's proof state (NUT-07 witness), even if the seller goes silent after being paid.
- If the seller never redeems, the viewer reclaims the token after the locktime.

## Phase 4: Browser player ⏳
- hls.js with a key loader that answers 402s by paying from an in-browser Cashu wallet.

## Later / open
- ⏳ A threshold key-release committee, so the creator doesn't need to stay online.
- ⏳ A ZK eligibility proof (age) via Longfellow ZK or Self.
- ⏳ Manifest discovery and distribution over Nostr; segment distribution over BitTorrent or IPFS.
- ⏳ ZK contingent payment: a SNARK proving that the released secret decrypts the segment.
