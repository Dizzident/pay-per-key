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
3. **Close.** The creator adds its signature to the latest commitment and swaps it at the mint, whatever the number of payments. The outputs are locked to their owners, so each side then sweeps its own: the viewer at once, the key server later, at a random moment of its own (since 2026-12-23: amounts (a), below).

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

If the viewer leaves early, it closes cooperatively with a second signature for what it actually used. The key server accepts any balance down to the keys it sold, so unused credit comes back. A closed tab instead gives what is left in its channel (16 keys' worth, less what was bought on it) to the creator (see "Leftover channels").

| Prepaid per signature | Viewer's risk if the key server takes the credit and stops serving | Key-server CPU at a billion viewers' peak (native) |
|---|---|---|
| One key (the default) | one segment | about 900 cores |
| About 30 seconds (8 keys) | 8 segments | about 220 cores |
| The whole video (e.g. 10 minutes, 150 keys) | the rest of the video | about 120 cores |

A key paid from credit costs the key server one HMAC (about 4 µs in JavaScript) instead of a Schnorr check (0.79 ms in JavaScript, 29 µs native).

Prepaying never protects the creator more: one key per signature already pays before every key. It moves risk to the viewer in exchange for less work per key. ppk·tube offers it under Network & wallet → "With a channel, prepay per signature".

The steps do not stop at the viewer's budget: a viewer who prepays 8 keys signs for 8 at a time to the end of the channel, whatever is left of the budget, because stopping at exactly the budget would show the key server what it is (a lasting setting). The budget is still kept key by key; credit signed past it is unused and comes back at the close. Any setting other than one key sets the viewer apart from those who keep the default (`test/linkability.test.ts`, anonymity set), and the label says so.

### Who can do what

| | Can | Cannot |
|---|---|---|
| **Viewer** | Block the creator's close at that balance for a swap fee (see above: detected, not prevented); stop paying at any time; close early and get the change at once, including credit it signed ahead but didn't use; recover the change from the mint if the creator vanishes; reclaim everything after expiry if the creator never closed | Spend the funding alone before expiry; take back a balance it has signed; settle for less than the keys it bought; fund two channels with the same proofs |
| **Creator** | Close at any time at the highest balance it holds | Take more than the viewer signed; spend the viewer's change (locked to the viewer); learn who the viewer is (it sees one pseudonymous key per channel) |
| **Mint** | See one swap at open and one at close; see that it is a two-party lock | See individual payments, or link the funding to the viewer's top-up (blind signatures) |
| **Someone who copies a payment header** | Nothing | Replay it (balances only go up; an exact repeat of the latest one gets its key again only with the request code, and earns no commission) or spend it (it needs the creator's signature too) |

Retries are safe. If a key response is lost, re-sending the same request within two minutes returns the same key free of charge. Only the latest payment, repeated exactly, counts as a retry: its balance and signature must be the latest the key server holds, and it must carry its request code if it had one or was paid from credit signed ahead. The app always sends a code, so only the payer (and the key server) can retry its payments. Anyone else who has seen the signature, such as a watchtower that is handed it with a channel's close, cannot. A made-up header, an older balance, or the latest signature without its code is refused. A retry is not a sale: the key server counts no key sold, credits no referring site, and records no referrer for the channel. A seeder counts no segment sold. Any higher balance is charged, so a sponsoring site can't use retries to pay once for many viewers, and can't use them to earn commission twice. (Audit 2026-12-22, F1 and F2: before this, any header naming a known channel id was served, and every retry credited the referring site again.)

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

**In the browser** (`scripts/channel-smoke.ts`, 26 checks, against the running demo):
- **A viewer on Commons** watched Kit Fox's 32-second video: 8 keys at 2 sat, all paid by signature. That was one channel open, then a close when the video ended. Total 19 sat for 16 sat of keys.
- **Prepaying the whole video:** one signature prepaid a whole channel, which holds 16 keys (32 sat) however short the video, so it covered all 4 keys of the video. The viewer left part-way and paid only for the keys used, plus fees; the channel was then forgotten and its change stored in the wallet. Closing the tab instead gave the rest of the channel to the creator at pagehide (the next visit has nothing to take back); a channel left by a crash is taken back only by the viewer's "Close all".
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

  A **watchtower** (`src/tube/watchtower.ts`) now covers a key server that is down. With the `channels.watchtower` option, the key server hands the tower, for each channel whose balance went up and that has been idle for `idleSec` (default 60 s) or is within `nearSec` (default 10 min) of its deadline, the close itself: a complete `/v1/swap` request at the latest balance with both signatures (`SpilmanReceiver.closeSwapRequest`), signed with the creator's tower-account key, to submit at expiry − `leadSec` (default 120 s, after the key server's own close). The tower's fee for a new channel is paid from the key server's purse; with no float, the channel is not watched until there is: it is tried again at each round, without asking the tower again until the fee can be paid (since 2026-12-23; before, a channel refused for want of float was never watched. A key server paid by channels now gets its float only as its sweeps come in, 10 minutes to 12 hours after its closes; test: `test/channel-decisions.test.ts`, "a channel the watchtower would watch ...", which failed before). The tower can only make the mint pay both parties their deterministic outputs, each locked to its owner. When the key server comes back, it finds the funding spent and recovers its outputs from the mint (NUT-09), and the viewer does the same (test `a watchtower closes the channels of a key server that died`). A rerandomized close is the same to the tower (it posts the swap, `rerandomize: true` included); the key server then reads the mint's `R` for the spent funding (NUT-07) and restores its outputs at the derived points (tested in `test/spilman-rerandomized.test.ts`). A blocked ordinary channel cannot be closed by the tower either.
- **Earnings arrive after close.** Money in open channels isn't spendable yet, so commission payouts to sites (Phase 6) wait for a close, and since 2026-12-23 for the key server's sweep of its part, 10 minutes to 12 hours after it (amounts (a), below). A close made to raise cash is swept at once. When a site claims and the purse is short, the key server closes idle channels, but only **full** ones (every key of their capacity sold: the close takes nothing of the viewer's and leaves it no change; audit S6, decided 2026-12-23). A channel holding credit signed ahead, or simply not full, waits for its viewer's close, a give-away, or the expiry margin. Before, a viewer who signed ahead and paused for 20 s lost the unused credit whenever any site claimed, and the site earned commission on it. The cost: a claim raises cash only from full channels, so a payout can wait for the next close (test: `test/channel-decisions.test.ts`, "S6"). If a viewer's or site's channel is closed under them, their next purchase opens a new one and the old change is collected at once, within the viewing: that purchase waits for it a second at most, and a slow mint finishes it in the background (review R6, C5; tested). Until it is done the payer's queue waits on it, so the next keys can too, on a slow mint (review D1: the fix, a queue held only for record updates, is its own round).
- **State must survive restarts (E1, fixed in Phase 10).** Losing the latest signature loses the creator's money; losing the record of used funding lets one funding back two channels; losing how much prepaid credit was used lets it be spent twice. Each channel is now one row in SQLite (`src/lib/state-db.ts`), written durably before the key goes out (about 28 µs on an NVMe disk). A close the mint executed but the server never recorded is recovered from the mint (NUT-09), and the server's own wallet uses deterministic secrets (NUT-13), so a crash between the mint's answer and saving the proofs loses nothing (`test/persistence.test.ts`).
- **Money waits in channels.** A viewer's capacity (16 keys' worth per channel) is locked until close, at the end of the video. A viewing cut short by closing the tab gives it to the creator (see "Leftover channels"); only one the give-away did not reach (a crash) waits until the viewer chooses to take its change back. A site keeps 200 sat per creator it sponsors.
- **The draft is followed exactly, in both its modes (E5).** See "NUT-XX: what is exact" below. Still missing: its planned V3 extension.
- **Checking is CPU-bound in JavaScript (E2).** Use a native library in production, and let viewers sign ahead.

## Linkability: a channel per viewing, against a token per key

Privacy comes first: the app's default payment mode may change only to one shown to link nothing more than `online` (a fresh bearer token per key). `test/linkability.test.ts` and `test/linkability-paths.test.ts` are that test (the model is in `test/linkability-model.ts`). They run real viewings against local mints through the app's own purchase code (`KeySession`, `ChannelPayer`), record every request each observer receives (body, headers, its own answers to POSTs, time), and link two requests when they share something the observer can see or compute:

- **key server** (and a **seeder**, for the channels sold through it): everything in the requests it receives (channel ids, payment signatures, token proofs, keys inside secrets, keyset ids), plus everything it can derive from a channel's parameters: the funding and commitment outputs at every balance, their `B_`, secrets, `Y`s and keys (and, for a rerandomized close, the points the mint signed);
- **mint**: everything in its requests and its own answers (`Y`s, secrets, `C`, `B_`, `C_`, DLEQ values, keys inside secrets, keyset ids);
- **release agents**: the share payments they receive;
- **watchtower**: the uploads it receives;
- any of them **together** (key server + mint, seeder + mint, agents + mint, …);
- **clocks**: every decimal timestamp in a request (`setup_timestamp`, `expiry_timestamp`, a P2PK `locktime`), as its offset from the observer's own clock in 20 s steps. A device whose clock is off shows a different offset from everyone else's, every time.

Nothing is treated as the same for everyone by fiat. Each scenario runs a **crowd** of ordinary devices next to the device under test, and anything two devices share (the keyset every wallet uses, a key server's own key, the offset of a correct clock) is no link; anything only the device under test shows (a rare keyset, a fast clock) is. The ground truth is the activity each request was made for: viewing A, viewing B, a later page load, the top-up that funded the wallet, a final spend of everything left in the wallet. A link between two activities is what a mode must not add. Within one activity everything is linked by timing, in every mode, and is not counted. Links by connection (IP address) are out of scope: without Tor or OHTTP they link everything in every mode (GAPS V1). Requests a service makes on its own (the key server checking many channels in one restore) are split by activity first: their grouping is the service's choice and says nothing about who paid.

Results (the same on the 3338 mint and, rerandomized, on 3341; keyset games on a mint with two active keysets, `npm run mint:start:2ks`):

| links between activities | key server | mint | key server + mint |
|---|---|---|---|
| `online`: a token per key | none | none | none |
| `online`, clock 23 s fast | none | none | none |
| a channel per creator, reused (as V2 describes) | **A–B** | none | **A–B** |
| **a channel per viewing**, settled at its end | none | none | none |
| a channel per viewing, clock 23 s fast | none (was **A–B**, both views and the mint: fixed) | none | none |
| a channel per viewing, tab closed mid-viewing, change left | none | none | none |
| **two viewings cut short, the rest of each channel given to the creator at pagehide**, then a later visit | none | none | none |
| a wallet short of a whole channel: pays per key (until 2026-12-22 it opened a smaller channel, "halving") | none | none | none |
| `locked`, and `locked` with a clock 23 s fast | none (was **A–B** with the fast clock: fixed) | none | none |
| a key server offering one viewer a rare keyset | none (the offer is refused; that viewing pays per key) | none | none |
| paid seeder, its offer dropped mid-viewing (seeder, seeder + mint, all three) | none (the seeder's channel was left open: fixed) | none | none |
| release agents (agents, agents + mint) | none | none | none |
| two mints, A paid at one and B at the other | none | none | none |
| a sponsorship that ends mid-viewing | none | none | none |
| leftovers (below): "Close all" two cut-short viewings | **A–B, A–later, B–later** | none | **A–B, A–later, B–later** |

The watchtower links nothing in any row. Every scenario ends by spending everything left in the wallet, so a proof the mint had been shown before would link that spend; "viewing linked to the top-up" never occurs.

**Anonymity set.** Seven viewers watch the same video at once; the test compares, request by request, what the key server and the mint receive from each, with identifiers blanked and timestamps as clock offsets. Ordinary viewers look identical; so does one whose clock is 23 s fast (it did not, before the fix), and two who sign ahead with different budgets look identical to each other (they did not: the steps showed the budget; fixed). What still sets a viewer apart: signing ahead at all (an opt-in setting, said so in its label). A wallet too short for a channel no longer opens a smaller one (halving showed a low balance; review item 5): it pays that viewing per key, so to the key server and the mint it looks like an `online` viewer, not like a channel viewer ("amounts (c)" asserts the first; the anonymity set test still lists it as apart from the channel viewers).

What a channel per viewing takes:

- **A fresh channel for each viewing, never reused.** `KeySession` gives each viewing its own scope (`ChannelWant.scope`): its channels to the key server and to seeders pay for nothing else, and the end of the viewing (`KeySession.settleChannels`) settles every one of them, a seeder's included even if its offer has since been dropped.
- **A closed channel is forgotten** once its change is in the wallet, as a given-away one is, so the device keeps no list of viewings watched to the end. Before this, each stayed as a `closed` record of about 2.6 KB, and 1,929 filled Brave's localStorage for the origin (audit final Q1).
  - The exception is a channel whose change the wallet could not store (storage full). It stays, marked `unstored`, until the wallet has stored the change. If the page goes first, it counts as left over, and "Close all" fetches the change from the mint again. The load does not do this by itself, since that would tell the mint, and the key server with it, that the viewer of that viewing is back.
  - Likewise, a payment or top-up that a page left unfinished (its answer lost, or the page gone before its result was stored) keeps its inputs set aside, and is shown with the balance. It is settled with the mint only when the viewer clicks "Take it back".
- **Every channel is the same size**: 16 keys at the price (`CHANNEL_SEGMENTS`, `channelCapacity` in session.ts), however much of the video is left (a longer video opens the next channel as one runs out); not the viewer's budget, which would set viewers apart, and since 2026-12-22 not the rest of the video, which pointed the mint to candidate videos ("Amounts", below). The budget is enforced key by key, and what is unused comes back at the close. A wallet that cannot fund a whole channel pays that viewing per key (`ShortOfFunds`, found before any request to the key server); it used to halve the size until it could, which showed a low balance.
- **No clock of the viewer's.** The offer carries the key server's time (`now`); the channel's `setup_timestamp` is that, and its expiry counts from it. An offer without it is refused (`ChannelRefused`), as is one more than an hour from the device's clock. Locked proofs take their locktime from the key server's `Date` header (exposed to the page by CORS), and release-agent proofs round theirs up to the hour (`lockUntil` in locked.ts).
- **The wallet's own keyset.** The offer lists every keyset the key server accepts (`keyset_ids`: all the mint's active ones in its unit); the viewer funds in the keyset its wallet pays tokens in, and refuses an offer without it. Sweeps and refunds go into the wallet's keyset too, not the channel's (`outputKeysetId`). A refused offer costs nothing: that viewing pays per key.
- **Closed at the end of the viewing**: when the video ends, or when the viewer leaves it in the app. The close request goes as a give-away does (audit S5, decided 2026-12-23): two copies at once, each its own request (through OHTTP, its own encapsulation, padded to the same 1,079 bytes as a give-away's), with keepalive, no credentials and no referrer. The relay so sees a finished viewing's close and a closed tab's give-away alike, and the close still reaches the key server if the tab closes as it leaves. The key server closes once; the second copy finds the close running or done and gets the same answer, and the settle sweeps the change from the first good answer. What still differs at the relay is what follows: after a settle the page goes on, and sweeps its change at the mint through the relay a moment later (when there is change); after a give-away nothing follows. Test: `test/channel-decisions.test.ts`, "S5" (one copy, without keepalive, on main). The OHTTP client now sends every relay request as `prepare()` does, with no credentials and no referrer (its comment said so; the code sent the browser's defaults, a Referer header the relay could use to tell the two apart). The next viewing's funding waits for that settle (`ChannelPayer` runs them in order), so nothing of A happens after B has begun: the settle is queued as the viewer leaves, and from then on the payer buys nothing more for A, a key or a seeder's segment still in flight included (review R7, R8). **A viewing cut short** (the tab closed) gives the rest of its channels to their receivers as the page goes, and the device forgets them ("Leftover channels", below).
- **The change comes back without a trace.** The sweep's outputs are fresh and are never shown to the mint before they are spent (no NUT-07 on them). Proofs restored after a crash are swapped for fresh ones instead (`ViewerWallet.adopt`).
- **The watchtower never sees the pace.** It gets a channel's close only once the channel is idle (default 60 s) or its deadline is near (10 min): for a per-viewing channel closed while the viewer is there, never. A full channel goes at half its life, whenever it filled (review R10, C3): its payer may still be watching, on its next channel, and when it filled would show the pace. The trade: a key server that dies between a channel filling and its half-life, and stays down past its expiry, loses that channel's 16 keys' worth.

The test also found a link in `online` itself: payment tokens carried the proofs' DLEQ proofs (NUT-12), which let the key server and the mint, together, tie a token to the swap that made it. `online` tokens are now sent without them. **Locked-mode and release-agent tokens keep theirs**: the key server and the agents accept those proofs offline only because the DLEQ shows the mint signed them (`acceptLockedProofs`, `checkSharePayment`); stripped, `test/locked.test.ts` sells 0 of 3 keys and `test/release.test.ts` finds no agent whose share fits. The swap they point to is the viewing's own prepay (a purse never outlives its `KeySession`), so they link nothing across viewings (the `locked` and release-agent rows). Channel funding proofs carry DLEQ for the same reason (the draft's offline check) and point to the viewing's own funding swap.

What the test does not count:

- **Amounts outside the viewer's payments**: a locked-mode purse, release-agent shares, a site's sponsorship, a seeder's price, Lightning top-ups and payments (the top-up amount is the invoice's; what its split shows is counted below). Amounts of the viewer's own payments, in `online` and channel mode, are counted since 2026-12-22 (next section).
- **Timing** beyond one activity, and the network: out of scope (OHTTP or Tor for the network).

### Amounts and denominations (review items 4 and 5, 2026-12-22)

Amounts are not identifiers (two 8-sat proofs look the same), but the mint sees the amount of every input and output of every request, and they can point somewhere. The model records them (`test/linkability-model.ts`: inputs by `Y`, outputs by `B_`) and the test measures three things, each failing first on the code before (commit "test: amounts and denominations count as observations"). Numbers below are what `npx tsx --test test/linkability.test.ts` prints on the 3338 mint (input fee 100 ppk): "before" at that commit, "now" after the changes. The crowd of (b) and (c), and the catalogue, run on the plain mint only: a rerandomized close moves the same amounts (the recorded viewings of (a) match the same prediction on both, as does the short-wallet test of (c)).

**(a) What a viewing pays points to candidate videos.** The model predicts what the mint sees of a viewing: in `online`, one token redemption per key (`pay 2` at 1 sat a key: the price and the redemption fee); in channel mode, each channel's close (its funding amount and output split) and the key server's sweep of its part, which shows that part exactly. Until 2026-12-23 the key server made that sweep at once, so the mint could tie it to the close by timing; it now makes it later, at its own moment (below), and the model counts the close alone (`Sizing.sweepLater`). The test checks the prediction against recorded viewings of two videos (4 keys at 1 sat; 20 keys at 2 sat, two channels) in both modes and every ending: watched to the end, left in the app (settled at what was bought), and cut short (tab closed, given away), on the plain and the rerandomized mint ("amounts (a): what the mint sees ..."). It then counts, over a synthetic catalogue of 10,000 videos, how many videos would show the mint the same thing: the viewing's anonymity set. The catalogue is an assumption, stated in `catalogue()`: lengths log-normal, median 6 minutes, σ = 1.2 (10% under 77 s, 10% over 28 min), clamped to 8 s – 3 h, in 4-second segments (median 90; 6.4% of videos under 16); prices 1, 2, 3, 5 or 10 sat a segment for 40, 25, 10, 15 and 10% of videos. A viewing that ends early is counted after each number of keys, each video weighing the same. Two measures: **grouped**, all of a viewing's requests together (the model's rule: within one activity the mint can group requests by timing), and **per request**, the single most telling one.

| anonymity set (videos of 10,000) | watched to the end | left in the app | tab closed (given away) |
|---|---|---|---|
| `online`, grouped | median 8 (60.5% of viewings narrowed to 10 or fewer) | median 1,519 (0.1%) | median 1,519 (0.1%) |
| channel, sized by the rest of the video (before), grouped | the same as `online` | median 1,101 (6.2%); **narrower than `online` for 93.6% of viewings** | the same: **93.6% narrower** |
| channel, 16 keys always, swept at once (2026-12-22), grouped | the same as `online` | **the same as `online`** (0% narrower) | median 1,581 (0.1%; 0% narrower) |
| **channel, 16 keys, swept later (now)**, grouped | median 24 (30.2%): wider than `online` | median 1,566 (0.1%; 0% narrower) | median 1,581 (0.1%; 0% narrower) |
| `online`, per request | median 2,532 (p10 996): a token shows the price only | the same | the same |
| channel before, per request | median 340 (p10 88); narrower than `online` for 99.8% | median 2,378 (p10 346); 99.8% | median 2,378 (p10 346); 99.8% |
| channel, swept at once (2026-12-22), per request | median 317 (p10 79); **narrower for 100%** | median 2,378 (p10 930); **87.8%** | **the same as `online`** (0% narrower) |
| **channel now, swept later**, per request | median 1,004 (p10 121); **still narrower for 100%** | median 2,378 (p10 956); **84.9%** | **the same as `online`** (0% narrower) |

Fixed: with every channel 16 keys at the price, its funding says nothing about the video's length or how far in the viewer is, and a channel given away (closed at its whole capacity) shows the mint nothing a token does not. Grouped, channel mode now shows no more than `online` in every ending (asserted: "amounts (a): over a catalogue of 10,000 videos ..."), and given away, no more request by request either.

**Open** (a `todo` test, "amounts (a), open"): request by request, a channel that ends below its capacity (watched to the end, or left in the app) shows the mint something of how many keys were bought on it, in its close's split (and, until 2026-12-23, exactly, in the key server's sweep right after it). Grouped, `online` shows that too (every key's token), so this matters only if the mint cannot group a viewing's requests by timing; the model assumes it can. Measured:
- **Paying the channel up** to the next power of two keys: per request median 1,030 (end); costs the viewer 2.2 keys per viewing on average, unwatched; grouped it is better than `online` (median 32). **Paying it up in full**: per request the same as `online`; 7.5 keys per viewing (end), 8.0 (left).
- **The key server sweeping later**: built (decided 2026-12-23). The draft's privacy section recommends delaying the second stage, and warns that batching creates associations. The key server now sweeps its part of each close at its own random moment, 10 minutes to 12 hours after it (`channels.sweepDelaySec`, uniform, from `crypto.getRandomValues`), each channel's in its own swap, one sweep at a time, never several channels' together (one swap would show the mint they are one receiver's). Checked before building: the receiver's commitment outputs are P2PK to its blinded key with no tags (`spilman/channel.ts`), so they carry no locktime and no refund path, and waiting puts nothing at risk; the one limit is the keyset's `final_expiry` (NUT-02), and each sweep is done a day before it. Pending sweeps are kept in the key server's state db (the channel's row, with its proofs and due time; the row has no expiry until swept) and survive a restart; one found overdue at start-up gets a fresh delay of 10 to 20 minutes of its own, so a restart does not sweep them together. A sweep that fails is looked up at the mint: spent (the swap went through and its answer was lost, or the service stopped before saving), it is done, and the purse restores its deterministic outputs at start-up; otherwise it is tried again after a fresh delay, never sooner than a minute. A close made to raise cash for a site's claim (`closeIdle`, full channels only) is swept at once: all of a full channel is the key server's, so its sweep shows nothing its close and funding do not. So is `closeAll`. A watchtower's close, found when the key server comes back, goes through the same later sweep.
  Measured (the table above): watched to the end, the per-request median set is three times larger (1,004 against 317; p10 121 against 79), but every viewing is still narrower than `online` request by request; left in the app, the median is unchanged (2,378; p10 956 against 930) and 84.9% of viewings are narrower than `online` (87.8% before). Grouped, watched to the end, median 24 against `online`'s 8. No viewing is narrower than when swept at once (the close's observation is the same, less the sweep). The mint sees one service swap per channel at the close instead of two (the linkability test's "mint requests per viewing"). It stays a `todo`: the close itself still narrows.
  Trade-offs. Money: the key server's income from channels reaches its purse 10 minutes to 12 hours after each close, so a site's claim can find the purse short (503, try later) for longer, and a new key server has no float for the watchtower's fee until its first sweeps (a channel refused for want of float is now tried again at each round: the watchtower paragraph above). Privacy: the benefit depends on how many closes the key server makes within the window; with few, the mint can still match a sweep to its close by amounts (the close's outputs include the sweep's inputs), and the model assumes it cannot. A paid seeder's receiver still sweeps at once (the option is there; the decision covered the key server).
  Tests (`test/channel-decisions.test.ts`, "amounts (a)"; each failed on main, where the key server swept at the close: `{ purse: 3, swaps: 2 }`, then 2 and 1 sweeps at the closes): a key server's close is not followed by its sweep, and its part waits 10 minutes to 12 hours; two viewings settled together are swept alone, each its own swap, one at a time, after their closes; a pending sweep survives a restart, and one found overdue gets a fresh delay; a crash in a later sweep loses nothing (the restarted key server has the money; a guard for the new path); a channel refused by the watchtower for want of float is watched once float comes in (failed before: never watched). `channel-guard.test.ts`: the watchtower's close, recovered by the restarted key server, is swept later. Test key servers that check the purse right after a close sweep at once (`sweepDelaySec: [0, 0]`): `channel`, `multi-mint`, `persistence`, `shutdown`, `spilman-rerandomized`. The linkability test now models the key server's sweep as later (`appSizing`), and its catalogue test asserts the improvement over sweeping at once.
- **A mint that hides amounts** would end it; no Cashu NUT does.

**(b) Following a proof by its amount** (item 4: the key server and the mint together follow change denominations from one funding or payment to the next). A proof's amount is visible when it is made and when it is spent. For each request of a viewing, the test counts the activities that held an unspent proof of each amount it spends at that moment (the follow set), and the activities that could have supplied all its inputs together; a set of 1 is a link. The crowd is **16 wallets** (top-ups of 200 to 10,000 sat, the round amounts people pick: 1,000 ×5, 2,000 ×3, 500 ×3, 200, 3,000, 5,000, 10,000), all topped up before any viewing, then each watches two videos, all at once; the device under test is topped up with 4,096 sat. Why 16: with the other scenarios' crowd of 2, most amounts are held by one to three activities, so every wallet looks followable and the measure says nothing about the amounts; with 16, an amount every wallet makes is held by 8 to 17 activities, and one few make stands out at 1 or 2.

| follow set (activities) | channel: device under test | channel: crowd (16 wallets) | `online`: device under test | `online`: crowd |
|---|---|---|---|---|
| before | **2** (it spends its one 4,096-sat proof; one other wallet, topped up with 5,000, also holds a 4,096) | 8 to 16 (median 11) | **2** | 8 to 13 (median 10) |
| 16-key channels only (step 1) | 2 | 3 to 16; **one crowd wallet linked to its top-up** (it paid a channel with its 8 and 16 together: only its top-up's odd amount, 3,000 = … + 32 + 16 + 8, held both) | 2 | 3 to 14 |
| **now** (standard amounts, one proof per funding) | **17** | 10 to 17 (median 15 to 17 over three runs) | **17** | 7 to 14 (median 9) |

No link, for any wallet, in either mode (asserted; the device under test must be followed to at least 4). The numbers vary a little from run to run: the 17 viewings run at once, so what each wallet holds when another spends varies, and in `online` the library picks a token's proofs at random (channel funding is deterministic now). It took two changes to the wallet (`src/lib/viewer-wallet.ts`):
- **Standard amounts.** A top-up (and a token received) is minted as proofs of at most 64 sat (`STANDARD_PROOF_CAP`), the rest in powers of two; never one large proof few wallets hold, so neither it nor its change (2,048, 1,024, ...) can be followed. A top-up that would need more than 500 outputs (over 32,000 sat) raises the cap to the next power of two for that top-up.
- **One proof per funding.** A channel's funding spends the smallest single proof that covers it with its fee, or else the largest proofs, as few as cover it (`inputsFor`). Several small proofs spent together (the pieces of a top-up's odd amount) can show which top-up they came from; one proof, or several of 64, which every wallet holds, cannot. `online` tokens keep the library's selection (exact amounts where the wallet has them).

**(c) The wallet itself.** Halving: a wallet of 10 sat watching an 8-key video opened a 4-key channel, a size that shows a low balance; now it opens none and pays per key, and the key server receives exactly what it receives from an `online` viewer with the same wallet ("amounts (c)"; the funding check comes before any request to the key server). An unusual composition: the device under test above, topped up with 4,096 sat. Before, its first request (`in=4096 out=1,2,4,...,2048`) was one no other viewer made, in both modes; among 17 viewers of the same video, channel mode showed 5 distinct sequences of amounts (5 for the second video), `online` 8 (4). Now every request it makes is one an ordinary viewer also makes (asserted), and in channel mode 17 viewers show only 2 distinct sequences per video (6 others look exactly like it). In `online`, whole viewings still differ (6 and 4 distinct): the sequence of per-key swaps reflects which small proofs a wallet holds and the library's random selection. It sets no viewer apart more than any other (asserted: the device under test is no less like the others than the crowd's least alike), but it is a fingerprint of the wallet within one viewing. Open, `online` only, weak.

