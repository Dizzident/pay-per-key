# Review of channel mode (2026-12-23)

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
- **S4** (when a viewing counts as busy): I agree that a paused video should count as busy. Note that R7 makes a viewing look busy after it ended, because its lock is taken again by a late seeder purchase. Fixing R7 matters for S4's answer to hold.
- **S5** (sending normal closes twice): I agree, and would go further. If the end-of-viewing close is sent the same way as a give-away (two keepalive copies), it also survives the tab closing, which is most of R5.
- **S6** (closeIdle and signed-ahead credit): I agree, but the proposed answer (skip channels holding unused credit) is too narrow. I would have `closeIdle` close only **full** channels. A non-full channel closed under a paused viewer strands its change (R6) and opens R1's window. The commission on it can wait for the viewer's own close, minutes later.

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
- **R9:** a wallet that can fund one channel but not the whole viewing pays per key, with more fees, so it watches less. In the test: 11 keys, not 17 or more.
- **R2:** a key server offering a lifetime under 2 minutes makes each key cost a channel's open and close.
