# Paid seeding, and other paid roles

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


**Question:** can the network pay anyone who helps it work, such as people who check payments for creators or serve video to the next viewer? Supply should grow as demand rises and fall away as it ends, like seeding a torrent, but paid.

**Short answer:** yes. Paid seeding is built and measured here. Every other role that can be paid is listed below, with what it would need.

## Who can be paid for what

The rule that makes a role safe to open to strangers: **the stranger never holds anything it could steal or alter unnoticed.** Seeders hold only ciphertext, checked against the creator's signed hashes. Payments are signatures that only pay out to the right key.

| Role | Paid for | Paid by | What a cheat can do | Status |
|---|---|---|---|---|
| **Creator's key server** | each 4-second key | viewers or sponsoring sites | sell a wrong key: loses one segment's price, then the viewer stops | built (Phases 1–7) |
| **Paid seeder** | each encrypted segment served | viewers (and other seeders), by channel or by a fresh token per segment | serve wrong bytes: caught by the hash, loses one segment's price | **built (this phase)**; tokens since 2026-12-23 |
| **Free mirror** | nothing (donated, or the creator's own) | – | refuse to serve | built |
| **Curating site** | commission on what it sends | the creator's key server | – | built (Phase 6) |
| **Sponsoring site** | showing an ad | advertisers | – | built (Phase 6) |
| **Mint** | swap fees | everyone who swaps | hold or lose balances (P6 in [GAPS.md](GAPS.md)) | exists (Cashu) |
| **Watchtower** | closing a creator's channels before expiry while the creator is offline | the creator, per close | nothing, if the payout key differs from the channel key (see below) | designed |
| **Key-release agent** | releasing keys for an offline creator, 24/7 | a cut of each key | leak keys (piracy), unless the key is split across agents (see below) | designed |
| **Relay, search index** | storing events, answering queries | publishers, searchers (Nostr paid relays exist) | withhold, not forge | exists in Nostr |

### "Validating payments on behalf of the creator"

Checking a payment is cheap: one signature check, 29 µs natively or 0.79 ms in JavaScript. Anyone can do it, and nobody needs to be paid to *trust* the answer. What a creator would pay for is **being online**:

1. **Watchtower: closing before expiry.** If a channel isn't closed before it expires, the viewer can take everything back (T2 in [GAPS.md](GAPS.md)). Closing needs the latest commitment the viewer signed, plus the receiver's signature.
   - **Change needed:** let a channel name two receiver keys, a hot *channel* key that signs closes and a cold *payout* key that the commitment's outputs are locked to.
   - **Result:** a watchtower holding the hot key can only execute closes that pay the creator's cold key. It can't redirect a sat, so the role can be sold to strangers.
   - It would be paid per close, through the same channel mechanism.
2. **Key-release agent: selling keys while the creator sleeps.** The agent must hold the keys, so it could leak them. Money stays safe: payouts lock to the creator's cold key.
   - **Defence:** split each segment key into *k* random shares whose XOR is the key, held by *k* different agents. The viewer buys one share from each (*k* small payments) and XORs them.
   - No agent, and no group short of all *k*, learns anything about the key.
   - Each agent is paid per share, so this spreads earning across *k* operators too.

Neither is built yet. Both reuse what exists: channels, `X-PPK-Channel` payments and the shared receiver in `src/lib/channel-receiver.ts`.

## Paid seeding: how it works

```
viewer ──GET segment──▶ free mirror: 503 busy
viewer ──"wanted" note (kind 20065, throwaway key, sources, 18 bits of proof of work)──▶ relays ──▶ seeders weigh notes by their work
seeder (threshold reached) ──copies manifest + segments──▶ from the mirror's replication lane, or bought from another seeder
seeder ──offer (kind 30065: url, price per segment, expires)──▶ relays ──▶ viewers
viewer ──GET segment + X-PPK-Channel (price), or + X-Cashu (a fresh token)──▶ seeder ──▶ bytes, checked against the signed manifest
no sales for a while ──▶ seeder deletes the copy; its offer is replaced by one that has already lapsed
a copy made on notes that sold nothing ──▶ that video needs 4× the notes next time
```

### Demand

- **A "wanted" note** is an ephemeral Nostr event: relays pass it on without storing it. It is signed by a key used only once, so it says that a video is wanted but not who wants it. A viewer sends one when every free mirror answers 503 busy, at most once every 10 seconds. It carries 18 bits of NIP-13 proof of work, mined in a Web Worker (about a quarter of a second of one browser thread).
- **A seeder** weighs notes per video over a short window: a note counts only with at least `wantPow` bits of committed work (18 by default), weighs 1 at that level and twice as much per extra bit, up to 4. When the weight passes its own threshold, it copies the video. Seeders with different thresholds join at different levels of demand. See [Fake demand](#fake-demand).

### Supply

- **An offer** is an addressable Nostr event, one per video per seeder. It carries the seeder's URL, its price per segment and its mint. A NIP-40 expiry makes it lapse unless refreshed, which the seeder does while it holds the video.
- **Payment** uses the same payment channels as keys (`src/lib/channel-receiver.ts`, shared with the key server). Each segment is paid with a signature and no mint call. Since 2026-12-23 a seeder also takes a fresh ecash token per segment, redeemed at the mint before it serves, as the key server takes them in `online` mode ([Token-paid seeders](#token-paid-seeders-per-segment-mode-opt-in-2026-12-23)). A segment with no payment gets 402, which says both ways to pay; the manifest is free.
- **Upload capacity.** Past it, a seeder answers 503 busy *before* looking at the payment, and the viewer takes its payment back. A free check answers 503 too while the second's capacity is used up (until 2026-12-23 it always answered 402, so the next rule held only for the paid request).
- **Pieces.** As with torrent pieces, a seeder sells each segment as soon as it has it. A request for one it doesn't have yet gets a 404, and the viewer tries another source.
- **Seeders buy from seeders.** When the free mirror is busy, a seeder buys the copy from another seeder that already has it, paying per segment like a viewer. Its earnings go into the same wallet, so selling funds buying. The first seeder of a video becomes the paid source for the next.
- **A replication lane on mirrors.** A mirror can keep a little capacity for requests marked `X-PPK-Replicate`, so the first copy gets out while viewers keep it busy. Anyone can send the header, but abusing it only competes with seeders, inside that small quota.
- **Dropping.** With no sales for a while (10 minutes in the demo), the seeder deletes the copy and publishes an offer that has already expired. Notes keep a copy only while it is selling.

### The viewer's rules

These are the rules in payment-channel mode. In `online` mode a seeder is paid by token, only if the viewer turned that on (then also in payment-channel mode, by a seeder that says it has no channel for the viewer); the rules there are the same minus everything about channels ([Token-paid seeders](#token-paid-seeders-per-segment-mode-opt-in-2026-12-23)).

- **Free sources first;** seeders only when none can serve a segment.
- **Cheapest seeder first,** with equal prices tried in random order, so viewers spread out.
- **Stay with a seeder that served you,** since its channel is already open.
- **At most two seeder channels per video.** After that, wait for one of yours rather than open a third, because every channel locks money until it closes.
- **Check before opening a channel.** First send a free request: 402 means the seeder has room, 503 means it's busy.
- **A seeder channel is the size of any channel**: 16 segments at the seeder's price, however much of the video is left (until 2026-12-22, the rest of the video: that pointed to candidate videos; CHANNELS.md, "Amounts and denominations").
- **Take the payment back on any refusal** (busy, not held yet). If the seeder kept the signature anyway, the next payment re-signs the same balance, so nothing is paid twice.
- **Busy everywhere means buffering, not failure.** Retry with backoff for up to 45 seconds while seeders arrive.
- **Short of cash:** close your other channels to get their unused money back, then retry. Still short of a whole channel: no paid seeder for this viewing (a smaller channel would show a low balance); free mirrors still serve. A channel never used closes cooperatively at zero, with everything returned at once instead of at expiry.
- **Never pay a seeder more per segment than the key costs** (a sanity cap in ppk·tube).

## Results

### A wave of demand (`scripts/swarm-sim.ts`)

**Setup:**
- one 16-second video (8 segments, 1 sat per key), on one free mirror that serves 4 segments a second, with 2 a second reserved for replication;
- six independent seeders, each uploading at most 6 segments a second, joining at 2, 4, 8, 12, 16 and 24 distinct wants;
- all charge 1 sat per segment except C, which charges 2;
- viewers arrive at a rate rising to 3 a second and falling back to zero over 40 seconds, and each watches in real time at double speed;
- test mint with a 100 ppk fee.

| time | arrivals/s | watching | free mirror: served | free mirror: busy | seeders holding it | segments sold (A / B / C / D / E / F) |
|---|---|---|---|---|---|---|
| 6 s | 1.1 | 3 | 6 | 0 | 0 | 0 / 0 / 0 / 0 / 0 / 0 |
| 9 s | 1.8 | 8 | 28 | 16 | 2 | 4 / 0 / 0 / 0 / 0 / 0 |
| 12 s | 2.3 | 13 | 46 | 70 | 3 | 16 / 13 / 0 / 0 / 0 / 0 |
| 15 s | 2.7 | 21 | 64 | 143 | 5 | 29 / 27 / 3 / 7 / 3 / 0 |
| 18 s | 2.9 | 26 | 82 | 215 | 6 | 34 / 36 / 3 / 22 / 17 / 0 |
| 24 s | 2.9 | 29 | 116 | 354 | 6 | 47 / 57 / 3 / 51 / 45 / 22 |
| 33 s | 1.8 | 21 | 152 | 521 | 6 | 83 / 83 / 3 / 92 / 95 / 43 |
| 42 s | 0.0 | 5 | 188 | 587 | 6 | 86 / 89 / 3 / 114 / 115 / 58 |
| 45 s | 0.0 | 2 | 196 | 587 | 3 | (unchanged) |
| 48 s | 0.0 | 0 | 197 | 587 | 0 | (unchanged) |

- **All 76 viewers watched to the end,** with about one wait each (0.97) while every source was busy. Each wait lasts 0.3–4 s, with backoff.
- **Seeders served three quarters of the bytes:** 5.9 of 8 segments per viewer. The free mirror served the rest, at its capacity throughout.
- **Supply followed demand:** 2 seeders at 9 s, all 6 by 18 s, none at 48 s.
- **Each seeder's earnings matched what it sold.**
- **Five seeders earned between 47 and 102 sat net of fees** (selling 58 to 115 segments).
  - **Seeder C,** priced at 2 sat against everyone else's 1, sold 3 segments and lost 6 sat. That is the market doing its job.
  - **Late seeders** (D, E, F) bought 3–5 segments of their copy from earlier seeders, at 1 sat each.
- **The creator sold all 608 keys** (76 × 8). Seeding changes where the bytes come from, never who sells the keys.
- **Viewers paid about 22 sat each:** 8 for keys, about 6 for bandwidth, and the rest mint fees. On this test mint every swap costs a whole sat, and each viewer opens and closes 2–3 channels for a 16-second clip. Longer videos and a millisat mint shrink that share, as in [CHANNELS.md](CHANNELS.md).

### What the first runs got wrong

These are recorded because they are the real lessons:

1. **No swarm formed at all.** Only 12 of 76 viewers finished. Viewers retrying a busy mirror every half second drowned out the seeders' copy requests, so no seeder ever got the video. This is torrenting's bootstrap problem.
   - **Fixes:** the replication lane, seeders buying from seeders, and viewer backoff with jitter.
2. **One seeder took 98% of sales.** Every viewer picked the same cheapest offer, and nothing limited a seeder.
   - **Fixes:** upload capacity with 503 before payment, random order among equal prices, and staying with a working seeder.
3. **Money appeared from nowhere.** A seeder's balance showed 240 sat after selling 84 segments. The wallet wrote back its proof list after waiting on the mint. Two overlapping operations (buying a copy upstream while collecting earnings) could restore proofs the other had just spent: value that can't be spent but counts in the balance. The same race existed in the browser.
   - **Fix:** the wallet and the channel manager now make one change at a time. This bug predates seeding.
4. **Seeders were overpaid.** A viewer signed a payment, and the seeder then answered 404 for a segment it didn't have yet. The viewer's next signature covered both.
   - **Fix:** take the payment back on any refusal, not only "busy".
5. **Viewers ran out of money.** Channels to busy seeders locked funds. A channel opened but never used could only be refunded after expiry, an hour later.
   - **Fixes:** a free check before opening, at most two seeder channels, a cooperative close at zero for unused channels, and closing other channels when short.

### Fake demand

Wanted notes are anonymous, so counting them, or counting the keys that signed them, counts nothing an attacker can't make for free (GAPS D8). Two things now make the count mean something (`src/tube/demand.ts`):

1. **Work.** A note counts only with at least `wantPow` bits of committed NIP-13 proof of work (18 by default; the demo's open relays also refuse notes below 18). A flood of notes without work weighs nothing, however many keys sign it.
2. **The seeder's own evidence: sales.** Notes can bring a copy, but only sales keep it:
   - after the copy completes, the seeder has `idleSec` to sell a segment; notes don't extend that;
   - a copy made on notes that sold nothing in that time is dropped, and counts as a strike against the video: its threshold is multiplied by 4 per strike, for an hour;
   - a seeder holds at most `maxUnproven` (2) copies made on notes and not yet sold from; further notes wait.

   So faked demand costs a seeder at most one copy per video per strike, and each repeat needs 4× the work. Requests the seeder sees without payment (402) don't count: they are free too.

**Fail first.** `test/fake-demand.test.ts` against the seeder before this change:
- 200 notes without work, from 200 fresh keys, made in 734 ms, made a seeder with a threshold of 2 copy a video nobody watches (`2 !== 0`);
- notes with work brought a copy that sold nothing, and a steady trickle of notes kept it held (`1 !== 0`).

Both pass now: the free flood is ignored, the unsold copy is dropped, twice the original demand doesn't bring it back, and four times the work does (a price, not a ban).

**In the swarm simulation** (`scripts/swarm-sim.ts --fake 100`): the same wave of 76 viewers as above, plus an attacker posting 100 notes a second from fresh keys for a second video nobody watches, for 20 seconds. The simulation asks 10 bits of seeders and viewers (not 18), so one process can mine every viewer's notes in real time.

| run | attacker's notes | seeders that copied the decoy | viewers' waits while every source was busy |
|---|---|---|---|
| `--want-pow 0` (seeders count notes without work, as before) | 2,000 without work | **6 of 6** (all at once) | 0.64 per viewer |
| default (10 bits) | 2,000 without work | **0 of 6** (11,900 of 12,710 notes seen were ignored) | 0.13 per viewer |
| `--fake-bits 10` (the attacker pays the work) | 2,000 with 10 bits | 6 of 6; 8 copies dropped unsold | 0.91 per viewer |

The last row is the limit: an attacker who pays the work still gets copies made. What changes is that the damage is bounded (one copy per video per strike, at most two unproven copies per seeder at a time) and that each repeat costs 4× more. At the real 18 bits, 100 notes a second is about 20 browser threads' worth of work, or a small part of one GPU.

### Tests

- **`test/fake-demand.test.ts`** (needs the mint): the flood above is ignored; mined notes bring one copy, which is dropped unsold and not brought back by the same demand; 4× the work does.
- **`test/antispam.test.ts`:** the weighting itself (no work weighs nothing, lucky low-target notes count nothing, weight doubles per bit up to 4, one key counts once, strikes raise the bar 4× and expire).
- **`test/seeder.test.ts`:**
  - a capped mirror answers busy past capacity;
  - one wanted note (with 8 bits of work, the test's minimum) is not enough demand, and a source serving wrong bytes is ignored;
  - a second note brings a seeder in, which copies, checks, offers, and refuses unpaid requests (the manifest stays free);
  - a viewer whose mirror is unreachable watches the whole video through the seeder, with no mint call on the seeder's side;
  - an unused channel closes at once with only fees lost;
  - settling pays the seeder;
  - once demand ends, the seeder drops the video and its offer lapses.
- **`scripts/seed-smoke.ts`** (13 browser checks against the demo, which now runs two seedboxes; the viewer pays by channel, or with `--online` by token, [below](#tests-1)):
  - Playwright makes the free mirrors answer busy for one viewer. The player buffers and posts a wanted note; both seedboxes copy the video from the mirrors and offer it.
  - The viewer finishes on 6 segments bought from a seeder (6 sat) and 6 keys bought from the creator. The ledger and the seeder's own count agree, the channel to the seeder closes at the end, and the network page lists the seeder.
  - A second viewer, with the mirrors free, pays no seeder.

## Token-paid seeders (Per-segment mode, opt-in, 2026-12-23)

**Why.** Review R4 (REVIEW-CHANNELS-2026-12-23.md) found that the default mode, `online` ("a fresh ecash token for each key"), opened payment channels to paid seeders without any opt-in. The fix used seeders in channel mode only, so a default-mode viewer whose free mirrors were all busy waited, and after 45 seconds the video stopped. R4's other suggestion was to buy seeder bytes with per-segment tokens in `online` mode. That is built here.

### What was built

**The seeder** (`src/tube/seeder.ts`):
- Its 402 carries a NUT-18 payment request in `X-Cashu` (price, its mint, its unit, single use), beside `X-PPK-Channels`, as the key server's 402 does.
- A request with `X-Cashu` pays with a token. The seeder checks the mint and the unit, and that the token is worth the price after the mint's fee for taking it in (or the price before a change, within the same 2-minute grace period channel payers get).
- It then redeems the token at the mint (a swap) before it serves. The mint refuses a token that is spent already, so a replay, the same token sent twice at once, and a double spend each get 400. The swap goes through the same deterministic wallet as channel earnings, so a crash between the mint's answer and saving loses nothing.
- If the mint's answer to that swap is lost (a timeout, a dropped connection), the swap may still have gone through, and then the viewer can no longer take the token back. So before refusing, the seeder asks the mint for that swap's outputs (NUT-09 restore, only its own counter range). If they were signed, it has been paid and serves (since 2026-12-24). A mint with NUT-19 (the test mint has it) makes cashu-ts retry the swap and answer from its cache anyway; this covers a mint without it, or retries that run out.
- Over capacity, it answers 503 before looking at the token. A segment it does not hold gets 404. Neither redeems the token, so the viewer can take it back.
- **It writes nothing of a token down:** no list of tokens or proofs seen, no log line, only counts (`tokenPayments`, `tokensRefused`, `repeats` in `/stats`). In memory, for five minutes, it keeps a hash of each token beside the segment it bought ([Asking again](#asking-again)). The test looks for each redeemed token's secrets, Ys and signatures in every file the seeder wrote, and finds none.

**The viewer** (`src/web/session.ts`, `seedTokens`), in `online` mode only:
- A segment no free source can serve is bought from a seeder. First comes the free check: its 402 says what to pay, and 503 or 404 says busy or not held yet, so no token is made in vain.
- Then a token for the price and the mint's fee for redeeming it, made as key tokens are (`ViewerWallet.pay`: standard amounts, no DLEQ, fresh for each request).
- In the app, the request goes through the OHTTP relay to the seeder's own gateway, whose key is pinned in its signed offer, as every request to a seeder does. A test buys a whole video that way.
- It never pays more than the seeder's signed offer, which is the same for every viewer.
- **A change of quality can cost a segment more.** Each quality is a file of its own, so a segment bought just before the player changes quality is bought again in the new one (its key is not). Until 2026-12-25 this happened in nearly every viewing, through a bug (GAPS P13).
- A refusal, or no answer: the token is taken back (a swap). If the seeder redeemed it and served nothing, the price is lost and counted, as with a key server that keeps a token.
- **A bad seeder is paid once at most** (since 2026-12-24, [review fixes](#review-fixes-2026-12-24)). A seeder that kept a token and served nothing, served bytes that do not match, or answered 200 and stopped is not paid again in that viewing. One that kept a token and had not finished answering when the time ran out is backed off the first time and blamed the second ([round 3](#review-fixes-round-3-2026-12-24)). A seeder whose token the mint says is PENDING when the take-back first comes to it (put into a Lightning payment, say; while the mint is at work on a take-back of ours, it says the same to the next) counts at once and is not paid again while it holds it ([round 4](#review-fixes-round-4-2026-12-24)). After two seeders that took a token for nothing, blamed or not, or hold one, the viewing pays no seeder by token at all: channel mode opens at most two seeder channels. One seeder token at a time in the viewing: each waits for the outcome of the one before, so segments asked for at once cannot all pay bad seeders (since round 2; it was one at a time per seeder).
- **Time limits:** 15 s for the free check. The paid request, its bytes included, gets 15 s plus the segment's size at 1 Mbit/s, or at 500 kbit/s through the OHTTP relay (the size from the segment's duration and the rendition's average bitrate, 5 Mbit/s if the manifest does not say); at least 30 s, at most 280 s. A 4 s segment of a manifest without a bitrate gets 35 s direct, a 10 s segment at 5 Mbit/s gets 65 s direct and 115 s relayed. Once the bytes have begun, at least 64 KiB must come in each 10 s (about 52 kbit/s), or the seeder is treated as one whose time ran out: a seeder that drips its bytes no longer holds the viewing's one token slot for the whole limit. Through OHTTP the bytes come at once with the answer, so this only applies to a seeder reached directly. The take-back gets 30 s. Before round 2, a seeder that never answered held the segment up to undici's 300 s; in round 2 the limits were 15 s for the answer and 30 s for the bytes.
- **A take-back the mint does not carry out** (`ViewerWallet.pay`'s `takeBack`) is settled by asking the mint whether the token is spent (NUT-07), and only when this take-back is known to have done nothing. Spent: the seeder kept it. Pending: the seeder holds it in a payment (above). Anything else (not spent, no answer, no answer in 30 s, no room to write the take-back down, or a take-back that may have been carried out with its answer lost) is not the seeder's doing: the seeder is backed off but not blamed, and the token is counted as paid meanwhile. It is tried again at 1 or 2, 10, 30, 60 and 120 s, then every 30 minutes while the page is open (a take-back still under way is waited for first). A later "spent" blames the seeder only if every take-back of ours did nothing; otherwise it may be our own, and "Take it back" may return it. The token lives in this page only, and with no room to write the take-back down the viewer is told that closing the page loses it. Each retry is a payment event of the viewing for the app, so no scheduled sweep or check comes within 10 minutes of it.
- **Too slow, and the mint silent as well** (round 5, 2026-12-24): a seeder whose time ran out for the first time was blamed at once if the mint missed the first question about the token and said "spent" later. Now it is backed off, as when the mint answers straight away, unless the mint said meanwhile that the token was in a payment (PENDING): then it is blamed (`test/review-dec5-fixes-pending.test.ts`). Test: `test/review-dec5-tseed.test.ts` (failed before).
- **A seeder that turns a token away** (503, 404, 400 after its 402 asked for one) costs two swaps' fees for nothing. It gets no other token for that segment, and none for 30 s, doubling each time it does it again in the viewing.
- **Fees count:** what left the wallet for a seeder segment (the price, the fee carried in the token, the swap that made it, and the fees of a take-back) is in `spent`, so in the budget. The ledger shows the fees on a line of their own. `bandwidth` is still the seeders' prices only.
- **Order:** as in channel mode (free sources first, cheapest seeder first with ties in random order, stay with a seeder that served you), minus the channel rules: no free check before a channel, no channel size.
- **Never a channel in `online`.** R4's test still passes, and a seeder that takes only channels (an older one) gets nothing: no channel and no token, and the segment waits.

**The app** (`src/web/tube/app.ts`): a setting under Paid seeders, "In Per-segment mode too: pay a seeder a fresh ecash token for each segment", **off by default** (below says why). The Per-segment label, the seeder setting and the log ("bought for 1 sat with a fresh ecash token") say what is bought and how.

### What it links (`test/linkability.test.ts`)

**Scenarios.** Every free mirror busy. The device under test watches two videos with every segment bought from a real seeder by token, and a third from free mirrors. A crowd watches alongside, one viewer through the seeder and one through free mirrors. Then the device spends what is left. The same is run with a clock 23 s fast, on the plain mint (3338) and the rerandomizing one (3341).

**Links between activities:** two viewings, a viewing and the top-up, or a viewing and the final spend.

| observer | `online`, free mirrors (before) | `online`, seeder paid by token |
|---|---|---|
| key server | none | none |
| seeder | (a mirror: nothing to link with) | none |
| mint | none | none |
| key server + seeder, key server + mint, seeder + mint, all three | none | none |

A token is fresh for each request, made by a swap whose outputs the mint signed blind, and spends nothing any other activity holds. So the seeder sees one segment and one unlinked token per request, like a mirror that is paid. A token's proofs tie it to the swap that made it only by timing, within the viewing, which every mode allows.

**Amounts, (a) of CHANNELS.md.** The mint sees each seeder token redeemed, at the seeder's price plus the redemption fee (`pay 2` at 1 sat), as it sees key tokens. The recorded viewings match the model's prediction: 4 and 7 keys with a token for each segment beside each key, at 1 and 2 sat a key ("amounts (a): what the mint sees ...").

Over the catalogue of 10,000 videos, the model lets the mint tell the seeder's redemptions from the key server's (the most it could), with the seeder at 1 or 3 sat for all or half of the segments. No viewing is narrowed more than with free mirrors, grouped or request by request, in any ending ("amounts (a), token-paid seeders"). The seeder's price and the number of segments bought from it do not depend on the video: the key tokens already show how many segments were watched.

**What it does show the mint: which seeder.** That is why it is opt-in.
- The mint sees each redemption on the connection of whoever makes it. TUBE.md already counts this for key servers: "someone paid key server K".
- A token-paid seeder redeems each token a moment after the viewer's swap made it. So the mint learns that this viewing bought bytes from seeder S.
- Seeders' offers are public (kind 30065, one per video). A seeder holds few videos, only those in demand (at most `maxVideos`, 20 by default; one or two in the demo). So the mint can narrow the video from "one of K's videos at that price" to "one of K's videos that S holds", often one.
- Free mirrors show the mint nothing. (In channel mode the mint sees the seeder close its channel as the viewing ends; channel mode's label covers that: "the mint sees each channel's funding and close".)
- The OHTTP relay sees which seeder too: each request names its gateway (`/relay?gateway=…`), and the relay knows the viewer's address. So for that address it can narrow the video the same way. It sees this in channel mode too, and for free mirrors (which hold everything, so that narrows little). The setting's label now says so (2026-12-24; before, it named only the mint).
- Hiding the seeder from the mint (redeeming through the relay) is not enough on its own. A viewing whose tokens go to someone other than its key server has still bought bytes, so its video is one some seeder holds now.
- This is not a link between activities, so the model does not count it. It is the same kind of thing as amounts (a): what the mint learns about which video. Privacy first, so the setting stays off by default, and its label says this.
- While free mirrors are busy, having the setting on also sets a viewer apart from those who left it off (the anonymity set test's rule for opt-in settings).

**What would make it a safe default.** Either the mint cannot tell who redeems a token (every payee, key servers included, redeems through a relay), and it is no sign of a seeder that a viewing pays two parties. Or seeded videos are no smaller a set than a creator's catalogue. Neither holds today.

### What it costs (`test/token-seeder.test.ts`, test mint 3338, fee 100 ppk: 1 sat per redemption)

| | viewer pays | mint swaps |
|---|---|---|
| a key, 1 sat, by token (`online`, as before) | 2.67 sat | about 1.75: the redemption, and a swap to make the token when the wallet has no exact proof |
| **a segment from a seeder at 1 sat, by token** | **2.67 sat more** (1 sat to the seeder, 1 sat redemption fee carried in the token, 0.67 sat of swaps on average) | **about 1.75 more** (4 segments: 3 viewer swaps and 4 seeder redemptions) |
| a segment from a free mirror | nothing | none |

- **A viewer whose bytes all come from seeders pays about twice as much and doubles its mint load:** 16 sat, not 8, for a 3-segment, 1-sat-a-key video. The setting's label gives the figure ("about 2.7 sat for a 1-sat segment here, as for a key").
- **Seeders net their price.** The token carries the fee for redeeming it, so nothing need be added to cover it. But a token buyer pays about 1.7 sat of fees per segment on this mint, whatever the price, so at 1 sat a segment the fees are most of the cost.
- **Advice for seeders:** price for what a segment is worth to a viewer once that is added, and prefer a mint with low or per-mille fees, where it is a fraction of a sat. On a whole-sat-fee mint, cheap segments sell mostly to channel buyers.
- **On the seeder:** each sale waits for one mint swap, made one at a time with its channel collections, so a seeder sells tokens no faster than its mint answers (not measured here). Batching cannot help much: a token must be redeemed before the bytes go.

### Review fixes (2026-12-24)

An adversarial review of the merged branches (`test/review-dec-tseed.test.ts`, from `review-dec` aebcf2a) found three money problems. A seeder is anyone who posts an offer, so a viewer with the setting on can be sent to a bad one.

| finding | before (measured) | after |
|---|---|---|
| 1 (high): a seeder that keeps a token and serves nothing is paid again on every retry. The take-back fails, nothing excluded it, and busy free mirrors kept the patience loop retrying; so do the player's own fragment retries. | 6 tokens for one segment in 8 s of patience (16 sat from the wallet); 17 tokens and 46 sat in the app's 45 s; 4 tokens for 4 player retries | 1 token in 8 s and in 45 s; 1 for 4 retries. Two seeders at most per viewing; 1 token for three segments asked for at once |
| 5 (medium): a seeder whose 402 invites a token and whose paid answer is always 503 makes the viewer make and take back a token every patience round | 6 tokens made and taken back in 8 s: 9 sat of mint fees, uncounted by the budget | 1, its 2 sat of fees counted in `spent` |
| 15 (low): `spent` left out the token's fees | session spent 6 while the wallet lost 16 | `spent` counts what left the wallet for seeders: 3 and 3 in the first case, 2 and 2 in the second |

Two plausible issues:
- **A lost swap answer at the seeder:** it answered 400 although the mint had taken the token in. Shown with a proxy that hides the mint's NUT-19 and drops the answer to the seeder's swap: `400 payment rejected: fetch failed (other side closed)`. It now restores that swap's outputs and serves.
- **The relay sees which seeder:** true, and the label now says so (above).

Fail first: the three review tests on `tseed` a4ac3b7 failed with the figures in the "before" column. The three new tests in `test/token-seeder.test.ts` (two segments at once to a bad seeder, three bad seeders, the lost swap answer) failed on a4ac3b7's sources: `keep: paid once, for nothing (6 tokens redeemed)`; `Missing expected rejection` (the third seeder was paid); `served: 400 payment rejected: fetch failed`.

What it costs an honest seeder: a seeder that answers a paid request with 503 just after its free check said 402 (another viewer took its last slot that second) is not asked again for that segment by that viewer. The free check answers 503 when the second's capacity is used up, so this needs a race. Segments from one seeder are bought one at a time per viewing; a player fetches one segment at a time anyway.

The linkability scenarios and amounts (a) are unchanged (rerun, plain and rerandomized): the fixes change when tokens are made, not what any token shows.

### Review fixes, round 2 (2026-12-24)

The second review round (`test/review-dec2-tseed.test.ts`, from `review-dec` 468a34e) found two gaps in the first round's fixes.

| finding | before (measured) | after |
|---|---|---|
| 1 (medium-high): a seeder that answers 200 and cuts the body short is paid on every retry. The token counted as spent, then reading the body threw outside any check, so the seeder was never deny-listed. Reached directly (network privacy Preferred, with a seeder that has no gateway, or Off); Required buffers the body through OHTTP. | 6 tokens for one segment in 8 s (wallet down 16 sat) | 1 token (wallet down 3) |
| 7 (low): "after two bad seeders, none" did not hold for segments bought at once. The app shuffles equal-price seeders on each call, and the cap was read before any outcome was known. | thieves redeemed [1,1,1] | [1,1,0] |

What changed: every way a purchase can end after the token is made now ends in one of three ways:
- bytes that match;
- the token taken back;
- the seeder blamed and not paid again in the viewing.

A 200 whose bytes are cut, too slow or wrong is blamed, with the token taken back if the seeder did not redeem it. Token purchases are one at a time in the whole viewing.

The plausible issues:
- **A take-back that fails because the mint does not answer was counted as kept**, which blamed the seeder (and counted towards the cap of two). Fixed: the wallet tells the mint's refusal ("spent") from no answer. With no answer, the token is counted as paid, the seeder is only backed off, and the take-back is tried again at 2, 10, 30, 60 and 120 s. A proxy mint that stops answering shows it: the token comes back on the first retry, with only the fees counted. If the page closes first, the token is lost. A key token's take-back has the same limit (the wallet has no place for a token to reclaim later).
- **A seeder that never answers held the segment up to 300 s.** Fixed with the time limits above (the test gives up after 15 s). The limit's cost: an honest seeder slower than 30 s for a segment is paid and not used, and then not used again in that viewing.
- **One purchase can overshoot the budget by its fees.** True, not fixed. The check before paying uses the price, as key purchases do; the fees (2 sat on the test mint) are counted after. A key's fees are still not counted in `spent` at all.

Fail first:
- The review's two tests failed on 0905e86 as in the "before" column; its control test (a swap that never reached the mint restores nothing, and the token comes back) passed.
- My two new tests failed on 7ffae0c's sources: "the mint could not be asked" was counted as kept ("not paying it again"), and the silent seeder held the segment past the test's 60 s limit.

### Review fixes, round 3 (2026-12-24)

The third review round (`test/review-dec3-tseed.test.ts` and one test of `test/review-dec3-change.test.ts`, from `review-dec` 1373310) found that round 2's fixes left three gaps.

| finding | before (measured) | after |
|---|---|---|
| 4 (low-medium, money): a take-back the mint refuses for a passing reason (a 400 with code 0, which Nutshell answers to any exception such as a locked database; a 429) was read as "the seeder kept it". The wallet marks only a refusal with an input unspent, or no output signed, as "nothing done"; these errors are neither. | the token still unspent, abandoned: "the seeder kept the token (lost 1 sat); not paying it again", and the honest seeder redeemed it afterwards (400 and 429; a 500 passed) | the mint asked whether the token is spent (NUT-07): unspent, so held and taken back on the retry at 1 s ("token taken back after all (2 sat in mint fees)") |
| 6 (low-medium, money): with the 15 s limit, an honest seeder slower than that costs the price and is blamed. The seeder redeems before it sends anything, and through OHTTP the answer comes only once the whole segment is relayed (2.5 MB at 1 Mbit/s is about 20 s). | a seeder whose answer took 20 s was paid and its segment dropped: "no answer (no answer in 15 s); the seeder kept the token (lost 1 sat)", wallet down 3 sat for nothing | the limit grows with the segment (above): received after 20 s, paid once |
| 10 (low, privacy): the take-back retries (2 to 120 s after) ran outside the viewing's activity and stamped nothing. They can come up to about 3.7 minutes after the viewing ended, so a sweep or check could come less than 10 minutes after a request to the mint. | a take-back 2.0 s after the viewing ended, and a sweep allowed 598 s after it | each retry is a `mirror` event with `paid` (and `later`) before and after its request, which the app stamps as the viewing's payments: busy 10 minutes after the take-back |

A seeder that kept a token past the time limit is backed off the first time and blamed the second, since its bytes may still have been coming. It still counts towards the cap of two seeders that took a token for nothing, so many such seeders still cost a viewing two prices at most.

The plausible issues:
- **The take-back had no time limit**, so a mint that held the swap unanswered held the token slot, and with it every later seeder purchase in the viewing. Fixed: 30 s, then the token is held for later and the take-back still under way is waited for. New test: a proxy mint holds swaps; before, the segment was still held at 50 s; after, the viewer gives up at 30 s, and the token comes back once the mint answers.
- **One dropped request for an agent's clock left an honest release agent out of the viewing.** Fixed: `agentClock` asks again once, a second later, each try within 10 s. New checks in `test/release.test.ts`: one dropped request still gives the agent's time (before: `undefined`), and an agent that never answers gives none within the limit. The review-dec2 test of a down agent now sees its info request fail twice.

Not mine and not fixed here: the review's third test in the same file, a watchtower fee token deleted with its channel's row, is channel-receiver code; it failed on this branch then (it passes since the channel fix came in through `integrate`).

Fail first: the three tseed findings' tests failed on 02c3595 (the 500 case passed), as did finding 10's; output as in the "before" column.

### Review fixes, round 4 (2026-12-24)

The fourth review round (`test/review-dec4-tseed.test.ts`, from `review-dec` 9fdb910) found that round 3's "ask NUT-07" had two holes.

| finding | before (measured) | after |
|---|---|---|
| 1 (medium, money): a seeder that melts each token into a held Lightning payment as it answers 503 makes the take-back meet a PENDING token. That read as "not spent": backed off 30 s, not blamed, not counted. When the payment settled, the retry found it spent and said nothing. Each Sybil seeder has its own back-off, so only the budget bounded the loss. | regtest mint, a real hold invoice: paid 2 times for nothing in one viewing, not counted towards the cap, not blamed, viewer down 5 sat | paid once: PENDING counts towards the cap at once and the seeder is not paid again while it holds the token; the retry that finds it spent blames it ("the seeder redeemed the token after all (lost 1 sat)"); viewer down 2 sat |
| 6 (low): our own take-back went through, but its answer and the NUT-09 look-up after it were lost; NUT-07 then said SPENT, read as "kept". | an honest seeder blamed and counted towards the cap; the money only by "Take it back" at the next visit | not blamed ("the mint did not answer"); a later "spent" blames only if every take-back of ours did nothing |

What changed: the session uses `ViewerWallet.pay`'s `takeBack` (from the search branch), which asks NUT-07 only after a take-back known to have done nothing. Its `unsure` answer now says whether the take-back did nothing (`idle`), whether an input is PENDING (`pending`), and whether it stopped for want of room (`noRoom`). The round-3 `tokenSpent` is gone.

The plausible issues, both real:
- **A seeder could drip its bytes** and hold the viewing's one token slot for the whole limit (35 s here, up to 280 s). Fixed with the minimum rate above. New test: a seeder that answers 200 and sends 1 KiB/s; before, held 35 s (34 KiB); after, given up after 10 s, backed off and not blamed the first time.
- **With storage full, the take-back could not write its record**, and the token was given up after the retries (about 3.7 minutes). Now it is tried while the page is open, and the viewer is told it is kept in this page only. New test: a store that fills up while the paid request is out; before, nothing said why; after, the message, and the token back once there is room.

Fail first: both review tests failed on 0033b4e as in the "before" column. The three new tests failed on its sources: three PENDING seeders took one token each (1,1,1), the drip held the segment 35 s, and the no-room message was missing.

### Fail first

`test/token-seeder.test.ts` on main (726c10f), before any change:
- "an online viewing whose free mirrors are busy finishes, paid by a fresh token per segment, and opens no channel": `no mirror could serve segment 0 (nothing paid)`;
- the seeder's 402 had no payment request (`unsupported pr: invalid prefix`);
- tokens were ignored and answered as unpaid: three paid requests to a seeder of capacity 1 gave `402,402,402`, and a token-paid request got `402 !== 200`.

### Tests

- **`test/token-seeder.test.ts`** (needs the test mint; 17 tests):
  - the viewing above finishes, with no channel opened and none given away, and the seeder's counts agree;
  - the cost, against free mirrors;
  - the seeder refuses a wrong mint, a wrong unit, an underpayment (a 1-sat token for a 1-sat segment leaves nothing after the fee), a malformed token, the same token sent twice at once (one 200, one 400) and a replay; refused tokens stay unspent;
  - busy and not held: refused before redeeming;
  - nothing of a token on disk;
  - a seeder that takes only channels gets nothing;
  - a seeder that turns the paid request away gets nothing (the token comes back); one that keeps it and serves nothing costs its price, and the next seeder serves;
  - the purchase through the OHTTP relay and the seeder's gateway;
  - end to end: busy mirrors, a wanted note, a seeder copies the video and offers it, and the viewer finishes on tokens;
  - a seeder that keeps tokens, or serves wrong bytes, is paid once per viewing, even for three segments asked for at once; three such seeders: two paid once each, the third and any after them not at all;
  - a seeder whose swap answer is lost restores its outputs and serves;
  - a take-back the mint cannot be asked about is tried again and not blamed on the seeder;
  - a seeder that never answers the paid request is given up after its time limit (35 s for these 4 s segments), and its token comes back;
  - a take-back the mint holds unanswered holds the viewing 30 s, and the token comes back once the mint answers;
  - a seeder that drips its bytes is given up within 20 s;
  - a take-back with no room to write itself down says so, and the token comes back once there is room.
- **`test/token-seeder-pending.test.ts`** (needs the regtest network): three seeders that each hold a token PENDING in a hold invoice: two are paid once, the third not at all.
- **`test/review-dec4-tseed.test.ts`** (the fourth round's): a seeder that makes the token PENDING and redeems it later is paid once and blamed; our own take-back carried out with its answer lost does not blame an honest seeder.
- **`test/review-dec3-tseed.test.ts`** (the third round's): a take-back refused with a 400 (code 0), a 500 or a 429 does not abandon the unspent token; an honest seeder whose answer takes 20 s is not paid for nothing. **`test/review-dec3-change.test.ts`**, finding 10's test: a take-back retry keeps sweeps 10 minutes away.
- **`test/review-dec2-tseed.test.ts`** (the second round's): a seeder that answers 200 and cuts the body is paid once; two bad seeders at most for segments bought at once; a swap that never reached the mint is not served.
- **`test/review-dec-tseed.test.ts`** (the review's): a seeder that keeps a token is paid once while free mirrors are busy, and once over four player retries; one that turns every token away costs one take-back per segment.
- **`test/linkability.test.ts`:** the scenarios and amounts above, plain and rerandomized.
- **`test/review-channels.test.ts` R4:** unchanged, passes.
- **`scripts/seed-smoke.ts --online`** (browser, against the demo; not run by this branch's author): the viewer is in Per-segment mode with the setting on. Free mirrors are busy for it, it finishes on segments bought with tokens, and no channel is opened or closed. The ledger matches the log, and the seeders' own counts of segments sold, and sold for tokens, agree.

## Under load (`scripts/bench-seeder.ts`, 2026-12-25)

One seeder in its own process, 32 viewers at once, on a busy machine (load average about 25), local test mint:

| | segments a second | MB/s | waiting, median / p99 |
|---|---|---|---|
| paid by channel, 0.11 MB segments | 402 | 45 | 54 / 272 ms |
| paid by channel, 5.8 MB segments | 85 | 494 | 335 / 1,618 ms |
| paid by token, 0.11 MB, before | 14 | 2 | 2,271 / 2,633 ms |
| paid by token, 0.11 MB, now | **71** | 8 | 407 / 653 ms |

Tokens were redeemed one mint swap at a time. Those waiting are now redeemed together (at most 64 tokens or 256 proofs a swap). If the mint refuses the lot, each is tried alone, so a bad token costs the others time and no money (`test/seeder-batch.test.ts`: 24 tokens took 24 swaps before, at most 6 now). The mint already saw this seeder redeem each token, so it learns nothing more. At one segment every 4 seconds, 71 a second is about 280 viewers. Not measured: a real network link, disks slower than NVMe, and OHTTP in front.

## Asking again

A segment is paid for, and its answer never arrives: a dropped connection, a tunnel, a relay that restarts. Until 2026-12-25 the price was lost and the seeder blamed. Now:

1. The viewer first tries to take the token back, as before. If that works, nothing was lost, and the token is never sent twice. While the line is down that is tried every 10 s for two minutes, then more rarely, and as long as the page is open.
2. If the mint says the token is spent, the viewer sends the **same token** once more, for the same segment (30 s at most). It costs nothing: that money is gone already.
3. The seeder knows the token by its hash and serves the segment again, busy or not: twice at most, for five minutes, and only that segment. It counts no second sale.
4. The same token sent twice at once is one sale: the second request waits for the first.
5. No luck: the seeder is judged by its first answer, as before.

It is not asked again if it sent wrong bytes, or was sending the right ones too slowly. The seeder learns nothing new: only whoever sent the token has it. Tests: `test/token-retry.test.ts`.

## Fake seeders

Offers are free to post, under any number of names and addresses, so someone can offer every video, take payments and serve nothing (2026-12-25; `src/web/seeder-book.ts`, `test/fake-seeders.test.ts`).

**Found first: by payment channel, one fake was paid for every segment.** The rule "wrong bytes lose one segment's price" held for tokens only. In the test a seeder sending junk was paid 7 times for 7 requests, and one that answered 200 and then stopped held the viewing for good. Now both ways of paying follow the same rules: one that sends wrong bytes is not paid again in that viewing, one whose bytes stop or drip is backed off and then not paid again, and two such seeders end paid seeding for the viewing. A seeder that has served nothing in the viewing yet is paid for one segment at a time, however many are wanted at once. (One that has served and then turns bad can be paid for the few segments under way at that moment.)

**Between viewings,** the device remembers how seeders did:
- **One that took money for nothing** is not paid for a day, then two, four, up to 30.
- **One that has served three segments, with no loss since, comes first.** One without that record is chosen only at less than half its price.
- **After four losses in 24 hours,** to any seeders, only those with that record are paid. This is what limits someone with endless new names: four prices a day for each device, not two for each viewing.

**What it keeps:** a seeder's address, up to three good segments, its failures, and the day; the hour of a loss. No video and no amount. It stays on the device, goes after 30 days without use, and the network page has a "Forget" button. Someone who can read the device's browser storage learns which seeders it used in that time, and seeders' public offers name the videos they hold.

**What it does not do:**
- By channel, a paid request that gets no answer counts as spent and as lost, like bytes that stop.
- A device with no record yet cannot tell a fake from an honest newcomer: its first losses are how it learns. (For a video whose creator retains seeders, those come first: [RETAINERS.md](RETAINERS.md).)
- Someone with many fakes can use up the four losses, and so keep a device from paying honest seeders it has not met. Free mirrors, and seeders it knows, still serve.
- A seeder can serve three segments honestly and then take one payment for nothing. It loses its record by it.
- Each site has its own storage, so each learns for itself.

## Limits

- **Demand can still be faked, at a price.** Wanted notes need proof of work and only sales keep a copy ([Fake demand](#fake-demand)), so a flood without work moves nothing. Someone who pays the work (cheap on a GPU) can still make each seeder copy a video once per strike period, and seeders still lose that copy's bandwidth (or the upstream price, if they bought it from another seeder). An attacker who also runs a seeder could sell those copies to honest seeders; the strike and the `maxUnproven` cap bound it, not prevent it.
  - **Not built:** relays rate-limiting ephemeral events; seeders checking for themselves that the free mirrors named in a note really answer busy.
- **Seeders see which addresses fetch which ciphertext,** like any mirror. A seeder's channel links one viewer's purchases from it. Addresses are now hidden: viewers reach seeders through the Oblivious HTTP relay (TUBE.md, "Network privacy"), so a seeder sees purchases, not who makes them. The channel's linking is inherent; spreading over seeders limits it. A token links nothing, but it shows the mint which seeder a viewing bought from ([above](#what-it-links-testlinkabilitytestts)), so token-paid seeders are opt-in.
- **A token whose answer is lost twice is lost.** See [Asking again](#asking-again). A seeder that restarts in between has forgotten what the token bought.
- **Fake seeders still cost something:** at most two prices a viewing and four a day on one device, plus mint fees. See [Fake seeders](#fake-seeders).
- **Key tokens' fees are still outside `spent`.** As before, `spent` counts a key at its price; the ledger's total, from the wallet, includes every fee.
- **Bad tokens cost the seeder mint requests.** A replayed or double-spent token is refused by the mint, so each one costs the seeder a swap attempt, as at the key server.
- **Long-tail videos still need a host.** Seeding follows demand, so a video nobody watches falls back to the creator's own mirror. A creator can pay a seeder to hold a video in advance: `seed()` exists, but there is no payment flow for it yet.
- **Fees are per channel.** At these tiny volumes on a whole-sat-fee mint, opening and closing a seeder channel costs more than the bandwidth. Millisat mints and longer viewing fix most of that.
- **Seeders are paid per segment, not per byte.** Segment sizes vary, and each seeder prices segments as it likes.
- **Wanted notes at a billion viewers:** a popular video would draw a flood of notes. Each viewer sends at most one every 10 seconds, seeders need only a sample, and relays may drop ephemeral events freely. A relay publishing aggregate counts would scale better.