**What it costs:**
- **A closed tab gives a whole channel.** A channel given away is 16 keys' worth less what was bought on it, also on a short video or a video's last channel, where it was the rest of the video: over the catalogue, 8.0 keys (23.2 sat) on average per viewing cut short, against 7.0 (20.4 sat); for videos under 16 segments, 10.5 keys (30.6 sat) against 4.6 (13.0). Still at most 16 keys' worth (the cap the user chose).
- **Money locked while watching**: 16 keys' worth per channel (163 sat at 10 sat a key), whatever is left of the video. A viewing's first channel opens only if the wallet can fund every channel the viewing may need (the rest of the video, as far as its budget goes); a wallet that cannot pays the whole viewing per key, `online`'s mint load, and never switches from a channel to tokens part-way, which would show the key server a balance threshold (review R9). Money spent elsewhere meanwhile (another tab, or a paid seeder's channel, which the reservation does not count) can still leave it short at its next channel: it then stops, as an online viewer who runs out does. Paid seeders are paid by channel in channel mode only (review R4). Since 2026-12-23 they also take a fresh token per segment, which `online` viewers may turn on (opt-in: it shows the mint which seeder; SEEDING.md, "Token-paid seeders"). Free mirrors still serve every mode.
- **Mint load**: a viewing watched to the end of a video whose length is not a multiple of 16 keys now has change in its last channel: one more swap (the viewer's sweep; a 4-key video takes 4 swaps instead of 3; the 64-key viewing of PERFORMANCE.md is unchanged). The opt-in check after a give-away asks 5 restores instead of 3 (more commitment outputs to look for). A top-up is still one mint request, with about one output per 64 sat (157 for 10,000 sat, against 5).
- **Fees**: about one input fee per 10 proofs spent together (100 ppk). Spending one proof per funding costs nothing more. Moving the whole balance out at once (a token of everything, or a large Lightning payment) spends every proof: about 16 sat for 10,000 sat held in 157 proofs, against 1 sat for 5.

### Leftover channels: decided (2026-12-22): smaller channels, and the rest given to the creator at pagehide

A viewing cut short (tab closed, reload, crash), probably the commonest end, used to leave its channel open with its unused money in it, and every way of taking that money back shows someone that the viewer of that viewing is present at that moment (the options, measured, are below). The user chose: **smaller channels, and what is left given to the creator when the tab closes.** Nothing is taken back, so nothing links.

**What the app does** (`src/web/give-away.ts`):

- **A channel holds 16 keys** (`CHANNEL_SEGMENTS`, was 64; since 2026-12-22 always 16, even on a short video or a video's last stretch: "Amounts", above). That is the most a closed tab costs: the unused part of the viewing's last channel, at most 16 keys' worth, to each receiver (the key server, and each paid seeder bought from). A channel too near its expiry to pay from is closed within the viewing before the next one opens, and an offer of channels shorter than 15 minutes is refused (that viewing pays per key), so neither a short lifetime offered, nor a key server that also refuses closes, nor a device clock up to an hour off, multiplies it (review R2, C2). Every viewer uses the same size; a longer video opens the next channel as one runs out.
- **While the video plays**, after each payment, the give-away of any new channel of the viewing is made ready: the payer's close request (`POST /channel/<id>/close`) with a final balance of the channel's **whole capacity**, already encapsulated for the OHTTP relay (`OhttpClient.prepare`, routed exactly as the app's other requests to that server: through the relay; directly only where the viewer turned OHTTP off; not at all where OHTTP is required and the server has no gateway). A page that is going cannot wait for an encapsulation, so it is done in advance.
- **At `pagehide`** (and Chromium's `freeze`: a hidden page about to be frozen, after which it may be discarded with no `pagehide`), each ready channel of the viewing **with something left in it** (capacity above what was used) is forgotten (its keys and funding leave storage first) and its request is sent in one synchronous call: `fetch` with `keepalive`, `credentials: 'omit'`, no referrer, **twice** (two separate encapsulations, so no gateway takes the second for a replay; measured below). Its answer is lost with the page. Not `visibilitychange`: switching tabs is not leaving, and would give away the channel of a viewing that goes on.
- **Full channels are forgotten at `pagehide` with nothing sent.** A long viewing has a full channel for every 16 keys, and they stay open until the viewing ends (nothing closes a channel when it runs out). A full channel's last balance is its capacity, so the viewer has no change in it, and neither a give-away nor the opt-in check below could bring anything back. The key server holds that balance and closes the channel itself before it expires (or a watchtower does), as it closes any channel, and is paid then. With the opt-in check on, only channels with something left are kept for a check. One exception: a channel whose last payment's request got no answer (a network error) may be full only by the payer's count, so it is given away like one with something left; the give-away at its capacity pays the creator that key (audit 2026-12-22, RS4: before this, the key server closed it one key short, and that key's value stayed at the mint, uncollected).
- **Within the page's keepalive budget, newest first.** Keepalive requests in flight from one page share 64 KiB of body (Fetch standard; measured in Brave, where a give-away through OHTTP is 1,079 bytes); a request past it fails without a word. The room goes to the newest channels first (the newest is the one with money left): one copy of each, then second copies while they fit, within 60 KiB less what an earlier `freeze` may still have in flight. In practice one channel per receiver has something left, so both copies always go. A channel that does not fit at all stays on the device, like one whose give-away was not ready yet. (Audit 2026-12-22, F5: before this, every open channel of the viewing went, oldest first, two copies each; after 30 channels, about 32 minutes of 4-second segments, the newest channel's give-away never left the browser, and the device had already forgotten it.)
- **The key server takes the final balance as a payment** (a balance above the latest signed one is checked like any payment) **and closes at it**, as at any close: the creator gets the whole capacity. The second copy finds the channel closed and changes nothing (one close, one credit: `test/channel-giveaway.test.ts`).
- **The referring site gets its commission on all of it.** The key server records, from the channel's first paid key, the site named in `X-PPK-Referrer` and its percent (`X-PPK-Commission`, capped by the creator's terms, as for every key), and on a close above what was sold that the payer asked for (its give-away, or its own close at a balance it signed ahead) credits the site that percent of the difference, in the current commission epoch. A close the key server chose (the expiry margin, `closeAbove`, a close found at the mint) that keeps credit signed ahead earns the site nothing on it (audit S6: `onClosed` says who asked). The give-away itself carries nothing about the site: the record was made from headers every key request of the viewing already carries. Sponsored viewings need no change: the site pays through its own channels and closes them cooperatively at what it used.
  - **Only while every key on the channel allows it** (audit S2, decided 2026-12-23). The record keeps the lowest percent seen over the channel's paid keys, and drops to none once a paid key names another site or no site, or comes from a video whose terms exclude this site. Before, the first key's site and percent held for the whole channel: a modified page buying video A (site allowed, 10%) and then video B (site excluded) on one channel credited the site 10% of B's surplus. It costs nothing (every key request carries these headers) and changes nothing the viewer sends. Test: `test/channel-decisions.test.ts`, "S2" (5 of 6 cases failed on main: 200 msat credited where 0 or 100 are due).
- **The viewer keeps nothing** of a channel given away: never paid from, settled, recovered, or counted as left over again, and no record on the device that ties it to the viewing (unless the viewer turned on the opt-in check below).
- **"Close all and take the change back"** stays, as the viewer's explicit choice, for channels the give-away did not reach: a page that crashed or was killed without `pagehide`, or one closed while a channel was opening (before its give-away was ready). Its note says that taking them back tells the mint and those creators that the viewer of those videos is back, and that they are one viewer. The channel-mode label says that closing the tab mid-video gives up to 16 keys' worth to the creator.

**What it links** (`test/linkability.test.ts`, plain and rerandomized). With a site, too ("viewings through a site, cut short and given away"): the site is an observer (the page loads it serves, and what the key server says it is owed, with commission epochs off, the most it could learn), and the referral headers count as identifiers; every viewer of the crowd comes through the same site. No link for the site, the site and key server, or the site, key server and mint; the site is credited 10% of both channels in full (3,200 msat for two channels of 16 sat, 2 keys used in each). Without a site ("viewings cut short, their channels given to the creator at pagehide"): two viewings cut short and given away, then a later visit (page load, "Close all", a third viewing): **no link** for the key server, the mint, both together, or the watchtower; the same as a per-viewing channel that ended normally. Nothing about A or B is sent after the give-away; the key server closes each at its full capacity; nothing is uploaded to the tower; "Close all" finds nothing. The model keeps every channel the device ever stored, so what an observer can derive from a forgotten channel still counts.

**Measured** (`scripts/bench-channel-size.ts`, 2026-12-22): a full viewing of 64 four-second segments at 1 sat, in channel mode, through the app's `KeySession` and `ChannelPayer` and an OHTTP relay and gateways, against the 3338 test mint behind a proxy that holds every mint request 150–300 ms (the viewer's and the key server's); a player model that keeps 8 s buffered (as `maxBufferLength: 8` in the app) and plays in real time; 3 runs, the sizes side by side:

| keys per channel | first frame (median) | rebuffers | stall time | channels per viewing | mint requests per viewing (viewer + key server) | most left in a closed tab | each key, median / slowest |
|---|---|---|---|---|---|---|---|
| **16** | 366 ms | **0** (all runs) | 0 ms | 4 | 4 + 26 | 15 sat (up to 16 while a channel opens) | 13 / 456 ms |
| 32 | 419 ms | 0 | 0 ms | 2 | 2 + 18 | 31 sat | 12 / 411 ms |
| 64 | 380 ms | 0 | 0 ms | 1 | 1 + 14 | 63 sat | 11 / 388 ms |

The slowest key is one that opens a channel (a funding swap at the slow mint, through the relay): under half a second, against 8 s of buffer, so opening a channel every 16 keys adds no rebuffering. No early opening of the next channel was needed (it would leave two channels open, and so up to 32 keys' worth). First-frame differences are within run-to-run noise (366–470 ms for 16). With a far slower mint, every request held 1–2 s (`--delay 1000-2000`, one run), still no rebuffering at 16: the slowest key took 2.1 s (1.5 s at 64), within the 8 s buffer; the first frame (one funding swap either way) took 2.1 s at 16 and 1.4 s at 64, a difference of the random delay, not of the size.

The cost is mint load: 4 channels instead of 1 for a 64-key viewing, so 12 swaps and 8 read-only restores instead of 3 and 2 (`scripts/measure-viewing.ts`; about 171 swaps an hour of viewing instead of 45, against about 1,500 in `online`). See PERFORMANCE.md.

**What is left:**

- **A give-away that never arrives** (both copies dropped, the relay or the key server down at that moment, or the gateway's key rotated since the request was encapsulated): by default the viewer has forgotten the channel all the same. The key server closes it before expiry at the last balance it holds, as for any idle channel, and the viewer's change stays unclaimed at the mint. The viewer loses at most the same 16 keys' worth; the creator gets less. Nothing is sent later, so nothing links. The page cannot learn whether it arrived without staying, so it does not try. A viewer who minds can turn on the check below.
- **A give-away that comes after the viewer's own close** (review C1): a tab closed while the viewing's settle is under way. The key server is already closing at what was used, so the give-away changes nothing, and the device has forgotten the channel: its change stays unclaimed at the mint, for neither the viewer nor the creator. Kept instead, it would be taken back later, which links. The app settles as soon as every key of the video is bought, a buffer's length before its end, which makes this rare; the channel-mode label says it.
- **A page restored from the back-forward cache** after `pagehide`, or thawed after `freeze`, has given its channel away; the viewing goes on with a new channel (in the same viewing: no new link). The cost is again at most 16 keys' worth.
- **A crash, or a mobile browser killing a hidden page without `freeze`** (Safari has no `freeze`): no give-away; the channel waits for "Close all" (which links, and says so) or for the key server's close before expiry.
- **Several tabs.** The tabs of the app share the wallet and the channels in `localStorage`, each item under a key of its own (`src/web/local-store.ts`): each channel (`tube-channels:<mint>#<id>`), each proof, each Lightning payment in flight. A tab writes only the keys of what it opened, changed, spent or forgot, at once; nothing is a shared list that a tab reads, merges and writes back. So a tab closed (or a payment made in it) never erases another tab's changes, even at the same moment. History:
  - Audit 2026-12-22, F6: each tab wrote its whole list, so closing one tab mid-video erased the channel another tab had open, and if that tab then died without `pagehide`, its change could not be recovered. The fix then (6761229) had each tab read the one entry again, merge in only its own changes and write it back, all at once.
  - Re-audit, R1: that is atomic within a tab but not across tabs. Chromium gives each tab's renderer its own copy of `localStorage`, and another tab's write reaches that copy later, as a message. Two tabs writing at the same moment (a window with two tabs closed; two payments answered together) each merged into the same old copy, and the second write erased the first: change lost, a spent proof back, a channel given away back as open. With a key per item, the two tabs write different keys. A Web Lock around the merge would not do: it is asynchronous, and `pagehide` cannot wait for one. Measured: `test/cross-tab-stress.test.ts` (Chromium's copies modelled, 300 rounds; real payments in 4 tabs; and in Brave, rounds of three tabs closed together and of payments answered together).
  - A tab does not see what other tabs added after it loaded (a channel another tab opened, its change) until the next page load; it does see what they removed or changed in what it holds. Each change in a tab starts by dropping the proofs other tabs spent and the channels they forgot, and by taking their version of a channel they changed (a give-away kept for the check, say). So a tab opened earlier does not count another tab's given-away channel as left over, "Close all" there does not close it again, and it is never written back (re-audit, R4).
  - A viewing that is still going on, in any tab, holds a Web Lock named `ppk-viewing:<scope>` (`src/lib/viewing-lock.ts`), from its first channel payment until it settles (the video ends, or the viewer leaves it) or its page goes, when the browser drops it. "Close all", in any tab, skips the channels of every viewing whose lock is held: a tab opened earlier knows such a channel, but no longer closes it under the viewing (before, the viewing then had to open a new channel). Left-overs of a page that crashed or was closed have no lock, and "Close all" still takes them back. The lock is local to the browser; nothing about it is sent. A page without Web Locks (not a secure context) holds none and skips nothing.
  - A crash between two writes of one change (they are separate keys) leaves at worst a spent proof listed, which the mint refuses when it is offered; change is written before what it replaces is removed.
  - Data from before (one entry per wallet or per mint's channels) is moved into the items' keys when a page loads, then the old entry goes. Each item is moved once (`moveOnce`).
    - The move is recorded in `<key>#!moved`, as a 64-bit hash of each item's id, never the secret itself.
    - A tab still running the old code may write its stale list to the old entry later. Only what that list holds that was never moved is taken: its own new proofs and channels.
    - Nothing the new code has spent, given away or forgotten comes back (audit final M1, FS1; `test/migration.test.ts`).
  - A settle waits at most 30 s for each key server's answer (`ChannelPayerOptions.timeoutMs`). A key server that never answers cannot hold a viewing's lock for the page's life: the close then asks the mint, and what is left is for a later settle (audit final FS6).

#### Two copies of each give-away (measured)

`scripts/giveaway-smoke.ts --trials 50 --loss p`, in Brave: a proxy in front of the relay cuts each POST to it with probability p; 50 tab closes with one copy, 50 with two:

| p | one copy arrived | two copies arrived |
|---|---|---|
| 0.1 | 50 of 50 (6 requests cut) | 50 of 50 (11 cut) |
| 0.3 | 45 of 50 (23 cut) | **50 of 50** (37 cut) |

The browser already retries a keepalive POST once when its connection is cut, so one copy is lost only when both tries are (p², 9%; measured 10%); two copies only when all four are (p⁴, under 1%). Against an outage of the relay or the key server at that moment, both copies fail together: the second copy helps only with losses that are independent. Everyone sends two, so it sets no one apart; the key server sees the same request twice at the end of the viewing (the linkability scenarios above run with two). Since the S5 decision a finished viewing's close goes twice too, the same way, so the two endings look alike to the relay; it costs one more request per finished viewing (the key server answers it from the close already done).

#### Opt-in: "Check later that money left in a closed tab reached the creator"

Off by default; the default behaviour is the one above. With it on (Network & wallet), a channel given away is not forgotten: it is kept as `given` (never paid from, settled, counted as left over, or touched by "Close all") until its check, due at a random moment between 10 minutes and 12 hours after the channel's expiry, by which time the key server must have closed it. The check (`ChannelPayer.checkGiven`) asks the mint alone, through OHTTP: NUT-07 on the funding, NUT-09 restore of the viewer's commitment outputs. If the give-away arrived, it finds nothing of the viewer's; if it was lost and the key server closed at the last balance, it sweeps the change back; if nobody closed it, it refunds after expiry. Then the record is forgotten. Checks run one at a time while the app is open (`scheduleChecks`): each alone, minutes after the page loads and at least 10 minutes after the last, never while a viewing is busy. Checks together would link their viewings to each other, as "Close all" does.

**When a viewing is busy** (audit S4, decided 2026-12-23). A check next to a viewing lets the mint see the two together in time, which links the checked viewing to the current one. Before, only a video playing in the tab counted, so a paused video counted as idle, and a check queued on the payer behind a viewing's settle ran right after it. Now a viewing is busy from its start (before its first key) until 10 minutes after its last payment or settle, whether its video plays or is paused, in any tab of the app (`web/viewing-activity.ts`). A viewing in progress holds a Web Lock (`ppk-activity:<id>`) until it settles, or until its page goes; the time of the last payment or settle (a key, a channel's funding, a prepaid batch, a paid seeder's segment, a viewing's settle, the settle of channels left from an earlier visit, "Close all") is kept in one `localStorage` entry. Nothing about either leaves the device. The scheduler asks before it picks a channel, and the payer asks again inside its queue, right before the check asks the mint, after whatever the queue held first; busy then, the check is not run, and is tried again later. A viewing's lock is not taken again by a late event after it ended (the same trap as review R7, which is fixed: its tests pass). The cost is checks later: none while a viewer keeps a video open, paused or not. The check is opt-in and already waits hours; a lost give-away's change waits at the mint, recoverable, until it runs. Left: a viewing that starts in the second or so a check's requests are in flight (after the last ask) is still seen next to it. Tests: `test/channel-decisions.test.ts`, "S4" (the scheduler and real-payer tests failed on main: the check ran right after the settle; the tracker's tests failed for want of the module).

**Several tabs.** Every tab of the app runs the scheduler over the same stored channels, so the tabs keep their checks apart (audit 2026-12-22, F7: before this, with two tabs, checks of two viewings came within 10 minutes of each other in about half the runs, often seconds apart). Each check runs holding a Web Lock (`navigator.locks`, shared by the origin's tabs; a tab that finds it held tries again later), and the tabs share, in one `localStorage` entry, when the last check ran and which channels are being checked. A tab reads that entry before each check, and no check starts less than 10 minutes after the last one ended, whatever the number of tabs. A channel another tab has checked (and so forgotten) is no longer in storage, and is not checked again.

**No Web Locks, no checks** (re-audit, RS1). A page served without Web Locks (not a secure context; https and `localhost` are) could keep the tabs' checks apart by the shared time alone, and two tabs waking in the same second (Chromium aligns hidden tabs' timers) would both check: two viewings linked. Privacy first: there, the setting is off and greyed out, whatever is stored, its label says why, nothing is kept for a check (`GiveAway` keeps nothing), and the scheduler runs no check at all (`scheduleChecks`, `checksPossible`). Test: `test/check-later.test.ts` "RS1".

**Turning it off** (audit 2026-12-22, S1: before this, the checkbox only changed the setting; the scheduler ran whatever it said, and the records stayed). The scheduler checks nothing while the setting is off; each tab reads the setting as stored, so turning it off in one tab stops all of them. Turning it off forgets at once every channel kept for a check: in every tab's memory, and in storage, whichever tab kept it, also one a tab still holds as open because another tab gave it away after it loaded (re-audit, R2). It also forgets the time of the last check. Nothing about those viewings stays on the device and nothing more is sent about them. A check already under way finishes (a few requests, within a second or so). Give-aways made while it is off are forgotten as usual. A tab closing at the very moment the setting goes off may not see it yet, and keep its channel (re-audit, RS2): the app forgets kept records again 3 seconds after the setting goes off, at each page load while it is off, and at each of the scheduler's ticks while it is off, so such a record is never checked and does not stay. The label says what turning it off does.

What it links (`test/linkability.test.ts`, plain and rerandomized):

| | key server | mint | key server + mint | watchtower |
|---|---|---|---|---|
| two viewings given away, each checked alone later (the give-away arrived) | none | **A–checkA, B–checkB** | **A–checkA, B–checkB** | none |
| a viewing whose give-away was lost (the key server closed at the last balance), checked later: the change comes back | none | **A–checkA** | **A–checkA** | none |

Never A–B. The mint alone links each viewing to its check even when nothing was lost: the check asks about the funding proofs (NUT-07), which the key server's close spent at the end of the viewing. A check that only restored the viewer's outputs would show the mint nothing it had signed when the give-away arrived (only the key server and mint together would link it), but it could not then tell an arrived give-away from a channel nobody closed, which only a refund after expiry recovers (a key server down from the give-away to the expiry); the check asks. **Decided by the user (2026-12-22): keep the question**: only viewers who chose to protect that money turn the check on, and the key-server outage is the loss it guards against. While watching, a viewer with the setting on sends the key server and the mint exactly what one with it off sends (identifiers blanked: "check later does not set a viewer apart while it watches"); what sets it apart is the check itself, later, which the mint sees as one more restore of a channel's outputs, and the key server and mint together can tie to the viewing. The device keeps a record of each such video (its channel) until the check, or until the viewer turns the setting off. The setting's label says all of this. No viewer-chosen channel size is offered as protection: a size other than everyone's would set the viewer apart in every funding the mint sees.

#### The options considered


A viewing cut short (tab closed, reload, crash), probably the commonest end, leaves its channel open; so does a key server that ignores or refuses the close. Its unused money stays in the channel. Before the decision below, the app left it there until the viewer clicked "Close all and take the change back". Every way of getting it back shows someone that this viewing's viewer is present at that moment, because the viewer's part of a close sits in commitment outputs the key server can compute (they are derived from the channel secret it shares), and a refund spends funding proofs it knows. Measured (each a scenario in `test/linkability.test.ts`; mint requests per recovery from the same run):

| option | key server | mint | key server + mint | cost |
|---|---|---|---|---|
| **Leave it** (before, unless the viewer clicked) | none | none | none | the leftover, at most 64 keys' worth (`channelCapacity`); the key server closes it before expiry and is paid |
| **"Close all"** (the button) | each leftover–that moment, **and all of them to each other** (one burst) | none | the same | 2 swaps per leftover (viewer's sweep, key server's close; its sweep too) |
| **One at a time, at separate random moments** | each leftover–its own moment only | none | the same | as above, spread out; the app must be open (or running in the background) at those moments, and the moment must carry nothing else: no other activity on the same connection in the same minutes, so OHTTP or Tor |
| **Close at pagehide** (`fetch` with `keepalive`, answer lost), then **recover from the mint** later (NUT-09 restore, sweep) | none: the close comes at the end of the viewing, like a finished one | the recovery–the close it executed (the restore asks for that close's outputs); the close is A's only by timing | A–recovery | 1 restore + 1 sweep per leftover, later; a key server that ignores the close forces the refund row |
| **The key server closes it itself** (before expiry, as it does), recovered from the mint later | none | the recovery–that close | A–recovery | the same; the viewer waits for the key server's close (up to the channel's lifetime, 1 h) |
| **Refund after expiry** (nobody closed it) | none | none | A–refund (it spends funding proofs the key server knows) | 1 swap; waits for expiry |
| **Settle at pagehide in a service worker** (the page hands the settle to a worker that outlives it) | none, when it completes: the same as a viewing that ended (the per-viewing row) | none | none | a service worker in the app (none today); browsers stop workers after seconds to minutes and never run them after a crash or power loss, so some leftovers remain for another option |
| **Give it away at pagehide**: sign the whole capacity over to the creator with `keepalive` (**chosen**, with smaller channels) | none | none | none | the leftover, to the creator rather than stuck; nothing to recover; an ignored close leaves it to the key server anyway |
| **Smaller channels** (e.g. 16 keys instead of 64), with any option above | — | — | — | at most 16 keys' worth left over; 4× the channel swaps on a full 64-key viewing (about 16 swaps against 4, still far fewer than `online`'s ~107) |
| **Shorter channel lifetimes** | — | — | — | the key server must close sooner, so a leftover resolves sooner; the links are those of the key-server-closes row |
| **NUT-XX V3 cooperative close into fresh outputs** (planned in the draft, not yet specified) | — | — | none, if the close notice reaches the viewer without asking anyone (say, encrypted on a public feed every viewer reads in full) | the viewer's part goes into outputs only the viewer knows, so spending it later shows the key server nothing; needs MuSig2 and the V3 spec; until the notice arrives, the change is not spendable |

What the draft offers: its privacy section recommends delaying and splitting sweeps (against the mint linking a close to its sweeps), not grouping them; it lets each party pick its own output keyset for sweeps under V3 (as `outputKeysetId` now does); and its planned V3 cooperative close uses fresh wallet outputs (the last row). Nothing in it removes the key server's knowledge of the viewer's commitment outputs in V1/V2.

### Independent review (2026-12-22): not yet good enough to be the default

A separate review of the claim above (not by the code's author) confirmed every identifier link the test checks, and its fix of two leaks that helped every mode (NUT-07 on swept change; DLEQ in `online` tokens). It found channel-only links the test did not model. Status (2026-12-21, branch `nutxx`; each now modelled by the test, failing first):

1. **Clock skew** (key server; worse than `online`). **Fixed.** The test, extracting decimal timestamps, found it: a device 23 s fast was linked A–B by the key server, by the mint (the locktime in the close), and by both; in `locked` mode too (the locktime in each token). The channel's time now comes from the offer; locked proofs count from the key server's `Date` header; release-agent proofs round to the hour.
2. **Keyset choice** (key server + mint; worse than `online`). **Fixed.** On a mint with two active keysets, a key server offering one viewer the other keyset had that viewer fund in it (Nutshell then refused the swap, since a swap's outputs must share a keyset, so the viewing failed instead of being marked); and sweeps went into the channel's keyset. Now the viewer funds, sweeps and refunds in its wallet's keyset and refuses any other offer.
3. **Leftover channels** (key server, key server + mint). **Decided and built** (2026-12-22, above): channels of 16 keys, and a viewing cut short gives the rest to the creator at pagehide, linking nothing (tested). "Close all" still links every leftover to the others (the test shows A–B); it now applies only to channels the give-away did not reach, and says so.
4. **Denominations** (key server + mint; weak). **Fixed** (2026-12-22, "Amounts and denominations" (b), above): modelled with a crowd of 16 wallets; a wallet holding one large proof was followed to 2 activities, in both modes; with standard amounts and one proof per funding, 17, and no wallet is linked.
5. **Amounts within one viewing** (mint). **Reduced** (2026-12-22, (a) and (c), above): every channel is 16 keys, so grouped by viewing channel mode shows the mint no more than `online` in every ending (it narrowed 93.6% of viewings that ended early), and a channel given away shows no more request by request either; a wallet short of a channel pays per key instead of halving. **Open**: request by request, a channel closed below its capacity shows how many keys were bought on it (a `todo` test; paying up or a later sweep reduce it, at a cost; a mint that hid amounts would end it). In `online`, a viewing's sequence of swaps still reflects the wallet's small proofs (weak).
6. **`ahead` and budget** (key server; opt-in). **Fixed**: signing ahead no longer stops at the budget, so its steps no longer show it (the budget is still kept key by key; credit signed past it comes back at the close). Signing ahead at all still sets a viewer apart: its label says so.
7. **Still-carried DLEQ** in locked-mode and release-agent tokens. **Kept, on purpose** (see above): needed for offline acceptance, and linking only within the viewing (tested).
8. (Also from the review) **A seeder's channel left open** when its offer was dropped mid-viewing: the app settled only the seeders it still listed. **Fixed** (`KeySession.settleChannels` settles the viewing's scope).

The default stays `online`. Leftovers are decided; item 4 is fixed and item 5 reduced, with what stays open listed above. Changing the default is a separate decision, the user's.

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
- the transport. Offers are served at `GET /channel/info` (never cached; with the receiver's clock, `now`, which the payer takes as `setup_timestamp`, and every keyset it accepts, `keyset_ids`, so the payer funds in its own wallet's keyset), channels are opened with `POST /channel/open {params, funding}`, payments travel in an `X-PPK-Channel` header, the status is at `GET /channel/<id>`, and a close is requested with `POST /channel/<id>/close`;
- the request code that binds a request to prepaid credit (an HMAC with the channel secret), and the close request (a Schnorr signature by the sender's channel key);
- the cooperative close at a lower balance: the draft allows it ("both of their signatures") without saying how it is asked for. Here the payer sends `final`, its signature on the balance it used, and the receiver accepts anything down to what it delivered;
- a channel that was never paid is closed at balance 0 on request (the receiver co-signs everything back to the payer), or dropped without a mint call.

Our choices where the draft is ambiguous are listed in the commit that added `src/lib/spilman/` and in its comments. One departs from a recommendation: sweeps and refunds go into the wallet's own keyset, not the channel's while it is active, since a channel's keyset could mark the change (the draft's V3 notes allow either). Among them: funding inputs are spent in funding order, the mint URL is normalised only by dropping a trailing `/`, the receiver also checks that `input_fee_ppk` is the keyset's fee and that the funding covers the capacity, and a balance must be 1 to `capacity`.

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
