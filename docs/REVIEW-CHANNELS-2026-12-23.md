# Review of channel mode (2026-12-23)

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


This is an independent, adversarial review of channel mode as of `a2c1de0`. It covers the viewer's payer (`src/lib/channel-payer.ts`), the receiver (`src/lib/channel-receiver.ts`, the channel parts of `src/lib/keyserver.ts`), and the session, give-away, viewing lock and in-flight code (`src/web/session.ts`, `src/web/give-away.ts`, `src/lib/viewing-lock.ts`, `src/lib/in-flight.ts`). It also covers the watchtower (`src/tube/watchtower.ts`) and the channel UI in `src/web/tube/app.ts`, all read against `docs/CHANNELS.md` and the draft spec (`docs/spec/nut-xx-spilman-0b88306.md`).

Each demonstrated finding has a test in `test/review-channels.test.ts` that fails on `a2c1de0`:

```
node --import tsx --test test/review-channels.test.ts
```

The tests need the test mint at :3338. They drive the app's own classes against it: `KeySession`, `ChannelPayer`, `GiveAway`, the key server and the channel receiver. Where a finding needs a stand-in, the test supplies a small HTTP one:

- a proxy that delays some mint requests;
- a key server front that lies about a close;
- a slow mirror;
- a minimal paid seeder built on the same channel receiver as `src/tube/seeder.ts`.

Fail counts are from separate runs of the file on `a2c1de0`, with `src/` unchanged. No `src/` file was changed.

I formed the findings below before reading `docs/AUDIT-2026-12-22.md` and `docs/GAPS.md`. Only then did I mark which ones are already known.

## Findings, ranked

| # | Class | Finding | Demonstrated | Known? |
|---|---|---|---|---|
| R1 | **Money (creator)** | Keys paid while a close waits on its pre-close mint check are served, then the close executes at the balance fixed before the check. Any viewer can get keys free on its own close. | Yes, 2 tests | New |
| R2 | **Money (viewer)** | A short lifetime in the key server's offer, or a device clock about an hour fast, opens a channel per key. A closed tab then gives every one of them away: 60 sat for 4 keys in the test, against "up to 16 keys' worth". | Yes, 2 tests | New |
| R3 | **Money (viewer)** | A key server that answers a close with "closed at the whole capacity" and no signatures makes the viewer forget a channel whose funding is unspent. The change is burned. | Yes | New |
| R4 | **Privacy** (not opt-in) | The default mode ("Per segment: a fresh ecash token for each key") opens payment channels to paid seeders, which are on by default. These channels are given away when the tab closes and left over like key-server channels. | Yes | Mechanism known (GAPS D9; AUDIT line 351); its reach to default-mode viewers, and the labels, are new |
| R5 | **Privacy** | If the tab closes while a finished video's channels settle (`onended` calls `stay()` first), nothing is given away. The change is left for "Close all", which links. | Yes (modelled) | New |
| R6 | **Privacy** | When the key server closes a channel under a live viewing, its change is collected only at the viewing's end. If the tab closes first, the change is left for "Close all". | Yes | New (S6 is related but different) |
| R7 | **Privacy / liveness** | A segment bought from a paid seeder after the viewing settled opens a new seeder channel and takes the viewing's lock again. That channel is left over. | Yes, 2 tests | New (sibling of `ba9506c`, which fixed the key path only) |
| R8 | **Privacy (timing) / doc deviation** | The next viewing's channel is opened and paid before the previous viewing's close when a purchase was in flight. This contradicts CHANNELS.md:271. | Yes | New |
| R9 | **Privacy** | A wallet that can fund one channel but not the next switches to per-key tokens mid-viewing. That shows the key server a balance threshold, the class of leak the halving fix removed. | Yes | New |
| R10 | **Privacy (low) / doc deviation** | The watchtower is handed each full channel of a viewing still in progress. This contradicts CHANNELS.md:273 and the receiver's own comment. | Yes | Mechanism known (AUDIT line 67); the contradiction is new |

The remaining items are suspected or minor (listed after the findings): a receiver that may retry a close forever after a refund, and clock-skew side effects.

---

### R1. Keys paid during a close's pre-check are never paid (Money: creator)

**What happens.** On an ordinary channel, `SpilmanReceiver.close` (`src/lib/spilman/receiver.ts:495-512`) works in this order:

1. It fixes the plan: the balance and signature it will execute.
2. It awaits `checkCommitment`, a NUT-09 restore at the mint, the defence against a blocked close.
3. Only then does it set `rec.status = 'closing'`.

During that await, `payNow` (`channel-receiver.ts:680`) still sees `status === 'open'` and no `u.closed`. So it accepts new payments, `consumed` grows, and the keys are served. The close then executes the plan fixed in step 1. Every key paid in the window is released and never paid.

Every close without `checked` has this window:

