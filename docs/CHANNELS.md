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

The real risk is on the creator's side: **it must close before expiry**, or the viewer can take everything back (T2 in GAPS.md). That is a liveness requirement, not a hole in the payment. A watchtower now covers it (below).

There is one hole, though, in the draft's ordinary mode: **a viewer can block the close**. The draft's rerandomized mode fixes it, on mints that support NUT-03 PR #463. See the next section.

### A payer can block the close (ordinary mode; fixed in rerandomized mode, on mints with NUT-03 PR #463)

Every output of every commitment is deterministic, and the viewer knows them all: it signs them. A mint signs any blinded message only once ("outputs already signed"). So a viewer can take a few sats of its own ecash and have the mint sign **one** output of the commitment the creator will close with, for example one of its own change outputs, which it can then sweep back. When the creator closes, the mint refuses the whole swap. Nobody can close at that balance, and after expiry the viewer takes back the entire funding with its refund key. The cost to the viewer is one or two swap fees. The independent review reproduced this against Nutshell 0.22.1 (`test/spilman-review.test.ts`, "the attack").

Ordinary mode has no fix: the outputs must be fixed in advance so the creator can verify payments offline, and anything fixed in advance can be signed in advance (`test/spilman-close-blocking.test.ts` keeps the draft's claim as a failing `todo` test for ordinary mode).

**The fix: the draft's rerandomized mode, now built.** On a mint that implements NUT-03 PR #463 (a `rerandomize: true` swap: the mint picks a fresh random `R` and signs `B + t(R)·G` instead of each output `B`), the close no longer uses any point the viewer could have had signed before. Both signatures cover the original outputs through the PR's tagged digest, so the creator still verifies every payment offline, and both sides recover their outputs from the mint with the `R` it reports for the spent funding (NUT-07). Tested against Nutshell with PR #1220 (`test/spilman-rerandomized.test.ts`, mint on port 3341): the viewer pre-signs one of its own commitment outputs exactly as in the attack, and the creator's close goes through and pays its full balance; the same attack on an ordinary channel on the same mint is still refused (11003). The tests also cover a close posted by a watchtower and recovered by both sides, a refund after expiry (an ordinary swap: no `R`, so the creator's recovery reports no close), and refusals of the wrong authorization (the mint takes neither rerandomized signatures on an ordinary swap nor ordinary ones on a rerandomized swap).

Which mode a channel uses: the payer picks rerandomized when the mint advertises it (`nuts["3"].rerandomize` in its info) and the key server's offer accepts it (`commitment_modes`), ordinary otherwise (`ChannelPayer` option `commitmentMode: 'auto'`, the default). A receiver accepts a rerandomized channel only on a mint that advertises it, and `requireRerandomized` refuses ordinary channels altogether (then no channel can be opened on a mint without the extension). Our three Nutshell 0.22.1 mints (3338 to 3340) do not have it, so the demo still runs ordinary channels. The test mint with it is built from the PR's pinned commit by `npm run mint:build:rr` (`scripts/build-rr-mint.sh`, `docker/nutshell-rr.Dockerfile`: upstream's Dockerfile, except that one dependency pin, breez-sdk-spark 0.17.2, has vanished from PyPI and is moved to 0.25.0; FakeWallet never uses it) and started with `npm run mint:start:rr` (`ppk-mint-rr`, 127.0.0.1:3341, `input_fee_ppk` 100); its tests skip when it is down.

For **ordinary channels**, what the receiver does (`SpilmanReceiver` with `policy.outputCheck`, on by default in `channel-receiver.ts`) is **detect** the block. It asks the mint, read-only (NUT-09 restore), whether any output of a commitment is already signed. Checks of many channels share requests (`checkCommitments`: up to the mint's array limit of outputs per restore; NUT-07 only for channels with a signed output). It checks:
- right after a channel's first payment: the item goes out first, and the channel's later payments wait for the result, so a channel blocked from the start gets one item (first checks of channels opened together are batched);
- before every close, so no doomed swap is sent (closes at expiry are checked together);
- every `checkOutputsMs` (default 60 s), for open channels paid since their last check;
- before accepting a payment that would take the balance more than `maxUnverifiedIncrease` beyond the last clean check (default: unlimited; 0 checks every new balance, at one mint call per signature).

A channel found blocked is marked `blocked`, refuses further payments ("channel blocked"), is logged as an ALERT and counted in `stats.channelsBlocked`. A commitment whose outputs are signed while the funding is already spent is not a block: someone closed it (a watchtower, or our own close whose answer was lost), and it is recovered instead.

What this bounds, honestly:
- It stops a viewer who blocks and then keeps buying: nothing more is sold on a blocked channel, after at most `maxUnverifiedIncrease` (or one check interval) of further sales.
- It does **not** stop a viewer who buys everything it wants and blocks the close afterwards. The block comes after the last payment, so no check before a payment can see it; the check before the close only saves a wasted swap. Such a viewer steals the whole channel balance for a swap fee or two. Outputs are shared between balances, so falling back to an earlier balance does not help either: the viewer can block those commitments too.
- So the loss per attacking channel is bounded only by what one channel may hold. `closeAbove` (a receiver option) closes a channel as soon as its balance reaches a limit, and the payer carries on in a new channel (tested). Short, small channels, as in the demo (one per video), keep the exposure to one video's worth.

On an ordinary channel, treat the balance as at risk until its close has gone through. On a rerandomized channel none of this is needed: the output check is skipped (a signed original output cannot block the close, and the points the close will use are unknown until the mint picks `R`), and `closeAbove` applies to ordinary channels only unless `capRerandomized` is set. What remains for a rerandomized channel is closing in time (T2, the watchtower) and trusting the mint, as for any ecash.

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
| **Viewer** | Block the creator's close at that balance for a swap fee (see above: detected, not prevented); stop paying at any time; close early and get the change at once, including credit it signed ahead but didn't use; recover the change from the mint if the creator vanishes; reclaim everything after expiry if the creator never closed | Spend the funding alone before expiry; take back a balance it has signed; settle for less than the keys it bought; fund two channels with the same proofs |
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

- **Purchases on one channel are linkable (V2).** The creator sees one pseudonym buy a series of keys. A channel per viewing links nothing beyond one viewing by the identifiers the test checks, with the exceptions an independent review found: see "Linkability" below. The app's default stays `online`. Longer channels (one per creator and day) save mint load and link every viewing on them.
- **The creator must close in time (T2).** After expiry the viewer can take back everything, including what it paid. The key server closes channels 5 minutes before expiry, and the test "takes everything back after expiry" shows what happens if it doesn't.

  A **watchtower** (`src/tube/watchtower.ts`) now covers a key server that is down. With the `channels.watchtower` option, the key server hands the tower, for each channel whose balance went up and that has been idle for `idleSec` (default 60 s) or is within `nearSec` (default 10 min) of its deadline, the close itself: a complete `/v1/swap` request at the latest balance with both signatures (`SpilmanReceiver.closeSwapRequest`), signed with the creator's tower-account key, to submit at expiry − `leadSec` (default 120 s, after the key server's own close). The tower's fee for a new channel is paid from the key server's purse; with no float, the channel is not watched. The tower can only make the mint pay both parties their deterministic outputs, each locked to its owner. When the key server comes back, it finds the funding spent and recovers its outputs from the mint (NUT-09), and the viewer does the same (test `a watchtower closes the channels of a key server that died`). A rerandomized close is the same to the tower (it posts the swap, `rerandomize: true` included); the key server then reads the mint's `R` for the spent funding (NUT-07) and restores its outputs at the derived points (tested in `test/spilman-rerandomized.test.ts`). A blocked ordinary channel cannot be closed by the tower either.
- **Earnings arrive at close.** Money in open channels isn't spendable yet, so commission payouts to sites (Phase 6) wait for a close. The key server closes idle channels when a site claims. If a viewer's or site's channel is closed under them, their next purchase opens a new one and the old change is collected (tested).
- **State must survive restarts (E1, fixed in Phase 10).** Losing the latest signature loses the creator's money; losing the record of used funding lets one funding back two channels; losing how much prepaid credit was used lets it be spent twice. Each channel is now one row in SQLite (`src/lib/state-db.ts`), written durably before the key goes out (about 28 µs on an NVMe disk). A close the mint executed but the server never recorded is recovered from the mint (NUT-09), and the server's own wallet uses deterministic secrets (NUT-13), so a crash between the mint's answer and saving the proofs loses nothing (`test/persistence.test.ts`).
- **Money waits in channels.** A viewer's capacity is locked until close: at the end of the video, or, for a viewing cut short by closing the tab, until the viewer chooses to take its change back (see Linkability). A site keeps 200 sat per creator it sponsors.
- **The draft is followed exactly, in both its modes (E5).** See "NUT-XX: what is exact" below. Still missing: its planned V3 extension.
- **Checking is CPU-bound in JavaScript (E2).** Use a native library in production, and let viewers sign ahead.

## Linkability: a channel per viewing, against a token per key

Privacy comes first: the app's default payment mode may change only to one shown to link nothing more than `online` (a fresh bearer token per key). `test/linkability.test.ts` is that test. It runs real viewings against the local mint through the app's own purchase code (`KeySession`, `ChannelPayer`), records every request each observer receives (body, headers, its own answers, time), and links two requests when they share an identifier the observer can see or compute:

- **key server**: everything in the requests it receives (channel ids, payment signatures, token proofs, keys inside secrets), plus everything it can derive from a channel's parameters: the funding and commitment outputs at every balance, their `B_`, secrets, `Y`s and keys (and, for a rerandomized close, the points the mint signed);
- **mint**: everything in its requests and its own answers (`Y`s, secrets, `C`, `B_`, `C_`, DLEQ values, keys inside secrets);
- **key server and mint together**: both;
- **watchtower**: the uploads it receives.

The ground truth is the activity each request was made for: viewing A, viewing B, a later page load, the top-up that funded the wallet, a final spend of everything left in the wallet. A link between two activities is what a mode must not add. Within one viewing everything is linked in every mode, by timing and content id, and is not counted. Links by connection (IP address) are out of scope: without Tor or OHTTP they link everything in every mode (GAPS V1). Requests a service makes on its own (the key server checking many channels in one restore) are split by activity first: their grouping is the service's choice and says nothing about who paid. Results, on the 3338 mint and, rerandomized, on 3341:

| links between activities | key server | mint | key server + mint | watchtower |
|---|---|---|---|---|
| `online`: a token per key | none | none | none | (none used) |
| a channel per creator, reused (as V2 describes) | **A–B** | none | **A–B** | none |
| **a channel per viewing** | none | none | none | none |
| a channel per viewing, tab closed mid-viewing | none | none | none | none (one upload: the final balance) |
| control: that viewing's change taken back later | **A–later** | none | **A–later** | none |

Every scenario ends by spending everything left in the wallet, so a proof the mint had been shown before would link that spend. "Viewing linked to the top-up" never occurs.

What a channel per viewing takes (all in this change):

- **A fresh channel for each viewing, never reused.** `KeySession` gives each viewing its own scope (`ChannelWant.scope`): its channels to the key server and to seeders pay for nothing else, and the end of the viewing settles only them.
- **Its size depends on the video alone**: the rest of the video, at most 64 keys (`channelCapacity` in session.ts), not the viewer's budget, which would set viewers apart; the budget is enforced key by key, and what is unused comes back at the close. A wallet that cannot cover it halves the size (coarse steps) until it can.
- **Closed at the end of the viewing**: when the video ends, or when the viewer leaves it in the app. The next viewing's funding waits for that settle (`ChannelPayer` runs them in order), so nothing of A happens after B has begun.
- **The change comes back without a trace.** The sweep's outputs are fresh and are never shown to the mint before they are spent. The settle used to ask the mint (NUT-07) whether the swept proofs were unspent, which showed it their `Y`s: the mint, alone, then linked the sweep to whatever those proofs paid for next. The test found it (mint: A–spend; key server + mint: A–spend) and it is gone. Proofs restored after a crash are swapped for fresh ones instead (`ViewerWallet.adopt`).
- **A viewing cut short (tab closed, reload, crash)** leaves its channel open. Nothing about it is sent later: on load, `settleOnLoad` leaves scoped channels alone. The key server closes it before expiry and is paid then; its watchtower gets its final balance once, after it has been idle. The viewer's unspent part waits until the viewer takes it back ("Close all and take the change back" in Network & wallet, which says what that costs). Taking it back, at any time, tells the key server (and, with the mint, the pair) that this viewing's viewer is back now: the control row. Recovering it automatically would make that link every time.
- **The watchtower never sees the pace.** It used to get every balance increase, every 30 s. It now gets a channel's close only once the channel is idle (default 60 s) or its deadline is near (10 min): for a per-viewing channel closed while the viewer is there, never.

The test also found a link in `online` itself. Payment tokens carried the proofs' DLEQ proofs (NUT-12): `e` and `s` are the mint's own answer to the swap that made the proofs, and `r` gives `B_`. A token spent in viewing B whose proofs came from a swap in viewing A let the key server and the mint, together, link A and B. Tokens are now sent without them (the key server redeems at once and needs none).

What the test does not count, and is the same or smaller than `online`:

- **Amounts.** The mint sees a channel's size at funding and the split at close: the creator's part (what this viewing paid) and the viewer's change. With tokens it sees, swap by swap, a price-sized payment and the wallet's change. Both are standard denominations; neither links two viewings by an identifier. A viewer who signs ahead (`ahead` other than 1) pays in larger steps than others and stands out to the key server.
- **Within a viewing**, a channel links purchases by its id, where tokens linked them by timing and content id. The baseline counts the viewing as linked either way.
- **The rerandomized close** (`rerandomize: true`, V3) tells the mint the swap is a channel close; an ordinary close tells it too (a 2-of-2 `SIG_ALL` swap). Neither links viewings (the 3341 run above).


### Independent review (2026-12-22): not yet good enough to be the default

A separate review of the claim above (not by the code's author) confirmed every identifier link the test checks, and its fix of two leaks that helped every mode (NUT-07 on swept change; DLEQ in `online` tokens). It found channel-only links the test does not model:

1. **Clock skew** (key server; worse than `online`). `setup_timestamp` is the viewer's own clock to the second, so a device whose clock is off by, say, 23 s is tagged across every viewing at every creator, and colluding key servers can join them. `online` sends no viewer timestamp. Fix: take the time from the offer, or round it coarsely.
2. **Keyset choice** (key server + mint; worse than `online`). The viewer takes the offer's `keyset_id`, and the sweep puts its change into that keyset, so a key server on a mint with several active keysets can mark a viewing's change and recognise it when spent. Fix: sweep and refund into the wallet's own keyset, and refuse offers in any other.
3. **Leftover channels** (key server, key server + mint). Closing the tab or reloading, probably the commonest way a viewing ends, leaves the channel open, and a key server can force the same by refusing or ignoring a close. The money then comes back only when the viewer clicks "Close all", which links that viewing to that moment, and all such viewings to each other (one burst). `online` never forces a choice between money and privacy.
4. **Denominations** (key server + mint; weak). Together they can identify the viewer's funding swap and its change, and the denominations of that change can bridge to the next funding.
5. **Amounts within one viewing** (mint). The funding (rest of the video × price) points to candidate videos, and the close shows what the viewing paid; `online` needs timing to learn as much. Halving the funding when the wallet is short shows a low balance.
6. **`ahead` and budget** (key server; opt-in). With `ahead` above 1, signatures reveal the viewer's budget, a persistent setting.
7. **Still-carried DLEQ** in locked-mode and release-agent tokens (one viewing only; low).

Not modelled by the test: timestamps, keyset ids, amounts, timing, an anonymity set of many viewers, dishonest key servers or mints, and the paths it never runs (seeders, multi-mint, release agents, sponsorship ending mid-viewing, halving, several leftovers, refunds after expiry). The default goes back to `online` until 1–3 are fixed and the test covers them.

## NUT-XX: what is exact

`src/lib/spilman/` implements [NUT-XX at commit 0b88306](spec/nut-xx-spilman-0b88306.md) (a copy is in `docs/spec/`, with its test vectors; the PR head was still 0b88306 on 2026-12-21), in both commitment modes, **ordinary** and **rerandomized**, for V1 and V2 keysets. The rerandomized mode uses the mint extension of NUT-03 PR #463 (SatsAndSports/nuts at 1d528eb; `src/lib/spilman/rerandomize.ts`). All the draft's test vectors pass, the rerandomized family included, and the worked examples in its prose (`test/spilman-vectors.test.ts`); so do all the vectors of NUT-03 PR #463 (`test/nut03-rerandomized-vectors.test.ts`; the mint-side retry cases are the mint's).

Exact, as in the draft:
- channel parameters, their TLV encoding, `channel_id`, and the channel secret (ECDH, then HKDF);
- the deterministic amount selection, the fee rules (`input_fee_ppk`, the inverse used to give the receiver exactly the balance after its sweep, and the minimum funding amount);
- funding secrets: 2-of-2 `SIG_ALL` with a refund key after `expiry_timestamp`, all three keys blinded per proof (stage 1);
- commitment outputs: per-proof blinded keys for each side (stage 2, NUT-28 style), deterministic nonces and blinding factors, and the draft's output order;
- the `SIG_ALL` digest each balance update signs, and Charlie's whole verification list, in its order;
- closing, and recovery from the mint by NUT-09 restore of deterministic outputs (both sides), and the refund after expiry into fresh outputs;
- rerandomized mode: record 26 in the channel id, both signatures over the tagged `Cashu_SigAllRerandomized_v1` digest of the original outputs, the close as a `rerandomize: true` swap, the tweak `t(R)` (`Cashu_OutputRerandomization_secp256k1_v1`), DLEQ checked against `B + t(R)G` and unblinding with `r + t(R)`, recovery only when every funding proof reports the same `R` (a spend without `R` is a refund, not a close); funding, refund and sweeps stay ordinary swaps;
- sweeping commitment proofs with the per-proof secret keys.

Not specified by the draft, and ours (`src/lib/channel-wire.ts`):
- the transport. Offers are served at `GET /channel/info`, channels are opened with `POST /channel/open {params, funding}`, payments travel in an `X-PPK-Channel` header, the status is at `GET /channel/<id>`, and a close is requested with `POST /channel/<id>/close`;
- the request code that binds a request to prepaid credit (an HMAC with the channel secret), and the close request (a Schnorr signature by the sender's channel key);
- the cooperative close at a lower balance: the draft allows it ("both of their signatures") without saying how it is asked for. Here the payer sends `final`, its signature on the balance it used, and the receiver accepts anything down to what it delivered;
- a channel that was never paid is closed at balance 0 on request (the receiver co-signs everything back to the payer), or dropped without a mint call.

Our choices where the draft is ambiguous are listed in the commit that added `src/lib/spilman/` and in its comments. Among them: funding inputs are spent in funding order, the mint URL is normalised only by dropping a trailing `/`, the receiver also checks that `input_fee_ppk` is the keyset's fee and that the funding covers the capacity, and a balance must be 1 to `capacity`.

Hardening beyond the draft (after an independent review; regression tests in `test/spilman-review.test.ts` and `test/channel-guard.test.ts`):
- the blocked-close detection above;
- **proof counts**: a channel is refused if its funding, or a commitment at any balance (a cheap upper bound), would need more proofs than the mint accepts in one request (`maxProofs`, default the mint's `max_array_length`, at most 1000, less 10). The sender refuses to create such a channel too. Otherwise the creator could accept payments on a channel the mint will never let it close;
- **cheap rejection of hostile opens**: `POST /channel/open` needs no authentication, so everything that costs nothing comes first, before any curve operation or any work sized by the sender's numbers: parameters, a lower bound on `maximum_amount_for_one_output` (the funding must fit in `maxProofs` outputs of that size), proof counts by arithmetic, `funding_token_amount` at most `maxFundingFactor` (2) times the minimum for the capacity, and the number of funding proofs;
- **canonical points**: a funding proof's `C` must be lowercase compressed SEC1 (`C === pointFromHex(C).toHex(true)`);
- **keyset lifetime**: a keyset whose `final_expiry` is not after the channel's expiry is refused by both sides;
- **the inverse scan**: `inverse_deterministic_value` scans until no larger amount can be the first answer (bounded by the fee growth), instead of a fixed `3y + 64` that was wrong for steep fees; if each output costs its own value in fees, it fails at once;
- **the mint's answers**: every swap answer must have one signature per output, and every signature a valid DLEQ proof, on channel and on wallet outputs alike;
- **refund timing**: the refund path is used only once `now > expiry_timestamp`;
- **crash windows**: sweep outputs (both parties) and refund outputs are persisted before their swap and kept afterwards, so their proofs can be fetched again from the mint until the caller has stored them (`sweep()` and `refundProofs()` are idempotent); a funding swap whose answer is lost is restored from the mint (`restoreFunding`), by the payer too; and a receiver keeps a closed channel's record (and its database row) until its proofs are swept.

Not built:
- the planned **V3** extension: V3 keysets (no DLEQ, a transcript that commits to the output keysets, `active_until`), a taproot-style funding tree, and the MuSig2 cooperative close straight into fresh outputs;
- old channels: channels opened before the switch (in a browser's or a site's store, and in a key server's database) are kept but ignored, not migrated. Close them before upgrading: afterwards their money comes back only by hand (the payer's refund after expiry).

## Next steps

1. The draft's V3 cooperative close, as it settles.
2. Interoperate with another NUT-XX implementation (the reference one in the draft's PR, or cdk-spilman) over a shared transport.
3. Pay mirrors per byte through the same channels (gap D1). Hosting then becomes a business, with the same mint load.
4. Run the demo's mints with NUT-03 PR #463 once Nutshell releases it, so channels are rerandomized by default; until then, a default `closeAbove` sized to what a creator is willing to lose per ordinary channel.
5. Channel length is per viewing by default (it links nothing more than a token per key); a longer one (per creator and day: `KeySession`'s `channelScope`) could become a viewer setting, with what it links stated.
