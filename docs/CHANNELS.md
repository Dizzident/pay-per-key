# Paying at scale: payment channels on ecash

Paying per 4-second segment with ecash works, but every payment is a mint operation, and that is the first thing to break at scale (gap P1 in [GAPS.md](GAPS.md)). This document explains:
- why that happens;
- which fixes were considered;
- the one built: **one-way payment channels on Cashu**;
- what it measured, and what it costs.

Code: `src/lib/spilman/` (the NUT-XX protocol, exact), `src/lib/channel-wire.ts` (our HTTP wire format), `src/lib/channel-payer.ts` (viewer side), `src/lib/channel-receiver.ts` (creator or seeder side, used by `src/lib/keyserver.ts` and `src/tube/seeder.ts`). Tests: `test/spilman-vectors.test.ts` (the draft's test vectors), `test/spilman-mint.test.ts` (the protocol against a live mint), `test/channel.test.ts` and `test/persistence.test.ts` (the app). Measurements: `scripts/measure.ts` and `scripts/measure-channels.ts`. Browser walk-through: `scripts/channel-smoke.ts`.

## The problem

A mint is a double-spend database. Every swap writes the spent proofs' secrets and blind-signs new ones. Paying per segment costs two swaps per key: the viewer splits off a payment, and the creator redeems it.

Assume a billion viewers watching an hour a day each:

| | Per day | Per second, average | Per second, peak (3×) |
|---|---|---|---|
| Keys bought (4-second segments) | 900 billion | 10.4 million | 31 million |
| Mint swaps, paying with a token per key | 1.8 trillion | **21 million** | **62 million** |

It is also expensive and coarse:
- each swap's fee is rounded up to a whole unit, so a 1-sat key cost 2.67 sat;
- 1 sat (about a tenth of a US cent) is 100× too coarse for "microcents".

## Options considered

| Option | Mint swaps per hour of viewing | Smallest price | Weakness |
|---|---|---|---|
| A token per key (Phase 1) | 1,800 | 1 unit, plus at least 1 unit of fees per swap | The mint load above |
| Fee-free or bigger mints | 1,800 | 1 unit | Removes the fee, not the load: still a database write per payment |
| Prepaid locked batches (Phase 2) | about 2 per video | one proof per key, so prices must be powers of two (10 msat is impossible) | Unused money stays locked until a timeout. The creator must remember every proof secret ever seen. |
| Lightning payment per key | none at the mint, but one routed payment per key | about 1 msat | Every payment is routed across nodes, the payer needs a node or custodian, and it is not anonymous the way ecash is |
| Probabilistic payments ("lottery tickets") | about 1/N of the keys | fractions of a unit | Creators' income becomes random, and someone has to provide fair randomness |
| **One-way payment channel on ecash** | **about 3 per channel** | **1 msat on a millisat mint** | Links one channel's purchases together (V2). The creator must close before expiry (T2). |

Channels keep what batches got right (no mint call per key, checked offline) and remove their constraints:
- any price;
- change comes back immediately;
- the creator stores one number and one signature per channel.

The design is not new. It implements the Cashu draft [NUT-XX "Offline Spilman (unidirectional) channel", cashubtc/nuts PR #296](https://github.com/cashubtc/nuts/pull/296). That draft has a reference implementation, and Rust crate docs describe the same construction ([cdk-spilman](https://docs.rs/cdk-spilman/latest/)). It needs nothing new from the mint: the `SIG_ALL` multi-signature locks it uses already work in Nutshell 0.22.1 and cashu-ts 4.15, which this repository uses.

## How it works

```
viewer                                creator's key server                     mint
  |  lock F to (viewer AND creator),       |                                     |
  |  SIG_ALL, viewer alone after expiry  ------------- one swap -------------->  |
  |  POST /channel/open {params, funding} ->|  check offline: DLEQ, exact lock,  |
  |                                         |  expiry, capacity, not reused      |
  |  GET key/0  X-PPK-Channel: {id, 2, sig}->|  verify 1 Schnorr signature;       |
  |  <------------------------------- key --|  store balance=2                   |
  |  GET key/1  X-PPK-Channel: {id, 4, sig}->|  ... no mint call per key ...      |
  |      ...                                |                                     |
  |  POST /channel/id/close (signed)       ->|  co-sign latest commitment  -- swap -->
  |  <---- blind signatures for our change -|  sweep own outputs         -- swap -->
  |  sweep change                    ------------------ swap ----------------->  |
```

1. **Open.** The viewer locks the funding amount *F* in ecash. Each funding proof's lock requires both the viewer's and the creator's signatures, over the whole transaction (`SIG_ALL`). After the expiry time, the viewer's separate refund key alone is enough. This is one mint swap.

   The key server checks the funding without asking the mint:
   - the mint's signatures (DLEQ proofs);
   - that each proof is exactly the deterministic funding output for this channel (amount, secret, blinded keys, locktime, refund key), with no extra keys;
   - the amounts, the expiry and the capacity;
   - that this channel was not opened and closed before. Funding outputs are derived from the channel id, so one funding token can back only one channel.

   No state check is needed: until expiry nobody can spend the funding without the creator.
2. **Pay.** For each key, the viewer signs a *commitment*: a complete mint swap that spends the funding into outputs worth the new balance to the creator and the rest back to the viewer.

   Every output (its amount, secret, blinding factor and per-proof blinded key) is derived from a secret only the two parties share (ECDH). The creator can therefore rebuild the exact transaction and check the signature, and it caches the outputs. Each payment costs one hash and one signature check, and the creator stores one balance and signature per channel.
3. **Close.** The creator adds its signature to the latest commitment and swaps it at the mint, whatever the number of payments. The outputs are locked to their owners, so each side then sweeps its own.

   The viewer gets its change in one of three ways:
   - from the close reply;
   - from the mint's restore endpoint (NUT-09), even if the creator vanishes;
   - all of it back after expiry, if the creator never closes.

Fees are fixed at open. The funding covers the close fee and the creator's sweep fee, so the creator nets exactly the balance. The viewer pays every fee: open, close and sweeps.

### When is the creator paid? Before each key, not at the close

Each key is bought with a signature, **before** the key server releases it. That signature *is* the payment: a complete, valid mint transaction that pays the creator. Only the creator can add the second signature it needs.

From that moment:
- the viewer cannot cancel it, close the channel itself, or withdraw the locked money;
- until expiry the funding moves only with both signatures, and the creator will never sign a lower balance than the keys it sold.

The close only turns the signatures the creator holds into spendable ecash, like settling a bar tab run on a pre-authorised card hold. The test `pays before each key is served: the viewer cannot back out once it has the keys` tries every way out after receiving two keys, and each one fails:
- the refund key before expiry is refused by the mint;
- a swap at balance 0 signed by the viewer alone is refused by the mint;
- a close request not signed by the viewer is refused by the key server;
- a cooperative close asking for less than the keys bought is ignored.

The creator then closes whenever it likes and is paid.

The real risk is on the creator's side: **it must close before expiry**, or the viewer can take everything back (T2 in GAPS.md). That is a liveness requirement, not a hole in the payment.

### Buying more of the video per signature ("signing ahead")

A viewer can sign for more than one key at a time: 30 seconds' worth, or the whole video. The key server then releases the following keys against that credit without a new signature.

Each such request carries a short code (an HMAC over the key's URL and the balance, keyed by the secret only the two parties share). A copied header therefore can't spend the viewer's credit on other keys.

If the viewer leaves early, it closes cooperatively with a second signature for what it actually used. The key server accepts any balance down to the keys it sold, so unused credit comes back. A closed tab is settled the same way on the next visit.

| Prepaid per signature | Viewer's risk if the key server takes the credit and stops serving | Key-server CPU at a billion viewers' peak (native) |
|---|---|---|
| One key (the default) | one segment | about 900 cores |
| About 30 seconds (8 keys) | 8 segments | about 220 cores |
| The whole video (e.g. 10 minutes, 150 keys) | the rest of the video | about 120 cores |

A key paid from credit costs the key server one HMAC (about 4 µs in JavaScript) instead of a Schnorr check (0.79 ms in JavaScript, 29 µs native).

Prepaying never protects the creator more: one key per signature already pays before every key. It moves risk to the viewer in exchange for less work per key. ppk·tube offers it under Network & wallet → "With a channel, prepay per signature".

### Who can do what

| | Can | Cannot |
|---|---|---|
| **Viewer** | Stop paying at any time; close early and get the change at once, including credit it signed ahead but didn't use; recover the change from the mint if the creator vanishes; reclaim everything after expiry if the creator never closed | Spend the funding alone before expiry; take back a balance it has signed; settle for less than the keys it bought; fund two channels with the same proofs |
| **Creator** | Close at any time at the highest balance it holds | Take more than the viewer signed; spend the viewer's change (locked to the viewer); learn who the viewer is (it sees one pseudonymous key per channel) |
| **Mint** | See one swap at open and one at close; see that it is a two-party lock | See individual payments, or link the funding to the viewer's top-up (blind signatures) |
| **Someone who copies a payment header** | Nothing | Replay it (balances only go up) or spend it (it needs the creator's signature too) |

Retries are safe. If a key response is lost, re-sending the same balance within two minutes returns the same key free of charge. Any higher balance is charged, so a sponsoring site can't use retries to pay once for many viewers.

## Measured

All runs were local, on 2026-12-21, against three Nutshell 0.22.1 test mints. The HTTP and hour-long runs were repeated after the switch to the exact NUT-XX implementation, with the same costs and swap counts:
- **3338:** sat, fee 100 ppk;
- **3339:** sat, no fee;
- **3340:** sat and **msat** keysets, fee 100 ppk.

**A 60-second clip, 15 keys, over HTTP** (`scripts/measure.ts`):

| Mint, price | Mode | Viewer cost per key | Creator gets | Mint swaps | p50 per key |
|---|---|---|---|---|---|
| sat, 1 sat, fee 100 ppk | token per key | 2.67 sat | 15 | 30 | 72 ms |
| sat, 1 sat, fee 100 ppk | locked batch | 1.07 sat | 13 | 2 | 8 ms |
| sat, 1 sat, fee 100 ppk | **channel** | 1.20 sat | **15** | 3 | **5 ms** |
| sat, 1 sat, no fee | token / batch / **channel** | 1.00 sat | 15 | 30 / 2 / 3 | 52 / 8 / **4 ms** |
| msat, 10 msat, fee 100 ppk | token per key | 12 msat | 150 | 30 | 85 ms |
| msat, 10 msat, fee 100 ppk | locked batch | impossible: 10 is not a power of two | – | – | – |
| msat, 10 msat, fee 100 ppk | **channel** | **10.2 msat** | **150** | 3 | **5 ms** |

**An hour of viewing, 900 keys** (`scripts/measure-channels.ts`):

| Price | Viewer paid | Creator netted | Fees | Mint swaps | Instead of |
|---|---|---|---|---|---|
| 1 sat | 903 sat | 900 sat | 3 sat (0.3%) | 3 | 1,800 |
| **10 msat** (about $0.00001) | 9,003 msat | 9,000 msat | **3 msat** | 3 | 1,800 |

**Cost per payment:**
- signing (viewer): 1.8 ms in JavaScript (1.3 ms before NUT-XX: the draft's per-proof blinded keys cost a little more, once per output, and outputs are cached);
- checking (key server): 0.84 ms in JavaScript (noble-curves), and **29 µs** with a native secp256k1 library on the same machine (measured in the mint's container, including hashing a 1.5 kB message);
- state per open channel: about 5 to 6 KB (parameters, funding proofs, latest balance and signature).

**In the browser** (`scripts/channel-smoke.ts`, 15 checks, against the running demo):
- **A viewer on Commons** watched Kit Fox's 32-second video: 8 keys at 2 sat, all paid by signature. That was one channel open, then a close when the video ended. Total 19 sat for 16 sat of keys.
- **Prepaying the whole video:** one signature covered all 4 keys of a video (8 sat). The viewer left after 2 keys and paid 4 sat plus fees. Closing the tab instead got the unused credit back on the next visit.
- **GameHub** paid for Pete's video from a 200-sat channel it keeps with Pete: 12 sat out of the channel, no fee per key. Before channels, the same viewing cost GameHub about 24 sat.

## At a billion viewers

Same assumptions, plus a channel per creator watched per day (10 per viewer):

| | Per second, average | Peak |
|---|---|---|
| Mint swaps with a token per key | 21 million | 62 million |
| **Mint swaps with channels** (open, close, sweep) | **347 thousand** | **1.0 million** |
| Signature checks at key servers | 10.4 million | 31 million: about 900 cores worldwide with a native library (25,000 in JavaScript), or about 220 if viewers prepay 30 seconds per signature |
| Channel state | about 60 TB a day, spread over every creator's key servers, overwritten in place and dropped at expiry | |

That is **60× fewer mint operations**, and the number now scales with viewer–creator relationships, not with seconds watched. Longer channels cut it further: one per creator per week is about 10× fewer again, at a privacy cost (see below).

The remaining load is spread across many mints. A viewer's mint and a creator's mint need only accept each other's ecash.

Key servers scale out too:
- **Shards by channel.** Each check needs only that channel's state, so key servers can shard by channel id.
- **Edge nodes hold no money.** A node checking payments needs the per-channel shared secret, not the creator's private key: closing needs the creator's signature, which stays in a back office. Edge nodes can therefore be run by third parties, like a CDN.

## What this costs, and what is left

- **Purchases on one channel are linkable (V2).** The creator sees one pseudonym buy a series of keys. With a token per key, only a single viewing was linkable, by timing.

  The demo opens a channel per video watched and closes it at the end. That links nothing beyond what streaming already reveals, and costs about 3 swaps per video. Longer channels save mint load and link more.
- **The creator must close in time (T2).** After expiry the viewer can take back everything, including what it paid. The key server closes channels 5 minutes before expiry, and the test "takes everything back after expiry" shows what happens if it doesn't. A watchtower could do this for creators.
- **Earnings arrive at close.** Money in open channels isn't spendable yet, so commission payouts to sites (Phase 6) wait for a close. The key server closes idle channels when a site claims. If a viewer's or site's channel is closed under them, their next purchase opens a new one and the old change is collected (tested).
- **State must survive restarts (E1, fixed in Phase 10).** Losing the latest signature loses the creator's money; losing the record of used funding lets one funding back two channels; losing how much prepaid credit was used lets it be spent twice. Each channel is now one row in SQLite (`src/lib/state-db.ts`), written durably before the key goes out (about 28 µs on an NVMe disk). A close the mint executed but the server never recorded is recovered from the mint (NUT-09), and the server's own wallet uses deterministic secrets (NUT-13), so a crash between the mint's answer and saving the proofs loses nothing (`test/persistence.test.ts`).
- **Money waits in channels.** A viewer's capacity is locked until close: at the end of the video in the demo, or at expiry at the latest. A site keeps 200 sat per creator it sponsors.
- **The draft is followed exactly in its ordinary mode (E5, done).** See "NUT-XX: what is exact" below. Still missing: its rerandomized commitment mode and its planned V3 extension.
- **Checking is CPU-bound in JavaScript (E2).** Use a native library in production, and let viewers sign ahead.

## NUT-XX: what is exact

`src/lib/spilman/` implements [NUT-XX at commit 0b88306](spec/nut-xx-spilman-0b88306.md) (a copy is in `docs/spec/`, with its test vectors), in the **ordinary commitment mode**, for V1 and V2 keysets. All the draft's test vectors pass, and the worked examples in its prose (`test/spilman-vectors.test.ts`); the one vector that only exists for the rerandomized mode is skipped.

Exact, as in the draft:
- channel parameters, their TLV encoding, `channel_id`, and the channel secret (ECDH, then HKDF);
- the deterministic amount selection, the fee rules (`input_fee_ppk`, the inverse used to give the receiver exactly the balance after its sweep, and the minimum funding amount);
- funding secrets: 2-of-2 `SIG_ALL` with a refund key after `expiry_timestamp`, all three keys blinded per proof (stage 1);
- commitment outputs: per-proof blinded keys for each side (stage 2, NUT-28 style), deterministic nonces and blinding factors, and the draft's output order;
- the `SIG_ALL` digest each balance update signs, and Charlie's whole verification list, in its order;
- closing, and recovery from the mint by NUT-09 restore of deterministic outputs (both sides), and the refund after expiry into fresh outputs;
- sweeping commitment proofs with the per-proof secret keys.

Not specified by the draft, and ours (`src/lib/channel-wire.ts`):
- the transport. Offers are served at `GET /channel/info`, channels are opened with `POST /channel/open {params, funding}`, payments travel in an `X-PPK-Channel` header, the status is at `GET /channel/<id>`, and a close is requested with `POST /channel/<id>/close`;
- the request code that binds a request to prepaid credit (an HMAC with the channel secret), and the close request (a Schnorr signature by the sender's channel key);
- the cooperative close at a lower balance: the draft allows it ("both of their signatures") without saying how it is asked for. Here the payer sends `final`, its signature on the balance it used, and the receiver accepts anything down to what it delivered;
- a channel that was never paid is closed at balance 0 on request (the receiver co-signs everything back to the payer), or dropped without a mint call.

Our choices where the draft is ambiguous are listed in the commit that added `src/lib/spilman/` and in its comments. Among them: funding inputs are spent in funding order, the mint URL is normalised only by dropping a trailing `/`, the receiver also checks that `input_fee_ppk` is the keyset's fee and that the funding covers the capacity, and a balance must be 1 to `capacity`.

Not built:
- the **rerandomized** commitment mode (mint-derived points, `rerandomize: true` swaps). A channel that asks for it is refused with `unsupported_mode`;
- the planned **V3** extension: V3 keysets (no DLEQ, a transcript that commits to the output keysets, `active_until`), a taproot-style funding tree, and the MuSig2 cooperative close straight into fresh outputs;
- old channels: channels opened before the switch (in a browser's or a site's store, and in a key server's database) are kept but ignored, not migrated. Close them before upgrading: afterwards their money comes back only by hand (the payer's refund after expiry).

## Next steps

1. The draft's rerandomized mode, then its V3 cooperative close, as they settle.
2. Interoperate with another NUT-XX implementation (the reference one in the draft's PR, or cdk-spilman) over a shared transport.
3. Pay mirrors per byte through the same channels (gap D1). Hosting then becomes a business, with the same mint load.
4. A watchtower service that closes expiring channels for creators who are offline.
5. Make channel length a viewer setting: per video for privacy, per creator and day for fewer mint operations.