- the payer's own close (`POST /channel/<id>/close`, `channel-receiver.ts:608`);
- `closeAbove` (`channel-receiver.ts:666`, `void closeChannel(...)`);
- `closeIdle` (a site's claim);
- `closeAll`.

`closeExpiring` passes `checked`, so it has no window.

**Scenario.**

- *An attacker viewer.* It buys one key, asks the key server to close at 1, and right away pays for keys 2 to 16 on the same channel. Every key served before the restore returns is free. It gets its 15 sat of change back and repeats this on the next video. Nothing else is needed: no closeAbove, no site, no timing luck, and the window is one mint round trip on every channel.
- *Honest timing.* With `closeAbove`, the payment after the one that crosses the limit lands in the window. In the demo (500 sat) that takes keys priced at 32 sat or more, or a bigger channel. With `closeIdle`, a paused viewer resumes while a site claims.

**Tests.** Both use `R1` in the test file, with the key server's mint behind a proxy that delays `/v1/restore` by 600 ms:

- "covered by the balance the key server closes it at (closeAbove)": with `closeAbove: 3`, key 3 is served and the channel is closed at 3 with 4 consumed. **Fails 8/8 on a2c1de0.**
- "covered by the balance of a close the viewer asked for": the app's payer settles at 2 while a second copy of the same channel pays keys 2 to 5. All 4 are served (HTTP 200), and the channel is closed at 2 with 6 consumed. **Fails 4/4 on a2c1de0.**

**Known?** No. The audit covers retries (F1, F2), give-away copies during a close (line 144) and a payment in flight at pagehide (line 154), but not payments during the pre-check.

**Fix.** Stop taking payments from the moment a close begins:

- In `closeChannel`, before any await, mark the channel closing in `usage` (or set `rec.status = 'closing'` before the check, and back to `open` if the check fails without a block).
- Have `payNow` refuse while `closing.has(id)`.

Alternatively, re-read `rec.balance` after the check and re-plan (and re-check) if it rose. The first is simpler and also covers `collect`'s await.

---

### R2. A short-lived offer or a fast device clock: a channel per key, all given away (Money: viewer)

**What happens.** `ChannelPayer.open` sets the expiry to `offer.now + min(max(3600, offer.min_lifetime), offer.max_lifetime)` (`channel-payer.ts:514`). It accepts any `max_lifetime`, and any `offer.now` within `MAX_CLOCK_GAP` = 3600 s of the device clock (`:136`, `:504`). `usable()` then requires `expiry - Date.now()/1000 > 120` on the device clock (`:461`, margin default `:563`).

Either of the following leaves every new channel unusable for the next key:

- an offer whose `max_lifetime` is at most 120 s;
- a device clock 3480 to 3600 s ahead of the key server's.

So each key opens a new channel: an 18-sat funding swap for a 1-sat key. Each such channel is not full, so `GiveAway.fire()` gives each one away at its whole capacity when the tab closes.

With a smaller gap (say 3000 s), a channel stops being usable after about 8 minutes, not when it is full. The stale channel is not settled. It stays open in the viewing and is given away whole at pagehide.

**Scenario.**

- *A dishonest key server.* It advertises `max_lifetime: 120`. A viewer who closes the tab after N keys gives it about N × 15 keys' worth, up to the keepalive budget (about 27 channels at 2 × 1.1 KB). At 10 sat a key, that is over 4,000 sat for 27 keys. It costs the key server nothing; an honest viewer's settle at the end of a finished video still returns the change.
- *An honest key server.* A viewer whose device clock is an hour fast (a wrong time-zone or DST setting) and a few seconds slow besides passes the 3600 s check and gets the same behaviour. Each key also costs a mint swap, as in online mode, and the funding swaps drain the wallet until R9's switch to tokens.

**Test.** `R2`, with a front that rewrites `/channel/info`:

- "a key server whose offer allows a 2-minute lifetime";
- "a device clock 58 minutes fast" (`offer.now` 3500 s behind the device).

Both find 4 keys bought on 4 channels and 4 given away, 60 sat at stake. The key server closed them at 64 sat for 4 sat of keys. **Each fails 7/7 on a2c1de0.**

**Known?** No. Audit F5 is about the keepalive budget once there are many channels, not about what creates them. CHANNELS.md:319 and :330 and the channel-mode label say "at most 16 keys' worth".

**Fix.** Do all three:

- Refuse an offer whose `max_lifetime` is under what the payer asks for (3600) as `ChannelRefused`, so the viewing pays per key.
- Keep the offset `offer.now - local` with the channel and compare expiry in the receiver's time in `usable()`, or lower `MAX_CLOCK_GAP` well below the lifetime minus the margin.
- When a channel stops being usable for time while it still holds change, settle it there and then (a cooperative close within the same viewing links nothing new), not at the end or by give-away.

A cap in `fire()` on what one viewing gives each receiver would bound whatever remains.

---

### R3. A lying close reply makes the viewer forget its change (Money: viewer)

**What happens.** In `settleNow` step 1 (`channel-payer.ts:1017-1023`), a reply with `executed: true` is accepted as soon as `sender_signatures.length` equals the number of sender outputs at `reply.balance`. At `balance = capacity` that number is 0. So a reply of `{ executed: true, balance: <capacity>, sender_signatures: [] }` needs no signature. Nothing then checks that `reply.balance` is at most the balance the viewer signed, or asks the mint whether the funding was spent. The channel becomes `closed` and is retired and forgotten, while its funding is unspent at the mint.

The refund key goes with the record. Afterwards the key server can close at the real balance, or no one does, and either way the viewer's change is burned.

**Scenario.** A dishonest or buggy key server answers every close this way. Every channel-mode viewer who finishes or leaves a video loses capacity minus used: 14 of 16 sat in the test, and up to 16 keys' worth per channel. The key server gains nothing directly (griefing), but the viewer cannot tell.

**Test.** `R3`, "the viewer keeps a channel whose funding the mint shows unspent". It finds the channel forgotten after the settle, with `checkProofsStates(funding)` all UNSPENT. **Fails 7/7 on a2c1de0.**

**Known?** No. The spec says "Do not infer a refund, zero payout, or successful settlement from absent close signatures" (nut-xx-spilman, "Recovery"), so this is also a deviation from the draft.

**Fix.**

- Accept a notice only if `reply.balance <= s.balance`. Above it, the receiver claims money the viewer never signed.
- When the notice carries no sender outputs, confirm with NUT-07 that the funding is spent before treating the channel as closed. Otherwise fall through to step 2: recover from the mint, or keep the channel for a refund after expiry.

---

### R4. The default mode opens payment channels to paid seeders (Privacy, not opt-in)

**What happens.** `app.ts:778` passes `seedPayer: channels` to every session, whatever the mode. Paid seeders are on by default (`app.ts:139`). In mode `online`, the default, labelled "Per segment (a fresh ecash token for each key)", a segment that no free mirror can serve is bought from a paid seeder through a payment channel (`session.ts:278-298`). That channel has 16 segments of capacity and is scoped to the viewing. It is given away when the tab closes (the GiveAway is armed in every mode), and it is left over in the cases of R5 to R7.

`app.ts:133-134` says channels "stay opt-in until shown to link nothing more".

**Scenario.** A default-mode viewer watches a video whose free mirrors are busy, which is the case paid seeding exists for. The page opens a channel to the seeder without any opt-in. When the tab closes mid-video, up to 16 segments' worth goes to the seeder, a give-away the relay can tell apart (S5). The seeder's channel links that viewer's purchases from it (GAPS D9).

**Test.** `R4`, "an online viewing whose free mirrors are busy opens no channel". In mode `online`, with unreachable free mirrors and a paid seeder, 1 channel is opened and 1 is given away on `fire()`. **Fails 7/7 on a2c1de0.**

**Known?** These are known:

- GAPS D9: "a seeder's channel links one viewer's purchases from it";
- the audit (line 351): "Paid seeders' channels are given away like the key server's";
- CHANNELS.md:320 says "a seeder takes only channels".

What is not stated anywhere is that this applies to default-mode viewers who never opted into channels, and the online label does not say it.

**Fix.** Do one of these:

- Turn paid seeders off by default, with a label stating what they link: a channel per seeder per viewing; a closed tab gives up to 16 segments' worth to each; leftovers go to "Close all".
- Buy seeder bytes with per-segment tokens in `online` mode.

Either way, the online label should mention seeders.

---

### R5. A tab closed while a finished video settles: no give-away, change left for "Close all" (Privacy)

**What happens.** `video.onended` (`app.ts:887-888`) calls `stay()` first, which removes the pagehide and freeze listeners. Only then does it start `settleViewing(s)`. The settle asks the key server, through the relay, to close at `final` = used: two mint swaps there, then the change comes back.

If the viewer closes the tab in that time:

- nothing is given away;
- the page dies before it records the change;
- the key server closes anyway, at `used`.

The next page load finds the channel open in storage with the change at the mint: a leftover that only "Close all" takes back, and "Close all" tells the mint and the creator that the viewer of that video is back. In-app navigation (`cleanup`, `app.ts:891-893`) has the same window.

**Scenario.** A viewer watches a video to the end and closes the tab within a second or two. This is the most common way to leave a finished video.

**Test.** `R5`. The key server's close is delayed 1.5 s; the test models the page's death as a store whose writes are lost after pagehide. It finds 14 sat left over on the next load, after asserting that the key server closed at the 2 sat used. **Fails 11/11 on a2c1de0.** Ten runs failed on the leftover assertion. One run failed on a timing precondition (the close had not landed within 2.5 s), which is now a wait.

**Known?** No. S5 concerns the relay telling a give-away from a close, not this. CHANNELS.md:338 lists only a crash, or a channel still opening, as the source of leftovers.

**Fix.** Keep the give-away armed until the settle has finished: call `stay()` in the settle's `.then`, not before it. If the page goes mid-settle, `fire()` sends the give-away. If the close at `used` landed first, the give-away finds the channel closed and the change is lost at the mint, as for "a give-away that never arrives" (CHANNELS.md:356). Either way the device forgets the channel and nothing links later. The owner's S5 answer (sending normal closes twice, as keepalive requests) would fit here too.

---

### R6. Change of a channel the key server closed under a live viewing (Privacy)

**What happens.** When the key server closes a viewing's channel while the viewer is still there, the payer's next `buy` gets "channel closed", marks it `closed-remote` (`channel-payer.ts:653`) and opens a new one. The key server may close for any of these reasons:

- `closeIdle` at any site's claim, for a channel idle 20 s, that is, a paused viewer (`keyserver.ts:682`);
- `closeAbove`;
- the expiry margin after a long pause;
- the watchtower.

The old channel's change is collected only by the viewing's settle. `GiveAway` gives only open channels, so if the tab closes mid-video, the `closed-remote` channel stays in storage with its change at the mint, for "Close all".

**Scenario.** A viewer pauses for 20 s while a site claims commission, resumes, and closes the tab mid-video. The 14 sat of change in the first channel wait for "Close all", which links.

**Test.** `R6`. The key server has `closeMarginSec: 4000`, standing for any such close. The viewer buys 2 keys, `closeExpiringChannels()` runs, and the viewer buys a third key on a new channel. Then `fire()` and `pageGone()`. The next load finds a `leftOver` of 14. **Fails 7/7 on a2c1de0.**

**Known?** The audit's S6 concerns closeIdle keeping signed-ahead credit, not the change being stranded. CHANNELS.md:219 says "the old change is collected (tested)", which holds only if the viewing ends in-app.

**Fix.**

- Collect a `closed-remote` channel's change at once, within the viewing: a NUT-09 restore in the same viewing links nothing new.
- On the receiver side, let `closeIdle` close only full channels (see S6 below), which removes the most common trigger.

---

### R7. A seeder segment bought after the viewing settled (Privacy / liveness)

**What happens.** `ba9506c` stopped key purchases after `settleChannels` (the `ending` flag). It did not cover the seeder path:

- `fetchFromMirrors` (`session.ts:278`) checks only `this.stopped`, not `ending`.
- It then calls `holdLive()`, which takes the viewing's Web Lock again after the settle released it, and `payer.buy(...)` with the viewing's scope (`:297-298`).

`hls.destroy()` aborts the loader, but `fetchCipher` goes on. A segment fetch that comes or finishes after the settle therefore opens a new channel to the seeder (18 sat of funding) and pays a segment on it. That channel stays open, and the lock is held again, so "Close all" skips the channel while the tab lives. The new video's GiveAway does not know it, so it ends up as a leftover.

**Scenario.** A viewer switches videos while hls.js has a segment request in flight and the free mirrors are busy.

**Tests.** `R7` uses the minimal paid seeder:

- "asked for as the player is torn down" (fetch after settle);
- "in flight as the viewer leaves" (a slow free mirror, then the seeder).

Both find 1 channel of the viewing open with 15 sat after the settle, and the viewing's lock held. **Each fails 7/7 on a2c1de0.**

**Known?** No. The audit (line 1947) describes `ba9506c` for key purchases only.

**Fix.**

- In `fetchFromMirrors`, check `this.ending || this.stopped` before the seeder path, and again after `holdLive()`, right before `buy`.
- Have `holdLive()` refuse once the viewing has ended.

---

### R8. The next viewing opens its channel before the last one closes (Privacy timing; doc deviation)

**What happens.** `settleChannels` (`session.ts:345-350`) sets `ending` and then awaits `this.queue`, the viewing's in-flight purchase including its segment fetch, before it puts `p.settle(scope)` on the payer's serial queue. Meanwhile the next viewing's first `buy` goes on that queue first. So the key server, and the mint, see B's channel funded and paid before A's close.

CHANNELS.md:271 says: "The next viewing's funding waits for that settle (ChannelPayer runs them in order), so nothing of A happens after B has begun."

**Scenario.** A viewer switches videos while a key purchase of A waits on its segment. The key server sees A and B overlap, one channel opened while another of the same timing pattern is still open, and then A closes right after B opens. That ties the two viewings together.

**Test.** `R8`. A's segment 1 comes from a mirror 1.5 s away. The test calls `A.settleChannels()` and then `B.buyKey(0)`. The key server's log shows "opened B" before "closed A". **Fails 7/7 on a2c1de0.**

**Known?** No.

**Fix.**

- Put the scope's settle on the payer's queue synchronously in `settleChannels`, before any await.
- Have the in-flight purchase check `ending` synchronously right before `channels.buy`, which `ba9506c` partly does.
- Alternatively, have the app await the previous viewing's settle before the next viewing's first purchase.

---

### R9. One channel's funding but not two: a mid-viewing switch to tokens (Privacy)

**What happens.** `ShortOfFunds` is checked per channel. A wallet that can fund the first channel of a viewing but not the second opens the first. At key 16 it gets `ShortOfFunds`, a subclass of `ChannelRefused`, sets `channelRefused`, and pays the rest of the viewing per key (`session.ts:536`). So the key server sees one viewing pay 16 keys by channel and then the rest by token. That tells it the wallet held about one channel's funding, not two: a balance threshold an online viewer never shows.

The docs (CHANNELS.md:260, :268, :320, and session.ts:24-26) say a wallet short of a channel "pays that viewing per key ... looks like an online viewer". That holds only for the first channel.

**Test.** `R9`. An 18-segment video with a wallet of 30 sat shows 16 keys "by channel signature", then 2 by token, in one viewing. **Fails 7/7 on a2c1de0.**

**Known?** No. The halving leak (review item 5) was fixed for the first channel only.

**Fix.** Decide at the viewing's start from what the viewing can need: min(rest of the video, budget), in channels of 16. If the wallet cannot fund them all, pay the whole viewing per key. Alternatively, when a later channel cannot be funded, stop with "insufficient funds", as an online viewer that runs out does, rather than switch.

---

### R10. The watchtower gets the channels of a viewing still in progress (Privacy, low; doc deviation)

**What happens.** `uploadToTower` uploads a channel once it has been idle for `idleSec` (default 60). A full channel in a long viewing is idle as soon as the viewer moves to the next one, so about 60 s later the tower holds it: its id, balance (full) and expiry. Every such channel follows. The tower learns the viewing's pace at 16-key granularity, while the viewer is still watching.

CHANNELS.md:273 says: "for a per-viewing channel closed while the viewer is there, never". `channel-receiver.ts:132-139` says "Channels closed while active (the usual case) never reach it".

**Test.** `R10`. A key server with a tower and `idleSec: 1`, standing for 60 with 1-second segments standing for 4-second ones. After the first channel fills and the viewer goes on, `uploadToTower()` hands the tower 1 or 2 of the viewing's channels. **Fails 8/8 on a2c1de0.**

**Known?** The mechanism, idle channels reaching the tower after 60 s, is in the audit (line 67, F2's context). The contradiction with the docs is not.

**Fix.** Treat a full channel as "settled by its payer later". Do not upload it until its deadline is near (`nearSec`), or fix the docs. The receiver holds a signature for the whole capacity, so the tower adds nothing for it until then.

---

### Suspected, not demonstrated

- **A receiver retrying a close forever after a refund.** This needs the payer to refund after expiry while the key server never closed, for example a key server down for the whole lifetime. `execute()` then finds the funding SPENT and calls `recoverClose`, which finds no commitment outputs. If that throws, `closeExpiring` will retry at every `checkMs` for good: a mint query per channel per tick, and a log line. I read this but did not test it.
- **Clock skew in the refund path.** The payer's refund after expiry is timed by the device clock against an expiry in the receiver's time, which can be up to an hour apart. A slow device refunds up to an hour late. A fast one tries before expiry: the mint refuses and the payer retries. This is liveness only.
- **The fast path's `known.price`** (session.ts) assumes one price per video. Packaging makes prices uniform, so I see no effect.

---

## The four items awaiting the owner's decision

- **S2** (commission only while every key allows it): I agree. With a channel per viewing, only a modified site page reaches this case. The rule is cheap and matches the per-video terms.
  **Decided and built (2026-12-23):** as recommended (AUDIT S2).
- **S4** (when a viewing counts as busy): I agree that a paused video should count as busy. Note that R7 makes a viewing look busy after it ended, because its lock is taken again by a late seeder purchase. Fixing R7 matters for S4's answer to hold.
  **Decided and built (2026-12-23):** as recommended (AUDIT S4). R7 was fixed already (its test passes); the new busy tracker has its own lock per viewing, which a late event after the viewing ended does not take again.
- **S5** (sending normal closes twice): I agree, and would go further. If the end-of-viewing close is sent the same way as a give-away (two keepalive copies), it also survives the tab closing, which is most of R5.
  **Decided and built (2026-12-23):** two keepalive copies, two encapsulations, no credentials or referrer, as a give-away (AUDIT S5).
- **S6** (closeIdle and signed-ahead credit): I agree, but the proposed answer (skip channels holding unused credit) is too narrow. I would have `closeIdle` close only **full** channels. A non-full channel closed under a paused viewer strands its change (R6) and opens R1's window. The commission on it can wait for the viewer's own close, minutes later.
  **Decided and built (2026-12-23):** full channels only, and commission on what a close keeps only for the payer's own close (AUDIT S6).

---

## Are channel mode's privacy label and docs accurate?

The owner's rule is that an opt-in must say plainly what it links. Against that, the channel-mode label (`app.ts:1109`) is close but not accurate:

- "Closing the tab mid-video gives what is left in its channel, up to 16 keys' worth, to the creator." This is wrong in two ways:
  - A paid seeder's channels are given away too, up to 16 segments' worth per seeder (R4).
  - A short-lived offer or a clock about an hour fast makes it one channel per key, each given away (R2).
- "taking it back later would tell the creator and the mint that the viewer of that video is back". This is right, but the label implies leftovers happen only on crashes. The "Close all" note (`app.ts:1130`) says "the page crashed or was killed, or closing the tab came as a channel was opening". Missing causes:
  - closing the tab right after a video ends (R5);
  - a channel the key server closed while the viewer paused (R6);
  - a seeder segment after leaving a video (R7).
- "a few links per-segment tokens do not allow: see GAPS V2". This is too vague for an opt-in, and GAPS V2's status reads "fine", so a reader would conclude nothing is linked. The label should name the links:
  - the key server sees one viewing's keys as one payer, with its pace;
  - the mint sees funding and close amounts in 16-key steps, and the close time is the viewing's end;
  - each paid seeder's channel links that viewer's purchases from it (D9);
  - the relay can tell a closed tab from a finished video (S5);
  - the watchtower sees each full channel as it fills (R10);
  - "Close all" links every leftover.

The other labels and docs:

- **The "Per segment" (online) label** says "a fresh ecash token for each key". This is accurate for keys, but the default seeder setting buys bytes through channels (R4). The seeder checkbox says "by channel signature" without saying what that links or costs on a closed tab. The `app.ts:133-134` comment ("channels stay opt-in") does not hold for seeders.
- **The prepay label** says "unused prepaid keys are refunded when you leave the video". This is not true when the tab is closed (the credit is given away) or when a site's claim closes the channel (S6).
- **CHANNELS.md** has these inaccuracies:
  - :219, "the old change is collected", but only if the viewing ends in-app (R6);
  - :260, :268 and :320, "pays that viewing per key ... looks like an online viewer", but only for the first channel (R9);
  - :271, the ordering claim (R8);
  - :273, the watchtower claim (R10);
  - :319 and :330, "Still at most 16 keys' worth", which fails because of R2 and seeder channels;
  - :338, the list of leftover causes (R5 to R7).
- **The "Check later" label** (`app.ts:1144`) is accurate as far as I can tell.

---

## What I did not check

- **The rerandomized mint (:3341) and the two-keyset mint (:3342).** R1 does not apply to rerandomized channels: they have no pre-check. R3's zero-output case may differ under rerandomized closes. I did not run either mint.
- **Multi-mint receivers, the msat mint (:3340) and the no-fee mint (:3339).**
- **A real browser.** No test drove the live demo. R5 is modelled with the app's classes and a store that loses writes after pagehide, not with Brave's actual unload. I did not measure the settle's real duration through the relay, which is the size of R5's window. bfcache and freeze behaviour is not re-checked.
- **The full test suite.** Only `test/review-channels.test.ts` was run, as asked.
- **The OHTTP layer, the vault (V5), the dsearch payer, sites' commission paths beyond what R1 and R6 touch, and closeExpiring at scale.**
- **Two tabs beyond R1's second test.** The audit's R1–R4 and RS items cover cross-tab storage. I did not re-test them.
- **Fee accounting** in funding and close amounts, beyond R2's totals.

---

## Fixes (team-lead, on `integrate`)

Every finding R1 to R10 is fixed. `test/review-channels.test.ts` passes 13 of 13, 3 runs of 3.

| # | Fix |
|---|---|
| R1 | `payNow` (channel-receiver.ts) refuses a new payment while a close of that channel is in progress (`closing`). A payment repeated after a lost answer still gets its item. |
| R2 | A channel's expiry is judged in the receiver's time: the clock gap at the open is kept with the channel (`skew`), in `usable()` and in `settleNow`'s `dueWithin`. A viewing's channels too near their expiry to pay from are closed within the viewing before the next one opens. A short-lived offer is not refused; `test/linkability.test.ts` uses a 4 s lifetime for its refund-after-expiry case. Such an offer now costs the viewer a channel's open and close per key, but a closed tab gives away at most one channel. |
| R3 | A close reply is believed only for a balance the viewer signed. One that leaves the viewer no outputs is believed only once the mint shows the funding spent (NUT-07). Otherwise the channel stays, and the mint is asked. |
| R4 | Paid seeders are used in channel mode only. "Per segment" opens no channel: a video whose free mirrors are all busy waits for one. The online, seeder and channel-mode labels say so. |
| R5 | `app.ts`: `stay()` comes after the settle, at a video's end and on in-app navigation. A tab closed mid-settle gives away what is still open. |
| R6 | A channel the receiver closed under the viewing has its change collected before the purchase that found it closed returns. |
| R7, R8 | `ChannelPayer.settle` with a scope marks it ended at the call: `pay` refuses that scope from then on (`ViewingEnded`), so a retry after the close cannot open a channel. `KeySession.settleChannels` queues each payer's settle at once, before anything a next viewing asks for. The seeder path checks `ending` too, and `holdLive` refuses once the viewing has ended. |
| R9 | `ChannelWant.total`: a viewing's first channel opens only if the wallet can fund every channel it may need (the rest of the video, as far as the budget goes). Otherwise the whole viewing pays per key. A viewing that paid by channel and cannot fund its next one stops, as an online viewer who runs out does. |
| R10 | A full channel is not handed to the watchtower before its deadline is near. |

**Tests changed to fit the fixes, with their assertions unchanged:**

- **R4:** `buyKey(0)` now throws ("no mirror could serve segment 0"), because no seeder is paid in online mode. The test catches it.
- **R5:** the fix is in `app.ts`, which no Node test runs. The test now models the fixed order: the give-away fires at pagehide, during the settle. Before the fix it called no `fire()`, as the app did.
- **R9:** the precondition "bought past the first channel" no longer holds. A 30-sat wallet now pays per key from the start, and runs dry after 11 keys. The assertion that it never switches is unchanged.

**Costs of these fixes, for the owner:**

- **R4:** a default-mode viewer can no longer buy from paid seeders. With every free mirror busy, the video waits. Token-paid seeders would restore this without a channel.
  - **Built (2026-12-23, branch `tseed`):** seeders also take a fresh token per segment, and a default-mode viewer can buy from them that way, never by channel (SEEDING.md, "Token-paid seeders"). R4's test is unchanged and passes. It links no two activities for any observer or pair, and amounts narrow no video more. But the mint learns which seeder a viewing bought from, and seeders' offers name the few videos they hold, so it is **opt-in** ("In Per-segment mode too", off by default), and its label says so.
- **R9:** a wallet that can fund one channel but not the whole viewing pays per key, with more fees, so it watches less. In the test: 11 keys, not 17 or more.
- **R2:** a key server offering a lifetime under 2 minutes makes each key cost a channel's open and close.

---

## Fix check (f60c831)

I checked the diff `909de5e..f60c831` (6b33040, 8cc2511, f60c831) adversarially, on my branch with integrate merged in (the tree is f60c831's, plus this section and its test).

New tests are in `test/review-channels-fixes.test.ts`:

```
node --import tsx --test test/review-channels-fixes.test.ts
```

Every test fails 3/3 on f60c831. I also ran them once on a2c1de0, in a throwaway detached worktree that is now removed:

- C3, C4 and C5 pass there, so the fixes brought them.
- C1 and C2 fail there too, for the reasons given below.

`test/review-channels.test.ts` passes 13/13 on f60c831 in my run, as the fixes table says.

### Summary

| # | Class | Brought by | What happens | Test |
|---|---|---|---|---|
| C1 | **Money (viewer; burned)** | R5 fix (my suggestion) | A tab closed while a finished video settles loses the change of the channel whose close is in flight. Neither the viewer nor the creator gets it. Before the fix it was kept, for "Close all". | Fails 3/3 on f60c831 |
| C2 | **Money (viewer, to a dishonest key server)** | R2, not covered by its fix | A key server that offers short lifetimes and refuses cooperative closes still gets one channel per key, all given away at tab close: 60 sat for 4 keys, as before. | Fails 3/3 on f60c831 (and on a2c1de0) |
| C3 | **Money (creator, if the key server goes down)** | R10 fix (my suggestion) | A full channel reaches the watchtower only 10 minutes before its deadline. A key server that goes down before then loses the creator's 16 keys' worth. | Fails 3/3 on f60c831; passes on a2c1de0 |
| C4 | **Money (viewer; one key; prepay opt-in)** | R1 fix | A prepaying viewer who leaves with a key in flight is charged for it in the cooperative close. The key, which arrived during the pre-check, is refused. | Fails 3/3 on f60c831; passes on a2c1de0 |
| C5 | **Liveness** | R6 fix (and R2's close-before-open) | A key already paid for waits for the old channel's change to be collected (a key-server round trip and a mint swap) before it reaches the player: 4.2 s with a slow mint. | Fails 3/3 on f60c831; passes on a2c1de0 |

No fix creates a new privacy link that I could find. The notes after the findings cover smaller points, and two observations on R9.

### C1. A tab closed while a finished video settles: the change is burned (Money: viewer)

**What happens.** Since 8cc2511, `onended` starts the settle and leaves the give-away on pagehide until the settle is done. The settle's close request (`final` = used) goes first. If the tab closes in the next second or two:

1. The give-away (`final` = capacity) reaches the key server after that close has begun.
2. `closeChannel` returns the close already running, at `used`.
3. `fire()` has forgotten the channel, and "Check later" is off by default.

So the viewer's change waits at the mint with no record anywhere to claim it. The key server took only what was used, so the creator does not get it either.

Before the fix, the app sent nothing, and the channel stayed for "Close all": recoverable, at the cost of a link. The change also applies to:

- in-app navigation (`cleanup`);
- a hidden tab frozen during an end-of-video settle, which may well have come back.

**Test.** `C1` models the fixed app (as the updated R5 test does): it fires the give-away at pagehide, 0.3 s into a settle whose close takes 1.5 s. The key server closes at 2 of 16, and the next load knows nothing of the channel, so 14 sat are lost. On a2c1de0 the test also fails, because it calls `fire()`. The app at a2c1de0 did not fire at this point, and R5 shows it kept the channel. This test is why the changed R5 test passes: its "nothing left for Close all" holds because the money is gone. Its own precondition says so: "closed at the 2 sat used".

**Known?** This is my own R5 suggestion, which said the change would be "lost at the mint" if the close landed first. I underweighted that it almost always does, because the settle's request leaves first.

**Fix.**

- **Settle when the viewing's last key is bought, not at `ended`.** That is a buffer's length (8 s or more) earlier, so the close is usually done before the viewer can close the tab. The key server already sees when the last key is bought.
- **Order the settle with change first.** Close the channels with change first, newest first, and full channels last, since they hold nothing of the viewer's.
- **Skip the NUT-07 for full channels.** Skip the R3 fix's funding-state query when `used === capacity`. This shortens the window (see note N4).
- **Change the label.** Add "closing the tab in the seconds after a video ends may lose its change".

**Built (2026-12-24, the owner's decision): the key server carries out a give-away that comes during its close's pre-check.** `SpilmanReceiver.close` takes `latest` (the key server's `execute` sets it). If a higher balance was signed while the pre-check ran, which only a give-away can bring then (R1 refuses payments once the close has begun), the close is planned again at it, and that balance is checked at the mint in turn. The decision is made after the pre-check and before the record is marked closing, with nothing awaited in between, so the close goes to the mint once, at one balance. Once the swap is sent, the record is `closing`, the give-away is not taken (`receivePaymentChecked` wants it open), and the close at `used` goes on. The give-away is checked as any is: signature, a balance above the one signed and at most the capacity. On the viewer's side, the settle that a tab sent before its give-away now ignores the reply for a channel given away or forgotten meanwhile, and does not ask the mint about it (it did, six requests, for nothing). Test: `test/review-c1-giveaway.test.ts`, with the key server's mint behind a proxy that holds the pre-check's restore (or the close's swap) for 1.5 s, and the give-away fired once that request has reached the mint. Before: closed at 2 of 16, 14 sat for nobody (and, with the key server's part alone, the viewer's settle asked the mint 6 times). After: closed at 16 with no outputs of the viewer's, one swap, and the key server holds the 16. Guards: the same give-away once the swap is at the mint changes nothing (closed at 2, one swap); a bad signature, a balance above the capacity, or one below the 2 agreed is not carried out. This `C1` test still fails and stays todo: both its requests are slowed on the way to the key server, so its give-away arrives after the close is done at the mint.

### C2. R2 is still open against a dishonest key server (Money: viewer)

**What happens.** The R2 fix closes a viewing's near-expiry channels before the next one opens. That only works if the key server accepts the close.

A dishonest key server can offer `max_lifetime` 120 and answer every close below the capacity with `503 cannot close yet`, an ordinary answer, while letting a give-away (`final` = capacity) through. Then:

1. `settleNow` cannot close the channel, and the mint shows it open and not expired, so it stays.
2. Each key opens another channel.
3. At pagehide every one of them is given away.

The test shows 4 keys on 4 channels, 4 give-aways and 60 sat at stake. The key server closed them at 64 sat for 4 sat of keys, the same numbers as R2 on a2c1de0. Each purchase also now waits on a refused close of every older channel, a growing delay.

CHANNELS.md:330 now says a short lifetime "does not multiply it", which holds only for an honest key server.

**Fix.** Do one or both of these:

- **Refuse short offers.** Refuse an offer whose `max_lifetime` is under a floor, say 15 minutes, as `ChannelRefused` (the viewing pays per key). Make the floor a `ChannelPayer` option so `test/linkability.test.ts` can keep its 4 s refund case.
- **Give away only the newest channel per receiver.** In `fire()`, give away only each receiver's newest channel in the viewing, and forget the older ones. Their change is lost either way, but refusing closes then gains the receiver nothing.

### C3. Full channels and the watchtower (Money: creator, if the key server goes down)

**What happens.** Since 8cc2511, `uploadToTower` does not treat a full channel as idle. It reaches the tower only when its deadline is within `nearSec` (10 minutes). A full channel holds 16 keys' worth, all the creator's.

If the key server goes down before that point and stays down past the deadline, nobody closes the channel:

- the tower never got it;
- the viewer forgot it at pagehide (full channels are forgotten with nothing sent), or settled it at the end, which needs the key server.

With a 1-hour channel, that leaves the creator exposed for the first 50 minutes. Before the fix the tower got it 60 s after it filled. This defeats the tower's purpose (T2) for the channels that matter most. It also covers every channel of a viewer who prepays a whole channel (`ahead` 0), which is at capacity from its first key, finished or not.

**Test.** `C3`: a viewer buys 17 keys and closes the tab. Half an hour later, by the clock, the key server's upload round hands the tower nothing. The full channel is still open at the key server. On a2c1de0 the tower holds it.

**Known?** This is my own R10 suggestion, and my claim there that "the tower adds nothing for it until then" was wrong. The tower is for the key server being down.

**Fix.** Choose the trade explicitly:

- **Upload on a schedule.** Upload full channels at a fixed point in the channel's life (say `setup + lifetime / 2`), not tied to when they filled. The tower then learns only "full by its half-life", not the pace.
- **Or keep the fix and say so.** Keep the current behaviour, and say in CHANNELS.md (the T2 paragraph and :273) that full channels are unprotected for most of their life.

### C4. A refused key that the close charges for (Money: viewer; prepay)

**What happens.** A viewer who prepays (`ahead` 8 or 0) buys key k from credit, and `pay()` counts it in `used`. While the key request is on its way, the viewer leaves. The settle offers `final` = used, which includes key k. The key server takes that cooperative close and fixes its balance, and the R1 fix then refuses key k because the close has begun. The close executes at `final`, so the viewer pays for a key it never gets. Before the fix, key k was served from credit during the pre-check, and paid for by the same `final`.

With `ahead` 1 there is no loss: the payment carries the new balance, and the close and the change follow the key server's balance.

**Test.** `C4` has a pre-check of 600 ms and key 1's request 300 ms on its way. The channel closes at 2 with 1 key served. On a2c1de0 it closes at 2 with 2 served.

**Fix.** During a close, refuse only what the close does not already pay for. Record the close's balance in `usage` when it begins, and still serve an item if `consumed + price <= that balance`.

### C5. A key held back by the change of a channel closed under the viewing (Liveness)

**What happens.** When a purchase finds its channel closed (by `closeIdle` at a site's claim, `closeAbove`, the expiry margin, or the R1 refusal), the change is collected before the key is handed over:

- `payNow`'s close-before-open (the R2 fix) collects `closed-remote` channels too, so it happens before the new channel opens;
- `buy`'s R6 collection would otherwise do it after.

That means a key-server round trip plus a mint swap. A slow mint holds the key for that long, and a key server that hangs on that close holds it for the 30 s timeout. The serial queue holds the viewing's seeder purchases meanwhile.

**Test.** `C5` slows swaps of locked proofs by 4 s, not funding swaps. Key 2 then takes 4.2 s; on a2c1de0 it took under 2.5 s.

**Fix.** Do not hold the purchase for it:

- open the new channel and return the key first;
- in `payNow`, do not collect `closed-remote` channels before the open; in `buy`, start the collection without awaiting it;
- the collection still runs on the queue, within the viewing.

### Notes (not tested)

- **N1, liveness (R9 fix with seeders).** `total` counts only the key server's channels. A wallet that passed the first channel's check can fund seeder channels from the same money. At the next key-server channel it is then short:
  1. `payNow` closes the viewing's seeder channels mid-viewing to free money (line 606).
  2. If that is not enough, the viewing stops (`SHORT_MIDWAY`).

  Counting one seeder channel per seeder in use in the reservation would avoid it.
- **N2, privacy (R9 fix), an observation.** The choice between channel and tokens now depends on min(rest of the video, budget). Two viewers with the same balance and different budgets can choose differently on a long video, so the budget setting shows; the docs say it must not set viewers apart. Before the fix, the budget showed through the mid-viewing switch instead, so this is not worse. Basing `total` on the rest of the video alone would remove it, at the cost of more viewings paid per key.
- **N3, liveness (R8 fix).** The next video's first key now waits for the previous viewing's whole settle. This is by design, but a key server of video A that hangs on closes delays video B by up to 30 s per channel (`KEY_SERVER_TIMEOUT_MS`). A bound on how long B waits would help.
- **N4, latency (R3 fix).** Every full channel's settle now asks the mint about its funding (NUT-07). That is only useful when the viewer signed the capacity without using it (`ahead` 0). Skipping it when `used === capacity` shortens the settle, and C1's window.
- **N5, replay (R7 fix; pre-existing for keys since `ba9506c`).** After `ended` the scope refuses purchases. Replay works from cached keys and ciphers. A segment never fetched cannot be bought, whether it was skipped before or comes from a new quality level while the mirrors are busy.
- **N6, refunds (R2 fix).** `settleNow`'s `expired` still uses the device clock, not `skew`. A device an hour fast asks for refunds early, and the mint refuses and the payer retries. One an hour slow refunds an hour late.
- **N7, nit (R8 docs).** A key request already sent when the viewer leaves can still reach the key server after the next viewing's channel opens, on a slow path. It is refused there. CHANNELS.md:271's "nothing of A happens after B has begun" holds for purchases, not for that request's arrival.
- **N8, nit (R1 fix).** The give-away route still records `final` as a payment (`receivePaymentChecked`) while a close is running. No item is served, but the record then shows the capacity for a channel closed lower.

### Answers to the questions asked

- **`ViewingEnded`.** Only `settleChannels` calls `settle` with a scope, and scopes are fresh per session. Nothing settles a scope that then goes on, except replay after `ended` (N5). The `ended` set is per payer and in memory, which fits a page.
- **R6's awaited collection.** Failures are swallowed (`.catch`), which is fine. The latency is C5, and the serial queue holds the viewing's seeder purchases meanwhile. In practice the collection runs in `payNow`'s close-before-open, so `buy`'s own collection finds nothing left.
- **R1's refusal and an honest in-flight payment.** With `ahead` 1 nothing is lost: the reply's balance governs the change, and the refused payment is undone. With prepay, see C4.
- **R9's `total` with a capped `max_capacity`.** It is consistent: `count` is `ceil(total / capped capacity)`, each channel at the capped funding. A key server can raise the threshold only slightly, by channel overhead. Seeders are not counted (N1).
- **R2's close-before-open.** The 4 s refund case in `test/linkability.test.ts` buys one key, so no second open runs and the close-before-open is not reached. With an honest short-lived offer, each key costs an open, a close and a sweep, which the fixes' notes acknowledge. A dishonest key server is C2.

### The three changed tests

- **R4:** fair. The assertions (no channel opened, none given) still mean what they meant.
- **R5:** fair as a model of the fixed app, but it now passes by losing the money (C1). It should also assert where the money went: back, kept, or to the creator.
- **R9:** fair for the decision at the start. But the test no longer reaches the path part-way through. A test where money leaves the wallet mid-viewing (another tab, or a seeder channel) would cover `SHORT_MIDWAY`.

### Labels and CHANNELS.md now

The labels:

- **The online label:** accurate.
- **The seeder label:** accurate.
- **The channel-mode label:** much better. The links are now named. It still misses:
  - closing the tab in the seconds after a video ends can lose the change (C1);
  - "up to 16 keys' worth" assumes an honest key server (C2).
- **The prepay label:** accurate. C4 is too small to name there.

CHANNELS.md:

- **:219:** accurate.
- **:271:** accurate for purchases (N7).
- **:273:** accurate about the pace, but it should state the cost (C3).
- **:320:** accurate, but it does not mention that a viewing can now stop part-way (`SHORT_MIDWAY`, N1).
- **:330:** overstated (C2).
- **:356, "A give-away that never arrives":** should also cover one that arrives after the settle's close (C1).

### Did the fixes cause or worsen any money loss or privacy regression?

**Money: yes, three cases.**

- **C1 (the R5 fix):** a tab closed in the seconds after a video ends now loses the change of the channel being closed, where before it was recoverable at the cost of a link. This is a privacy-for-money trade, and it follows my own suggestion.
- **C3 (the R10 fix):** a key server's full channels are no longer covered by the watchtower for most of their life. Also my suggestion.
- **C4 (the R1 fix):** an honest prepaying viewer can be charged for one refused key.

C2 was not caused by the fixes: R2 stays open against a dishonest key server.

**Privacy: no regression found.** N2 moves an existing leak rather than adding one.

**Liveness: worse in places,** namely C5, N1 and N3.

---

## Fixes, round 2 (team-lead, after the fix check)

| # | Fix |
|---|---|
| C1 | `app.ts` settles once every key of the video is bought, a buffer's length before the end (`settleOnce`). The give-away stays on pagehide until that settle is done. **What remains is a trade:** a tab closed while a close is under way loses that channel's change; keeping it would mean taking it back later, which links. The test is marked todo, CHANNELS.md describes the case, and the channel-mode label says it. |
| C2 | `ChannelPayerOptions.minLifetime` (default 900 s): an offer of channels shorter than that, and shorter than asked for, is refused, and the viewing pays per key. The linkability model's payers set it to 1 s for its 4 s refund case. |
| C3 | A full channel goes to the watchtower at half its life, whenever it filled. The tower learns "full by then", not the pace. CHANNELS.md states the trade: a key server that dies between a channel filling and its half-life, and stays down past expiry, loses that channel. |
| C4 | During a close, the receiver serves what the close already pays for. `closeAt` holds the balance the close executes at, and an item paid from credit within it still goes out. |
| C5 | Close-before-open no longer collects channels the receiver closed (`openOnly`). The R6 collection holds the key for 1 s at most (`COLLECT_WAIT_MS`) and finishes in the background. A tab closed in that time leaves that channel's change for "Close all". |
| N4 | A zero-output close reply is accepted without the NUT-07 check when the viewer used the channel to its capacity, since nothing of the viewer's is left in it. |

**Tests changed to fit R6 (in round 1):**

- `channel.test.ts`, "carries on through a new channel …": it asserted the in-between state (`closed-remote` listed). It now asserts what the purchase moved: about 7 keys' worth more than a channel's opening, meaning the old change came back.
- `channel-guard.test.ts`, "closeAbove caps …": the settle closes 1 channel, or 2 if the collection took longer than 1 s. Afterwards nothing is left.

Both failed in the full run of f60c831 only on the in-between state, which R6 removes on purpose.

**N1, N2, N3, N5, N6, N7, N8 are not fixed.** N1 is now stated in CHANNELS.md (a viewing can stop part-way when money was spent elsewhere). N3 and N6 are liveness only. N5 (no purchase after a replay of a finished video) stays as it is.

---

## Round 2 check (d165983)

I checked the diff `134d60d..d165983` on my branch, with integrate merged in. The tree is d165983's, plus this section and its test. One new test is in `test/review-channels-fixes2.test.ts`:

```
node --import tsx --test test/review-channels-fixes2.test.ts
```

It fails 3/3 on d165983. I also ran it on a2c1de0, in a detached worktree in the scratchpad, now removed, and it passes there.

On d165983 the earlier tests stand as follows:

- `test/review-channels.test.ts` passes 13/13.
- `test/review-channels-fixes.test.ts` passes 4 and has 1 todo (C1).

### Round 2 fixes

- **C2:** the 900 s floor holds against a key server that offers short lifetimes and refuses closes: the viewing pays per key.
  - One residue remains. With such a key server offering exactly 900 s, a channel is usable for 13 minutes. A viewer who pauses longer than that mid-channel has it closed before the next one opens. The key server refuses that close, so a closed tab gives away two channels.
  - That takes a dishonest key server and a pause of over 13 minutes. CHANNELS.md:330's "neither … multiplies it" is otherwise true.
- **C3:** correct.
  - A full channel reaches the tower at its half-life, judged in the receiver's time.
  - A channel that fills after its half-life goes to the tower at the next round. Such a channel had already been idle, and handed over, during the viewer's pause, so nothing new is shown.
- **C4:** correct. `closeAt` is set synchronously in `doClose`, before `closing` is, and is cleared with it. Within a close, only items paid from credit up to `closeAt` go out, so the R1 attack stays closed:
  - With a cooperative `final`, `closeAt` is the `final`, so nothing past it goes out.
  - Without one, `closeAt` is the signed balance, and the close executes at exactly that balance.
- **N4:** correct. With `used >= capacity` nothing of the viewer's is left in the channel. A lying reply then costs nothing, apart from a payment whose answer was lost (RS4), which is at most one key.
- **C5:** this fix moves the wait rather than removing it (D1 below).
- **C1:** this is the trade the owner is deciding (see below).

### D1. The next key waits on the old channel's change (Liveness)

**What happens.** R6's collection still goes on the payer's serial queue: `this.serial(() => this.settleNow(..., { collect }))`. The race added for C5 only stops the purchase that found the channel closed from waiting longer than 1 s. The collection keeps the queue busy after that, so the next purchase waits behind it. That includes the next key on the new channel, which needs a signature and no mint call, and every seeder segment, since the app uses one payer for both.

With a slow mint the next key waits for the rest of the sweep. With a mint that does not answer, it waits until cashu-ts's request timeout, up to 5 minutes (AUDIT line 776). That stops playback, although an open channel needs no mint.

Before R6 (a2c1de0), keys kept flowing on the new channel, and the old change waited for the settle.

**Test.** `D1` slows swaps of locked proofs by 8 s; funding swaps are not slowed. The key server closes the viewing's channel.

- Key 2 takes 1.3 s, held for 1 s as intended.
- Key 3 is bought 1 s later on the open channel and takes 6.2 s.
- It fails 3/3 on d165983 and passes on a2c1de0.

**Fix.** Collect outside the serial queue:

- Take the queue only for the record's bookkeeping, not for the close request and the sweep, which touch only that channel and the wallet's own locks.
- Or give the collection a per-channel lock.

Either way the next purchase never waits on the mint.

### C1, the trade

I agree that the loss that remains is the owner's call, and `settleOnce` makes it rare for most videos.

On short videos, the last key is bought within the first buffer (8 s), so the settle runs in the first seconds, when bounces are common. A bounce during that settle loses the change. That is still no worse for the viewer than before: a bounce mid-video already gave the change away. A bounce after the settle now gets the change back, which is better than before.

Two points for the owner:

- **With "Check later" on, C1 loses nothing.** `fire()` keeps the record, and the check later finds the viewer's outputs of the close at `used` and brings them back. Only the default loses.
- **A server-side improvement, with no link.** Suppose a give-away (`final` = capacity, signed by the same payer) arrives while that payer's own close is still in its pre-check. The receiver could then execute at the give-away's balance rather than the one fixed before the check. In that part of the window, the change would go to the creator, as the label says a closed tab does, rather than to nobody. After the swap, nothing can be done.

The label's "(as the last key of a video is bought)" is a little narrow. The same happens when the viewer leaves a video in the app, or when it ends without every key bought; in those cases the settle starts then.

### The changed tests

- **`channel-guard.test.ts`:** fair. Both orders are accepted, and the end state is checked (nothing left).
- **`channel.test.ts`:** fair in intent, and better than the in-between state it replaces, since it checks money. But it now asserts that the collection finished within the 1 s the purchase waits for it. That is true against a local mint, but it would flake against a slow one (or under load, on the msat mint the loop also runs).
  - Assert the money after the settle instead: what came back from both channels, whichever path collected it.
  - Or wait for the wallet's balance to rise, with a timeout.
- **`linkability-model.ts`** (`minLifetime: 1`): fair. It measures links, not the floor.

### Notes

- **CHANNELS.md:219 is stale.** It still says the old change is collected "before that purchase returns". It is now collected within a second, or in the background, and left for "Close all" if the tab closes first.
- **`settleOnce` moves N5 a buffer earlier.** Once every key is bought, the viewing has ended for the payer. A manual quality change (`hls.currentLevel` flushes the buffer) or a seek back within the last ~8 s needs segments at a level not yet fetched. With the free mirrors busy, those cannot be bought from paid seeders. This is liveness only, and rare.

### Did round 2 cause or worsen any money loss or privacy regression?

No. I found no new money loss and no new privacy link.

- C1's remaining loss is the stated trade, now rarer, and it is nil with "Check later" on.
- C2's residue needs a dishonest key server and a pause of over 13 minutes.

One liveness regression remains: D1. It dates from R6's collection (round 1), and C5 moved it from the purchase that found the channel closed to the purchases after it.

---

## At the merge (team-lead, after the round 2 check)

The round 2 check found no money loss or privacy regression caused by round 2. Integrate is merged into main on that basis, after the browser smokes.

**Left open:**

- **D1 (speed):** the R6 collection runs on the payer's one queue, so the next keys wait behind it on a slow mint. The test is marked todo. The fix holds the queue only for record updates, not for network calls; it touches what the audit rounds found races in, so it is its own round.
- **C1 (the owner's call):** a tab closed while a close is under way loses that channel's change. The reviewer suggests the key server execute a give-away that arrives during the viewer's own close pre-check instead of that close, so the creator gets the change rather than nobody. Built on 2026-12-24, at the owner's decision (see C1's entry). After the close's swap is sent, the loss stays.
- **C2's remaining gap:** a key server offering exactly 900 s that also refuses closes. A viewer who pauses for more than 13 minutes mid-channel then gives away two channels at a closed tab.
- **N5, one buffer earlier:** settling at the last key means a seek or quality change in the last ~8 s cannot buy from paid seeders while free mirrors are busy.

**Changed at the merge:**

- `channel.test.ts` checks the money after the settle, as the reviewer suggested, so it does not depend on the 1 s cap.
- The channel-mode label covers leaving a video and its end, not only its last key.
- CHANNELS.md:219 describes the collection as it is now.
