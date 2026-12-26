# Paid backups: a fresh investigation (2026-12-25)

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


What does a creator get for paying storage hosts? Which attacks work? What do
others do about them? How should storage that has to last be priced, and what
is worth building? This is a first-principles look at Phases 9 and 11
([BACKUPS.md](BACKUPS.md), [MARKET.md](MARKET.md), GAPS D10 to D13) at commit
31176c8. Nothing in the app was changed for it.

> **Since then (2026-12-25)** the attacks below were fixed, apart from the two
> named here. Each is now a test that passes only while the attack fails:
> `test/backup-attacks.test.ts`, `test/unique-pieces.test.ts`,
> `test/endowment-attacks.test.ts`. **Still open:** floods of checks, which cost a host more than the
> asker; and one operator behind many host keys, who
> must now store every piece but can still delete them all. How it works today is
> in [BACKUPS.md](BACKUPS.md). The rest of this page describes the code before the
> fixes, and its line numbers and commands are of that time.

Numbers and findings are marked:
- **M**: measured here, or shown by a test in this branch;
- **C**: calculated, simulated or estimated from the numbers beside it;
- **S**: from the source linked.

What has no mark is read from the code, or is argument. Dollars are at $49,347
a bitcoin (CoinGecko, 25 December 2026).

## In short

1. **Thirteen attacks were run on the unchanged code, and all thirteen worked**
   (M): nine on backups, three on endowments, and a flood of checks. Six
   "hosts" kept 14 KB between them of the 1.8 MB they were paid for, read the
   rest from the public mirror when asked, and passed every check.
2. **A creator can lose a backup with no attacker at all.** One check, or one
   payment, that does not get through can be enough: in the test, all six
   honest hosts then deleted their pieces (M).
3. **The published odds do not describe the code.** "6 pieces, any 4" is given
   as 1 loss in 400 years. With the agent's own rule for silent hosts it is
   1.3% a year, and with one operator behind all six keys 46% (C).
4. **Most of the money goes to fees.** Six hosts at 1 sat a week cost 1,564 sat
   a year, not the documented 374, and the hosts get a fifth of it. Paid every
   four weeks in proofs locked to each host, they cost 156 sat. (M, scaled up
   from 8 and 4 payments to each host.)
5. **Storage can be proven; independence cannot.** Encrypt each piece once more
   under a key of its own, and the same cheats fail their first check, unpaid
   (M, a prototype). Somebody who really stores all six still passes, and can
   still lose all six in one day.
6. **What to build, in order:** repair the agent; keep the creator's own copy;
   unique pieces with a private record; pay ahead and rarely; spread pieces by
   evidence, with more redundancy. Endowments need their auditors repaired
   before anyone relies on them, and a limit of about a year.
7. **What never to promise:** that hosts are independent, that a host will
   give a piece back, or a backup "for good".

## 1. What a creator gets today

For each period paid, the creator learns one thing. Whoever answers for each of
n keys could produce 16 random 4 KiB chunks of its piece at that moment. That
does not show that the piece is on that host's disk, that the disks are
different ones, or that the piece can be had back.

### The odds, one assumption at a time

BACKUPS.md puts "6 pieces, any 4" at 1 loss in 400 years. That figure needs all
of these to hold:

