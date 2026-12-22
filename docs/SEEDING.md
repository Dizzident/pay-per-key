# Paid seeding, and other paid roles

**Question:** can the network pay anyone who helps it work, such as people who check payments for creators or serve video to the next viewer? Supply should grow as demand rises and fall away as it ends, like seeding a torrent, but paid.

**Short answer:** yes. Paid seeding is built and measured here. Every other role that can be paid is listed below, with what it would need.

## Who can be paid for what

The rule that makes a role safe to open to strangers: **the stranger never holds anything it could steal or alter unnoticed.** Seeders hold only ciphertext, checked against the creator's signed hashes. Payments are signatures that only pay out to the right key.

| Role | Paid for | Paid by | What a cheat can do | Status |
|---|---|---|---|---|
| **Creator's key server** | each 4-second key | viewers or sponsoring sites | sell a wrong key: loses one segment's price, then the viewer stops | built (Phases 1–7) |
| **Paid seeder** | each encrypted segment served | viewers (and other seeders) | serve wrong bytes: caught by the hash, loses one segment's price | **built (this phase)** |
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
viewer ──GET segment + X-PPK-Channel (price)──▶ seeder ──▶ bytes, checked against the signed manifest
no sales for a while ──▶ seeder deletes the copy; its offer is replaced by one that has already lapsed
a copy made on notes that sold nothing ──▶ that video needs 4× the notes next time
```

### Demand

- **A "wanted" note** is an ephemeral Nostr event: relays pass it on without storing it. It is signed by a key used only once, so it says that a video is wanted but not who wants it. A viewer sends one when every free mirror answers 503 busy, at most once every 10 seconds. It carries 18 bits of NIP-13 proof of work, mined in a Web Worker (about a quarter of a second of one browser thread).
- **A seeder** weighs notes per video over a short window: a note counts only with at least `wantPow` bits of committed work (18 by default), weighs 1 at that level and twice as much per extra bit, up to 4. When the weight passes its own threshold, it copies the video. Seeders with different thresholds join at different levels of demand. See [Fake demand](#fake-demand).

### Supply

- **An offer** is an addressable Nostr event, one per video per seeder. It carries the seeder's URL, its price per segment and its mint. A NIP-40 expiry makes it lapse unless refreshed, which the seeder does while it holds the video.
- **Payment** uses the same payment channels as keys (`src/lib/channel-receiver.ts`, shared with the key server). Each segment is paid with a signature and no mint call. A segment with no payment gets 402; the manifest is free.
- **Upload capacity.** Past it, a seeder answers 503 busy *before* looking at the payment, and the viewer takes its payment back.
- **Pieces.** As with torrent pieces, a seeder sells each segment as soon as it has it. A request for one it doesn't have yet gets a 404, and the viewer tries another source.
- **Seeders buy from seeders.** When the free mirror is busy, a seeder buys the copy from another seeder that already has it, paying per segment like a viewer. Its earnings go into the same wallet, so selling funds buying. The first seeder of a video becomes the paid source for the next.
- **A replication lane on mirrors.** A mirror can keep a little capacity for requests marked `X-PPK-Replicate`, so the first copy gets out while viewers keep it busy. Anyone can send the header, but abusing it only competes with seeders, inside that small quota.
- **Dropping.** With no sales for a while (10 minutes in the demo), the seeder deletes the copy and publishes an offer that has already expired. Notes keep a copy only while it is selling.

### The viewer's rules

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
- **`scripts/seed-smoke.ts`** (13 browser checks against the demo, which now runs two seedboxes):
  - Playwright makes the free mirrors answer busy for one viewer. The player buffers and posts a wanted note; both seedboxes copy the video from the mirrors and offer it.
  - The viewer finishes on 6 segments bought from a seeder (6 sat) and 6 keys bought from the creator. The ledger and the seeder's own count agree, the channel to the seeder closes at the end, and the network page lists the seeder.
  - A second viewer, with the mirrors free, pays no seeder.

## Limits

- **Demand can still be faked, at a price.** Wanted notes need proof of work and only sales keep a copy ([Fake demand](#fake-demand)), so a flood without work moves nothing. Someone who pays the work (cheap on a GPU) can still make each seeder copy a video once per strike period, and seeders still lose that copy's bandwidth (or the upstream price, if they bought it from another seeder). An attacker who also runs a seeder could sell those copies to honest seeders; the strike and the `maxUnproven` cap bound it, not prevent it.
  - **Not built:** relays rate-limiting ephemeral events; seeders checking for themselves that the free mirrors named in a note really answer busy.
- **Seeders see which addresses fetch which ciphertext,** like any mirror. A seeder's channel links one viewer's purchases from it. Addresses are now hidden: viewers reach seeders through the Oblivious HTTP relay (TUBE.md, "Network privacy"), so a seeder sees purchases, not who makes them. The channel's linking is inherent; spreading over seeders limits it.
- **Long-tail videos still need a host.** Seeding follows demand, so a video nobody watches falls back to the creator's own mirror. A creator can pay a seeder to hold a video in advance: `seed()` exists, but there is no payment flow for it yet.
- **Fees are per channel.** At these tiny volumes on a whole-sat-fee mint, opening and closing a seeder channel costs more than the bandwidth. Millisat mints and longer viewing fix most of that.
- **Seeders are paid per segment, not per byte.** Segment sizes vary, and each seeder prices segments as it likes.
- **Wanted notes at a billion viewers:** a popular video would draw a flood of notes. Each viewer sends at most one every 10 seconds, seeders need only a sample, and relays may drop ephemeral events freely. A relay publishing aggregate counts would scale better.