| Assumption | In the code | What it does to the odds |
|---|---|---|
| A vanished host is noticed at the next check | Only after two unanswered checks, a whole period apart (`src/tube/backup.ts:349`). BACKUPS.md says so in step 4, but its table, `src/lib/backup-math.ts:29-36` and `scripts/backup-sim.ts:81` assume one | 1 in 400 becomes 1.3% (C) |
| The agent gets through at every check | A check or a payment that fails is tried again a whole period later (`backup.ts:343`). Hosts delete two periods after the last payment (`storage.ts:366`), so it is a race of a few seconds | After one miss, 6 of 6 honest hosts had deleted their piece (M, with hosts clearing up every second; at their default of 5 s it happened in 2 runs of 3). By the timers, the backup loses that race 64 to 84% of the time, so if 1 weekly check in 100 is missed, about a third of backups are lost in a year (C) |
| Hosts fail independently | The agent compares host keys, nothing else | 46% a year if one operator has all six and fails as often as any host (C) |
| 5% of hosts vanish a month | An input. No source is given | Unknown for a market like this. Filecoin's providers fell from about 4,100 to 1,900 in 27 months ([S](https://binance.com/square/post/21838165682402), a press summary of Messari), 2.8% a month net (C). Storj's paper works its example at 10% ([S](https://static.storj.io/storjv3.pdf), 3.4) |
| There is always a spare host to repair to | As documented | Without one, the video is lost (BACKUPS.md's own live run) |
| Hosts store what they are paid for | Not shown by a check | Section 2 |
| A host that passes checks gives the piece back | A check and a download are different requests, and only the check matters for pay | Section 2 |

How soon a silent host is replaced decides the rest. With independent hosts, 5%
vanishing a month, and a day for a repair (C: 10 million simulated years a
cell, checked against an exact calculation; `scripts/backup-loss.ts`):

| Lost in a year | 3 copies | 6, any 4 | 10, any 6 |
|---|---|---|---|
| BACKUPS.md | 1 in 7,700 | 1 in 400 | 1 in 176,000 |
| The agent as written | 1 in 1,500 | 1.3% | 1 in 9,200 |
| Looking every day, silent hosts lost after three days | 1 in 9,400 | 1 in 480 | about 1 in 400,000 |

The more pieces, the further off the documented figure: 65 times for 16 pieces,
any 10. The comment in `backup-math.ts` says the model "matches a Monte Carlo of
the backup agent". That simulation makes the same assumption as the model, so
they agree with each other and not with the agent.

### What it costs

The documented example (375 MB, 11 sat per GB-month, 6 pieces, any 4, checked
weekly) comes to 1 sat a host a week, the least a host can be paid.

| Six hosts for a year | Creator pays | |
|---|---|---|
| BACKUPS.md | 374 sat | of which 50 per host for "checks, channel fees, minimum" |
| As it works today | 1,564 sat ($0.77) | M, scaled up from 8 weeks. Channels to hosts live a day at most (`seeder.ts:207`), so each payment opens its own: 5 sat leave the creator, 1 reaches the host |
| Today, on a msat mint | 76 sat ($0.04) | C: each piece at its list price, 240 msat a week, and fees of 2% (M, at 160 msat) |
| Weekly, as proofs locked to each host | 626 sat ($0.31) | M, likewise. Parts the project already has: NUT-11 locks to a host's key, blinded (NUT-28) so that the mint does not see which host. Hosts check them offline (`src/lib/locked.ts`) and claim many at once |
| Every 28 days, the same way | 156 sat ($0.08) | M, likewise. One sat is then about the list price |
| The same 375 MB at Backblaze B2 | 63 sat ($0.03) | C, from [S](https://www.backblaze.com/cloud-storage/pricing): $6.95 per TB-month |

The locked proofs are made in a swap for each host. One swap for all six is
cheaper (365 and 91 sat, M), but a proof lets its holder and the mint, together,
find the swap that made it. Hosts that work with the mint would learn that they
share a customer.

At today's fees the calculator's advice changes too: 3 copies cost about 780 sat
and 10 pieces 2,600, not 299 and 583 (C).

## 2. The attacks

Each was run against the project's own agent, hosts, auditors and test-mint
payments, unchanged (M: `test/backup-attacks.test.ts`,
`test/endowment-attacks.test.ts`, `scripts/backup-checks.ts`).

| Attack | What it earns | What the creator loses |
|---|---|---|
| **One operator, six keys.** Listing a price of 0 takes every piece and still earns the 1-sat minimum | Six hosts' pay | All "independent" pieces at once |
| **The same, keeping 4 pieces.** Any 4 make the other 2 when asked | A third of the disk as well | The same |
| **"3 full copies", keeping one** | Two thirds of the disk. Pieces 0 and 1 are the same bytes with the same hash | The same |
| **Store nothing, read the public mirror.** Pieces 0 to k−1 are slices of the public files | Full pay for 0.8% of the storage and 127 KiB of traffic a check | Everything on the day the mirror goes, which is the day the backup is for |
| **Store nothing, ask the other hosts.** Checks are open and free to anyone | Full pay for 0.8% of the storage | The redundancy: one honest failure, and the video is gone |
| **Quote low, charge high.** The agent records the price in the upload's answer, not the signed quote (`backup.ts:323`; MARKET.md says it never has to trust one) | 8 sat a second on a quote of 1 sat an hour: 28,800 times | 40 sat in 5 s; in the end, the wallet |
| **Never finish an answer.** There is no time limit, and `check()` waits for every host | Nothing. A vandal, or a rival | The backup: nobody is checked or paid, and all honest hosts delete |
| **Ransom.** Pass checks, refuse downloads | Full pay, and the ransom | The backup, if n − k + 1 hosts do it. The checks themselves hand out enough to rebuild it, until those hosts notice |
| **Lose one 4 KiB chunk** on three hosts, keep the hashes | Nothing | The restore: `restore()` throws whole pieces away. 99.3% of checks pass, and chunk by chunk nothing was lost |
| **Upload junk.** Two periods are free | A rival's price goes from 10 to 29.6 | Paying creators are told "storage full" |
| **Ask for checks.** 20 free requests of 14 bytes about a 94 MB piece | Nothing | A usable host: busy for 26 to 31 s, others waiting up to 11 s |
| **Endowment: one dishonest auditor and a 3-second restart** | All 24 future periods of an honest host's pay. The honest auditor looks twice, a second apart, then signs for every period | The honest host |
| **Endowment: a planted record.** Auditors keep the first record they are sent, signed by nobody. (SECURITY_REVIEW.md 2.8 left this untested) | A host with nothing passes three honest auditors and claims 3 of 3 periods. Or an honest host's 6 of 6 go to the cheat | The money, or an honest host |

An honest host with a bad sector is caught at its next check, whichever chunks
are asked for (M), because it rebuilds the whole hash tree each time. That is a
useful accident. If hosts come to store the tree, to survive the flood of
checks, they must reread their pieces regularly instead. (Since 2026-12-26
they do both.)

**What a hidden operator earns** (C). At 1 sat a week, six keys bring in 26 sat
a month per video ($0.013), one key 4. Keeping 4 pieces instead of 6 saves
$0.0004 of disk a month for a 100 MB video. So the prize today is the extra
placements. At prices near cost it turns round. A host with no disk has no
costs, can always be the cheapest, and the agent picks the cheapest first. A
market where storing nothing passes will fill with hosts that store nothing.

**The reasons were checked twice.** Each test ends with what a creator would
expect, and when that fails it also checks the cause named. A sketch of the
fixes (`test/lib/backup-fixes-sketch.patch`, 82 lines, not applied and not
reviewed) then turns nine of the fourteen failing tests green, with the existing
backup, endowment and market tests still passing (M). Four more are the cheats
with too little storage, who fail against unique pieces (section 3). Junk
uploads need payment at upload (step 4 of section 5).

## 3. What can honestly be achieved

### What nobody can give

- **Proof that two hosts are two people.** "Without a logically centralized
  authority, Sybil attacks are always possible except under extreme and
  unrealistic assumptions" ([S](https://www.microsoft.com/en-us/research/publication/the-sybil-attack/),
  Douceur 2002). No project below has found a way round it.
- **Pieces that anyone can rebuild and no host can fake.** If the public can
  make a piece from public data, so can the host, when asked. The only way out
  is to make that slow and to time it, as Filecoin does.
- **Tomorrow.** A check shows what was held when it was asked for.
- **A host that must hand data back.** It can always refuse.

What can be given: proof that n separate pieces' worth of bytes was stored by
somebody at each check; a market in which cheating costs as much as honesty;
and a creator who survives even if every host was one person.

### What others do, and how it has gone (S)

| | Against copies that are not there | Against one operator with many faces | How it has gone |
|---|---|---|---|
| **Filecoin** | Each copy is [slowly sealed and proven unique](https://docs.filecoin.io/basics/the-blockchain/proofs); stakes are slashed. Sealing wants [32 cores, 512 GiB of memory and a GPU](https://docs.filecoin.io/storage-providers/infrastructure/reference-architectures) | Not by its proofs, which address "[data integrity but not risks of centralization](https://filecoin.io/blog/filecoins-growth-trajectory-the-role-of-fil-and-compliance)". A separate programme, Fil+, pushes clients to use several providers | 1.2% of test downloads worked in April 2024, 12.8% in September ([Spark](https://space-meridian.github.io/docs/Space%20Meridian%20HQ/11dcb769012e43298262c73facac0052/Super%20Sites/Public/Station%20Blog/Posts/Spark%20sees%2010x%20improvement%20in%20Filecoin%20retrievabil%20113cdd5cccdb80b7a541e05a78131587.html)). In May 2025 it added [plain possession proofs, without sealing](https://www.filecoin.io/blog/introducing-proof-of-data-possession-pdp-verifiable-hot-storage-on-filecoin), for data people read |
| **Storj** | The company's servers audit nodes, and [hold back](https://github.com/storj/storj/blob/main/satellite/compensation/config.go) 75%, then 50%, then 25% of pay in the first nine months | [One node per /24 of addresses](https://github.com/storj/storj/blob/main/satellite/overlay/config.go) | [About 18,000 nodes](https://tma.ifip.org/2025/wp-content/uploads/sites/14/2025/06/tma2025_paper16.pdf). Its forum [discusses](https://forum.storj.io/t/nodes-uses-vpn-to-bypass-24-rule/20170) nodes that pass as several on rented addresses. One poster: "For about $5/month I could add another 5". [Sold in October 2025](https://blocksandfiles.com/2025/10/23/web-3-storage-supplier-storj-sold-to-inveniam/) |
| **Sia** | [Each piece encrypted differently after coding](https://github.com/SiaFoundation/renterd/blob/master/object/slab.go); any 10 of 30; hosts' [collateral is burned](https://docs.sia.tech/hosting/about-hosting-on-sia) if they fail | [One host per subnet](https://github.com/SiaFoundation/renterd/blob/master/autopilot/contractor/hostset.go) | [530 active hosts, 3.3 of 8.2 PB used](https://api.siascan.com/metrics/host) |
| **Arweave** | [Each miner's copy is packed under its own address](https://2-6-spec.ar.io/), so that packing on demand costs more than storing | Nothing shows who is behind an address | Pay once: [$2.26 for 100 MiB today](https://arweave.net/price/104857600) (C). It rests on the price of its own coin |

The research says the same:
- **Is the file still there?** Solved. Random samples do it: 460 blocks catch
  the loss of 1% of a file 99 times in 100
  ([Ateniese et al. 2007](https://people.eecs.berkeley.edu/~dawnsong/papers/p598-ateniese);
  [Juels and Kaliski 2007](https://www.arijuels.com/wp-content/uploads/2013/09/JK07.pdf)).
  Ours takes 16, which catches 15% of such losses per check (C).
- **Are there several copies?** Solved if the owner makes the copies different
  (MR-PDP, Curtmola et al. 2008, [doi](https://doi.org/10.1109/ICDCS.2008.68)).
  Making the provider do it needs slow encodings, a cheat who only wants to
  save money ([Mirror 2016](https://www.usenix.org/system/files/conference/usenixsecurity16/sec16_paper_armknecht.pdf)),
  or proofs experts have since disputed (see Sources).
- **Are they in different places?** Only with trusted landmarks and an operator
  who is thrifty, not hostile
  ([Benson et al. 2011](https://cseweb.ucsd.edu/~kbenson/papers/verifiable_storage.pdf)).

### The options

| Option | Stops | Does not stop | Cost | Work | Privacy | Standard parts |
|---|---|---|---|---|---|---|
| **Unique pieces**: encrypt each again under its own key | Sharing a copy; living off the mirror or other hosts | One operator that really stores all of them | 0.12 s for 94 MB (M). Strangers need piece keys to restore | Small | Better: the bytes no longer tell a host which video it holds | HKDF, AES-256-CTR; Sia does it |
| **Creator's own copy** | Losing everything with the hosts | The creator's own disaster | A disk they have | Small | None at home. A cloud account names them: opt-in | Any |
| **More pieces, fewer needed** | An operator with a modest share of the market | One with a big share | 2.5× storage for 10, any 4 | None | None | Built |
| **Spread by network address** | Lazy operators | Anyone who pays about $1 a month for each extra address (S, Storj's forum) | None | Small | Hosts' addresses only | Public routing tables, kept locally |
| **Hosts that say who runs them** | Overlap that is admitted | Lies | None | Small | The host's choice | Signed Nostr notes |
| **Held-back pay, bonds** | Hit and run | Many keys. A bond also needs a judge | Hosts' capital | Medium | None | NUT-11 locks |
| **Shared records of hosts** (built) | Clumsy hosts | A patient cheat, or a new key | None | Built | Shows which hosts a creator uses: must be opt-in | Nostr |
| **Sealing, as in Filecoin** | What unique pieces stop, and strangers can still restore | One operator that stores all | Hosts need special machines | Very large | None | None at this size |
| **Timing answers** | Nothing here | An honest host took 1.9 s to answer for 94 MB, a cheat fetching from 40 ms away 0.05 s (M) | – | – | – | – |
| **Proof of location** | Little | Two operators in one building, or one in two | Trusted landmarks | Large | None | None |
| **Creators store for each other** ([Samsara 2003](https://www.cs.rochester.edu/meetings/sosp2003/papers/p135-cox.pdf)) | The need for money | Many keys | An always-on machine | Large | Links creators: opt-in | None |
| **An ordinary cloud, or Arweave** | All of the above | A company that closes the account, a coin that fails | 3 cents a year for 375 MB; $2.26 once for 100 MB | Small | An account or a coin purchase names the creator: opt-in | Mature |

**Unique pieces were prototyped** (`test/lib/unique-pieces.ts`, about 100
lines, outside the app). The unchanged agent then checks and pays for them. The
same cheats that passed everything now fail their first check, unpaid: the
operator with four of six pieces fails the two it lacks, "three copies" are
three different files, and hosts living off the mirror or off other hosts fail
(M). One of the tests shows the limit: an operator that really stores all six
is paid for six, and loses them together.

**What they give up is smaller than it looks.** Today anyone can rebuild the
video's ciphertext from the creator's public record. With unique pieces they
also need k piece keys. But nobody can watch that ciphertext without the
video's own keys, which come from the creator or their release agents
([KEY_RELEASE.md](KEY_RELEASE.md)). The same agents can hold the piece keys. If
those leak, things are as they are today, not worse.

**What would still tie a creator's pieces together,** for hosts that compare
notes:
- **Their size.** Pad pieces to a few sizes.
- **The agent's address,** which every host sees (SECURITY_REVIEW.md 2.7). Hosts
  already run an Oblivious HTTP gateway for viewers, and the agent as it is can
  upload, check and pay through a relay, with no host reached directly (M,
  `test/backup-by-relay.test.ts`). Only pieces over 1 MiB fail: they would have
  to go up in parts. The relay then sees the address and the hosts, but not what
  is asked.
- **The payments,** unless each host is paid from a swap of its own (section 1).

### How much redundancy a hidden operator calls for

The chance that an operator gets enough pieces of a video to lose it alone, if
pieces are placed at random (C):

| Its share of the market | 3 copies | 6, any 4 | 10, any 6 | 10, any 4 |
|---|---|---|---|---|
| Storage | 3× | 1.5× | 1.67× | 2.5× |
| 10% | 1 in 1,000 | 1.6% | 1 in 610 | 1 in 110,000 |
| 20% | 1 in 120 | 9.9% | 3.3% | 1 in 1,200 |
| 30% | 2.7% | 26% | 15% | 1.1% |
| 50% | 13% | 66% | 62% | 17% |

"6 pieces, any 4", the default, is the weakest of these. Placement is not random
either: the cheapest host wins, so a cheat's share of a video can be all of it.

A copy of the creator's own does more than any layout. If one operator has every
piece and fails in 5% of months, the video is lost in 46% of years. With an own
copy on a disk that fails in 5% of years, it is lost in 1 year in 620 (C).

## 4. Money

### Three things that do not fit

- **Units are coarse.** At Backblaze's price a 25 MB piece is worth 0.35 sat a
  month. The least a host can be paid is 1 sat a week, twelve times that (C).
- **Fees are per swap.** NUT-02 rounds the fee for each swap up to a whole unit
  ([S](https://github.com/cashubtc/nuts/blob/main/02.md)). A channel costs its
  swaps whatever it carries. Channels suit many small payments to one party. A
  backup makes one payment per host per period.
- **Years are long.** Hosts pay for disks and power in ordinary money, the pay
  is in sats, and locked ecash earns nothing.

### Who carries which risk

| Paid with | Bitcoin falls | Disks get dearer | The mint fails | Smallest step |
|---|---|---|---|---|
| Sats or msat, quoted afresh each term | Creator, from the next term | Creator, from the next term | One term's pay | $0.0005, or a thousandth of that |
| Sats locked for years | Host. When it gives up, the creator | The same | All of it | $0.0005 |
| Dollar ecash (`usd`) | The mint, or whoever keeps its dollars | Creator; the host if locked | All of it | 1 cent |

**Dollar ecash moves the exchange risk; it does not remove it.** The holder now
trusts the mint to have kept dollars. In Nutshell 0.22.1 the only real backend
for `usd` is an account at Strike (its source; the other is a test wallet), so
that is two companies to trust. NUT-01 sets `usd` amounts in cents
([S](https://github.com/cashubtc/nuts/blob/main/01.md)), and one cent is about
five years of a 25 MB piece (C). The endowment code runs unchanged on a `usd`
keyset, but the least it can lock for six hosts and three auditors, monthly for
a year, is $2.94, against $0.15 in sats (M, `scripts/backup-units.ts`). Ecash
also hides its holder only among users of the same keyset, and a new unit starts
with a small crowd.

**Fixed sats are a bet on bitcoin.** If endowments had been locked every month
since 2014 to cover a cost fixed in dollars (C, `scripts/backup-money.ts`,
prices from [blockchain.com](https://api.blockchain.info/charts/market-price)):

| Term | Fell short at some point | To less than half | Needed to cover 9 starts in 10 |
|---|---|---|---|
| 1 year | 69% | 19% | 2.5 times the cost |
| 3 years | 71% | 28% | 2.9 times |
| 5 years | 71% | 30% | 2.9 times |

Bitcoin rose 158-fold from January 2014 to August 2025, so this flatters the
long terms. Sats locked in August 2025 buy 43% of the same dollars now. A new
12 TB drive has gone up 2.1 times since July 2025
([S](https://pcserverandparts.com/news/hard-drive-prices/)), so in disks they
buy 20% (C).

**"Once, for good" is not a price anyone can quote.** The calculator's figure is
7 years of today's cost, if storage gets 10% cheaper a year and the money earns
5%. Ecash earns nothing, which makes it 10. At Arweave's assumption of 0.5% a
year it is 200. If disks stop getting cheaper, no sum is enough (C).

**A longer lock is also a longer bet on the mint.** NUT-02 lets a keyset expire,
after which the mint "is no longer obliged to fulfill promises"; funding already
refuses one that expires too soon. On 5 December 2026 the specification moved to
a new kind of keyset, and the locks our endowments use are now in its
[legacy folder](https://github.com/cashubtc/nuts/blob/main/legacy/11.md) (S).
NUT-02 has mints go on accepting old keysets, but an endowment must live through
such changes with nobody at home to react.

### What to do

- **Pay for longer terms**, long enough that a whole sat is a fair price (28
  days to 13 weeks for most videos), or in msat where the mint has it.
- **Let hosts follow the dollar themselves** and quote in sats for each new
  term. Sia's host software does
  ([S](https://github.com/SiaFoundation/hostd/blob/master/host/settings/pin/pin.go)).
  The protocol needs no price feed.
- **Give the agent a ceiling.** Above it, the piece moves elsewhere while the
  old host is still paid up.
- **Endowments of a year at most**, topped up, with about 2.5 times today's cost
  locked. Remove "once, for good" from the calculator.
- **Dollar ecash only for sums that pool many videos.** Pooling links them, so
  it is opt-in and labelled, and the page names who holds the dollars.

## 5. Recommendation

| Step | What | How it is tested |
|---|---|---|
| **1. Repair the agent** | Look at every host daily; after a miss, again within the hour; count it lost after three days of silence. Hosts keep a piece for 30 days after its paid term. Time and size limits, and each host on its own schedule. Hold hosts to their quote, and cap what a backup may spend. Restore chunk by chunk, with the same request as the checks. Correct the model, the calculator, BACKUPS.md and MARKET.md. Make published host records opt-in: today every run publishes which hosts the creator uses, under their own key (`src/cli/tube-backup.ts:116-118`) | Six `todo` tests turn green: missed check, vanished host, slow host, quote, ransom, lost chunk. The loss script agrees with the calculator |
| **2. The creator's own copy** | `tube:backup` keeps the encrypted files by default, and says why. Once a year it restores from the hosts for real. A cloud copy is offered as opt-in, with the label that the account names the creator | New test: every host vanishes at once, and the agent puts all the pieces back from the local copy. A drill finds a host that refuses downloads |
| **3. Unique pieces, private record** | The prototype, moved into the agent, with pieces padded to a few sizes. The record of hosts and piece keys is encrypted for the creator; release agents hold only shares of its key. Whoever only checks needs just hashes. Repairs make new bytes. Hosts are reached through a relay, uploads in parts | `test/unique-pieces.test.ts` against the app's own code, and four `todo` tests: six keys, three copies, mirror, other hosts. `backup-by-relay.test.ts` with pieces of 25 MB |
| **4. Pay ahead, and rarely** | One term's pay with the upload, as proofs locked to the host's blinded key; then one payment a term, from a swap for each host. Checks stay frequent. Hosts store the hash tree, reread their pieces monthly, and take checks only from whoever holds the piece's token | The junk `todo` test. `backup-costs.ts`: 2 sat leave the creator for each sat agreed, not 5. A flood of checks costs the host under 10 ms each |
| **5. Spread by evidence** | Default to 10 pieces, any 4. One piece per /24 and per network operator (AS). An operator that says which hosts are its own may hold two, so honesty costs nothing. Show "hosts we cannot tell apart", never "independent hosts" | Unit tests of the choice of hosts. `backup-loss.ts`, part 4, for the odds |
| **6. Endowments, if kept** | Records signed by a key the endowment's id commits to. Auditors move pay only after a day of silence by their own checks, and only for the next few periods. A year at most | The three `todo` tests in `endowment-attacks.test.ts`, green with the sketch. New: a move is good for a few periods only |

Steps 1 and 2 matter most: step 2 and most of step 1 would be needed if every
host were honest. Step 5 is affordable because of step 4. Ten hosts, any 4, paid
every 28 days, come to about 260 sat ($0.13) a year for the 375 MB example (C),
against 1,564 for six hosts today.

**Leave alone:** sealing and its proofs, timing and location, bonds, a global
reputation, permanent storage, a coin or stablecoin of our own. Creators storing
for each other is worth another look later, as an opt-in.

**In terms of the gaps list:**

| Gap | What this found |
|---|---|
| D10, a payer must be online | "Mostly fixed by endowments" is too kind. One dishonest auditor, or a planted record, takes the money (M). Step 6 |
| D11, one operator behind many hosts | It cannot be fixed. It can be made to store what it is paid for (step 3), and survived (steps 2 and 5) |
| D12, money too coarse | Worse than written: at 1 sat a week, fees take four fifths (M). Step 4, or a msat mint |
| D13, whose word to trust about hosts | A patient cheat earns a perfect record, and shared records show who uses which host. Good against clumsy hosts only, and opt-in |

**Say plainly, where creators choose a backup:**

> - Keep your own copy. Then nothing below can cost you the video.
> - We cannot tell whether two hosts are the same person. If they are, your
>   backup can go in one day.
> - A host can prove for years that it has your piece, and still refuse to give
>   it back.
> - Hosts delete your video 30 days after your payments stop.
> - Prices move with bitcoin and with the price of disks. Nobody can sell you
>   storage "for good".
> - An endowment is money held by one mint. If the mint closes, it is gone.
> - Somebody sees your network address: the hosts, or the relay you reach them
>   through.

### The strongest argument against this

For almost every creator, a disk at home and one ordinary cloud account beat all
of this. The cloud costs 3 cents a year for the example, is run by a company
that can be held to account, and needs no agent, no piece keys and no market.
Even with every step built, somebody can store all ten pieces honestly, pass
every check for three years and delete them on the day it suits them. No test
here can turn that green.

Unique pieces look worst in that light. They add keys that can be lost, to
remove a discount worth $0.0004 a month, and they take away what the cloud
cannot offer: a stranger rebuilding the files after the creator is gone.

The market may not come either. At Backblaze's prices, a host must hold 290 to
720 GB of paid pieces just to cover a server at $2 to $5 a month (C). Sums like
these attract a few large operators with many keys, which is the very problem.

I still recommend it, for three reasons. A cloud account has a name on it and
can be told to delete, which rules it out for the creators who most need an
anonymous network. Without unique pieces, the cheapest host is one that stores
nothing, and the agent buys from the cheapest. And strangers could not watch
what they rebuilt without keys from the same release agents. But if only two
steps are ever built, they should be 1 and 2.

## 6. What could not be determined

- **How often real hosts would vanish, or go quiet for a while.** The 5% has no
  source. In a 50-day study the median paid node of three networks could be
  reached for 40 to 48.5 days
  ([S](https://tma.ifip.org/2025/wp-content/uploads/sites/14/2025/06/tma2025_paper16.pdf)),
  which mixes the two. "Three days of silence" is a guess to tune with real data.
- **How often creators' checks would be missed**, which may outweigh all the rest.
- **How many people are behind a set of hosts.** Not knowable, by design.
- **How long Cashu mints last.** No counts found; the public auditor's data
  could not be fetched.
- **Whether hosts would take these prices and terms.** Only a market can say.
- **Timings on other machines.** Those here were taken on one busy machine, over
  the loopback, with a simulated 40 ms.
- **The full text of some papers.** Seen only as abstracts or excerpts: MR-PDP,
  Damgård et al., Garg et al., Moran and Wichs, GoAT. Filecoin's provider counts
  come from press summaries.

## 7. Decisions for the owner

1. **May strangers lose the power to restore without help?** Unique pieces need
   keys, held by the creator and the release agents. I would accept that.
2. **Is the hosts' record private by default?** Hosts could no longer tell what
   they hold, and nobody would have a list of them to lean on. A public record
   would be opt-in.
3. **What share of the market should we assume one hidden operator has?** 20%
   means 10 pieces, any 4, at 2.5× storage. Today's default assumes none.
4. **Endowments: repair, or switch off for now?** I would label them
   experimental until step 6, and take "for good" out of the calculator now.
5. **How long may a creator be away?** 30 days after the paid term is proposed.
   Hosts carry that cost, so it goes into their price.
6. **Is dollar ecash welcome at all**, given that it brings in an issuer and a
   small crowd to hide in?

## 8. Running it

Needs the test mints (`npm run mint:start`; :3338 in sat, :3340 in msat).

```bash
node --import tsx --test --test-concurrency=1 test/backup-attacks.test.ts      # 2 min; 11 todo, 1 control
node --import tsx --test --test-concurrency=1 test/endowment-attacks.test.ts   # 1 min; 3 todo
node --import tsx --test --test-concurrency=1 test/unique-pieces.test.ts       # 6 pass
node --import tsx --test --test-concurrency=1 test/backup-by-relay.test.ts     # 1 pass
npx tsx scripts/backup-loss.ts --trials 10000000    # odds (2.5 min; 1 million by default)
npx tsx scripts/backup-costs.ts                     # fees (4 min; --locked-only --periods 4 --days 28 for the last row)
npx tsx scripts/backup-checks.ts                    # time per check, and the flood (1 min)
npx tsx scripts/backup-units.ts                     # smallest endowments; --usd <url> of a mint with usd
npx tsx scripts/backup-money.ts                     # fixed sats since 2014
git apply test/lib/backup-fixes-sketch.patch        # to try the sketch; git apply -R to undo
```

A `todo` test that fails does not fail the suite. When its fix lands it passes,
and the `todo` should go.

## Sources

Besides those linked above:
- **Filecoin:** [whitepaper](https://filecoin.io/filecoin.pdf), which names the
  Sybil, outsourcing and generation attacks of section 2.
- **Sia:** [paper](https://sia.tech/sia.pdf), on hostage-taking and Sybils.
- **Arweave:** [yellow paper](https://arweave.org/yellow-paper.pdf), 3.2; the
  0.5% a year is `PRICE_DECAY_ANNUAL` in its
  [source](https://github.com/ArweaveTeam/arweave).
- **Slow encodings:** [Hourglass](https://khoury.northeastern.edu/home/alina/papers/Hourglass.pdf)
  2012; Damgård, Ganesh and Orlandi, CRYPTO 2019, whose argument Garg, Lu and
  Waters (TCC 2020, [ePrint 2020/617](https://eprint.iacr.org/2020/617)) call
  "fundamentally flawed"; Moran and Wichs, CRYPTO 2020
  ([ePrint 2020/814](https://eprint.iacr.org/2020/814)).
- **Timing and location:** [RAFT](https://khoury.northeastern.edu/home/alina/papers/RAFT.pdf)
  2011, which times the seeks of spinning disks; GoAT
  ([ePrint 2021/697](https://eprint.iacr.org/2021/697)), which needs mostly
  honest landmarks nearby.
- **Disks:** [Backblaze's drive costs](https://www.backblaze.com/blog/hard-drive-cost-per-gigabyte/),
  2009 to 2022, and [failure rates](https://www.backblaze.com/blog/backblaze-drive-stats-for-q1-2026/),
  1.2 to 1.4% a year.
