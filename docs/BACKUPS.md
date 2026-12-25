# Paid backups (Phase 9)

Paid seeding (SEEDING.md) keeps a video available while people watch it.
Nobody seeds a video nobody watches. A backup is the creator paying to keep it
anyway: hosts are paid to store pieces of it, checked every period, and
replaced when they fail.

> **Experimental: do not rely on this as your only copy** (reviewed
> 2026-12-25; repairs are under way).
>
> - **Keep your own copy.** For most creators a disk at home and an ordinary
>   cloud account are simpler, cheaper and safer than what follows. (A cloud
>   account names its owner.)
> - **A backup can be lost with no one cheating.** If the agent misses one
>   check or payment, honest hosts can delete their pieces before it tries
>   again.
> - **We cannot tell whether two hosts are the same person.** If they are, the
>   whole backup can go in one day.
> - **Passing checks is not a promise.** A check does not show that a piece is
>   stored separately from the others, and a host that passes can still refuse
>   to give the piece back.
> - **The odds and costs first published here were too good.** They are
>   corrected below.
> - **Nobody can sell storage "for good".** Prices move, and an endowment is
>   money held by one mint: if the mint closes, it is gone.

## How it works

1. **Pieces.** The creator's backup agent takes the video's encrypted blobs
   (the signed manifest and every segment, exactly as on the mirrors) and
   erasure-codes them into **n pieces, any k of which rebuild everything**
   (`src/lib/erasure.ts`: systematic Reed–Solomon over GF(256)). 6 pieces with
   any 4 enough stores 1.5× the video and survives any 2 hosts failing at
   once. Three full copies store 3× and survive the same.
2. **Hosts.** Anyone can sell storage. A storage host announces a
   replaceable Nostr note (kind 10066): price per GB-month, the length of a
   period, the largest piece it takes, its mint. The demo seeders sell storage
   too (`storage` option of `startSeeder`, `src/tube/storage.ts`). The agent
   gives each piece to a different host, cheapest first, never two to one
   operator key.
3. **Proof, then payment.** The agent keeps only each piece's hash, size and
   Merkle root over 4 KiB chunks. Once a period it asks every host for a few
   random chunks with their Merkle paths (`src/lib/merkle.ts`). It pays for the
   period, by channel signature as for keys and segments, only if every chunk
   verifies. A host that has thrown away a fraction f of its piece passes one
   check with probability (1 − f)^samples. With 16 samples, a host that kept
   half is caught 65,535 times in 65,536. One that kept 90% is caught 81% of
   the time per check, and within three periods 99% of the time. A host that
   is caught once is never paid again. What a check shows is that whoever
   answers for the host's key could produce those chunks at that moment; it
   does not show where they are kept, or that the host is a separate person.
4. **Repair.** A piece is lost when its host:
   - fails a check;
   - says it no longer has the piece (404);
   - or cannot be reached twice in a row.

   The agent then fetches k good pieces, rebuilds the missing one
   byte-for-byte (its hash is checked), and gives it to a host it has not used
   for this video.
5. **A public record.** After every change, the creator signs a record
   (addressable kind 30066, one per video) listing the hosts, hashes and
   roots. **Anyone** can restore the video from it, with no key and no help
   from the creator: fetch any k pieces, decode, and check every blob against
   the creator's signed hashes. The record shows only ciphertext pieces; the
   video still needs keys bought from the creator.
6. **Hosts clean up.** A piece nobody has paid for within one period plus a
   grace period is deleted.

The agent holds hashes, not data, so the creator can hand the job to someone
else. Whoever runs it can neither leak the video (it is ciphertext) nor fake
the checks (the roots are in the creator's signed record).

```bash
npm run tube:backup -- --name "Ada Lattice" --title "Conway"            # back up (6 pieces, any 4), check and pay once
npm run tube:backup -- --name "Ada Lattice" --title "Conway" --watch    # keep checking, paying and repairing
npm run tube:backup -- --name "Ada Lattice" --title "Conway" --status
npm run tube:backup -- --name "Ada Lattice" --title "Conway" --restore --out dir [--to http://mirror]
```

The demo runs 8 storage hosts (ports 7301–7308, 7 to 15 sat per GB-month) with
30-second periods, so payments show up while you watch. In practice a period
would be a day or a week.

## What a backup is worth

The publish page has a calculator (`src/lib/backup-math.ts`). It works in four
steps.

**The video's value** is what it should still earn, discounted, plus what
the creator would pay just to never lose it:

    V = Σ_t E × (1 − decay)^t / (1 + d)^(t+1)  +  extra

**The chance of losing it in a year** depends on four things:
- the layout (n, k);
- how often hosts vanish (churn per month);
- how often the agent checks;
- how long a repair takes.

The model steps from one check to the next:
- pieces lost during an interval are noticed together at its end (the agent
  as written waits for a **second** missed check when a host is silent, so its
  real odds are worse: see the table below);
- their replacements arrive `repair` days later;
- the video is lost as soon as n − k + 1 pieces are missing at once.

**The cost a year** is

    size × n/k × price per GB-month × 12  +  n × a fixed cost per host

The fixed cost covers the checks, channel fees and each host's minimum
charge per period. It is why "more, smaller pieces" does not always win.

**Paying once**, if storage keeps getting cheaper by g a year and
money is worth d a year more now than later:

    one-time = cost × (1 + d) / (d + g)

This is arithmetic, not an offer. Ecash earns nothing, and nobody can promise
that storage keeps getting cheaper: do not read it as a price for "for good".

A backup is worth buying while the expected loss it avoids, (loss without −
loss with) × V, is more than it costs. The calculator also finds the cheapest
layout that meets a target, such as "lose it at most 1 time in 1,000 a year".

Example: an hour of video (375 MB), 20,000 sat of earnings next year, halving
yearly, so V ≈ 36,000 sat; hosts at 11 sat per GB-month, 5% vanishing a month,
weekly checks, one-day repairs.

| Layout | Stored | Lost in a year: the calculator | The agent as written | Cost a year: the calculator | As it works today |
|---|---|---|---|---|---|
| 3 full copies | 3× | 1 in 7,700 | **1 in 1,500** | 299 sat | **about 780 sat** |
| 6 pieces, any 4 | 1.5× | 1 in 400 | **1 in 77 (1.3%)** | 374 sat | **1,564 sat** |
| 10 pieces, any 6 | 1.67× | 1 in 176,000 | **1 in 9,200** | 583 sat | **about 2,600 sat** |

**Use the bold columns.** The calculator on the publish page still shows the
other two until it is corrected. How the bold figures were found:
- **Odds:** simulated. The calculator assumes a vanished host is noticed at the
  next check; the agent waits for two missed checks, a week apart. Both
  assume that hosts fail independently, that no check of ours is ever missed,
  and that 5% of hosts vanish a month, a figure with **no source**.
- **With one operator behind all six hosts,** failing as often as any single
  host, the yearly loss is **46%**, the same as one copy.
- **Cost:** 1,564 sat was measured over eight weekly payments to six hosts and
  scaled up to a year; the others are calculated from it. Each payment opens a
  channel of its own, so about 5 sat leave the creator for every 1 that
  reaches a host. The calculator allowed 50 sat per host per year for this.
  At $49,347 per bitcoin (2026-12-25), 1,564 sat is about 77¢.
- **What would change it:** paying every four weeks with ecash locked to each
  host came to 156 sat a year (8¢) for the same six hosts, measured over four
  payments and scaled up. That is not built into the agent yet.

## Checking the model (`scripts/backup-sim.ts`)

### Monte Carlo

A Monte Carlo of the model's own rules, with 100,000 simulated years per row.
It shares the model's assumption that a loss is noticed at the next check, so
it confirms the arithmetic, not the odds of the agent as written (above):
- hosts vanish at random;
- a loss is noticed at the next check;
- it is replaced after the repair time.

| Churn | Layout | Check | Repair | Simulated (losses seen) | Model | First formula |
|---|---|---|---|---|---|---|
| 20%/mo | 2 copies | 7 d | 1 d | 1.55e-1 (15,455) | 1.54e-1 | 1.41e-1 |
| 20%/mo | 3 copies | 7 d | 1 d | 9.27e-3 (927) | 9.76e-3 | 8.76e-3 |
| 20%/mo | 6, any 4 | 7 d | 1 d | 1.56e-1 (15,627) | 1.57e-1 | 1.43e-1 |
| 20%/mo | 6, any 4 | 1 d | 0.5 d | 9.41e-3 (941) | 9.17e-3 | 6.46e-3 |
| 20%/mo | 10, any 6 | 7 d | 1 d | 6.59e-3 (659) | 6.38e-3 | 5.77e-3 |
| 5%/mo | 2 copies | 7 d | 1 d | 8.88e-3 (888) | 9.36e-3 | 8.39e-3 |
| 5%/mo | 6, any 4 | 7 d | 1 d | 2.76e-3 (276) | 2.50e-3 | 2.22e-3 |

The model agrees within sampling error wherever the simulation saw enough
losses to measure. The **first formula** assumed independent fixed blocks of
"check + repair" days, and it was optimistic by up to 1.5×. It missed that
losses noticed at the same check are repaired together, so their downtimes
overlap. A simple Markov model, with each piece repaired independently, was
optimistic by up to 2.3× for 10-of-6. The calculator uses the stepped model.

### Correlated failure

One operator runs 30% of all hosts and goes down as a whole in 5% of months:

| Layout | Pieces placed anywhere | At most one piece per operator |
|---|---|---|
| 3 full copies | 1.4e-2 | 2.2e-4 |
| 6 pieces, any 4 | 1.3e-1 | 3.4e-3 |
| 10 pieces, any 6 | 7.8e-2 | none in 100,000 |

Spreading pieces across operators matters more than the choice of layout. The
agent never gives two pieces to one host key. **It cannot tell when one
operator runs many keys.** Spreading across networks, regions or known
operators is the defence, and it is not built (GAPS D11).

### Live run

12 real hosts, real channel payments, one period per second:
- a ~3% chance per period that each host holding a piece vanishes;
- one host silently damages 10% of its piece at period 10.

- **New hosts join as others leave:** 8 hosts vanished in 60 periods, and the
  damaged piece was caught at its next check. 7 repairs kept all 6 pieces, and
  the restore at the end was byte-identical. 346 sat were paid for 346 proven
  host-periods; failed checks were not paid. The hosts made no mint calls
  while being paid.
- **Nobody joins:** after 10 of 12 hosts vanished, the agent ran out of unused
  hosts to repair onto, and the video was lost. Repairs need a market with
  spare hosts. The calculator's churn figure is about the hosts that are
  there, not the ones that might join.

## Endowments: paying hosts after the creator is gone (D10)

> **Experimental, and not safe for money yet.** The way auditors decide to
> move a host's pay is too easily misled, and is to be repaired. A longer term
> is also a longer bet on one mint and on the price of storage in sats: we
> suggest a year at most.

Without an endowment, someone has to pay every period, after checking the
proofs. An endowment pays for N periods at once, from standard Cashu parts
(NUT-11 P2PK locks with a locktime and a refund key, SIG_ALL). No single party
holds the money. Code is in `src/lib/endowment.ts` (the locks) and
`src/tube/endowment.ts` (funding, auditors, repair).

### How it works

1. **One locked payment per host per period.** For host h and period p, the
   creator mints ecash locked as follows:

   | Part of the lock | Value |
   |---|---|
   | main path | any k of the n auditors' keys (`n_sigs` = k) |
   | locktime | end of period p, plus a grace period |
   | refund path | h's key alone |
   | sigflag | `SIG_ALL` |

   All of these come from one funding swap (`fundEndowment`), batched at 500
   outputs per swap.
2. **The host holds its payments from the start** (`POST
   /storage/<sha>/endow`). It checks each one offline before accepting it:
   - the exact lock;
   - the mint's DLEQ signature;
   - that it is unspent;
   - that it pays at least the contract price once claimed.

   It cannot spend a payment early. After each locktime it claims that period
   with its own key (`claimSlot`). It saves the claim outputs first, so a lost
   answer can be restored. **A host is paid by default, even if every auditor
   has disappeared.** It keeps the piece as long as it holds unclaimed
   payments.
3. **Auditors check.** Each auditor gets the backup record and a copy of every
   payment, sealed to it (NIP-44). It challenges every host twice a period
   with the backup agent's own chunk check (`challengeHost`), and records the
   results in a `HostLedger`.
4. **A quorum moves a failed host's payments before the locktime.** The lead
   auditor:
   - rebuilds the lost piece from k others;
   - places it on a new host whose price fits what is locked;
   - proposes, for each period not yet claimable, a swap of that payment into
     the same period's lock with the new host as the refund key.

   A proposal carries its outputs in full (secrets and blinding factors).
   Before signing, every auditor checks for itself (`review`):
   - the inputs are that period's lock to the current host;
   - every output's B_, recomputed from its secret, is the same lock to the
     new host, and the amounts add up;
   - the locktime is not near;
   - the current host fails **its own** challenge;
   - the new host passes it and owns the key named.

   `SIG_ALL` binds the signatures to those exact outputs, so whoever collects
   them cannot send the money elsewhere. The new host can fetch the moved
   proofs from the mint (NUT-09) without any signer's help.
5. **Auditors are paid** the same way: one locked fee per auditor per
   period, refundable to that auditor after the locktime.

```bash
npm run tube:auditor -- --name "Auditor A" --port 7401 --lead    # and B on 7402, C on 7403
npm run tube:backup -- --name "Ada Lattice" --title "Conway" --endow 12 \
  --auditors http://127.0.0.1:7401,http://127.0.0.1:7402,http://127.0.0.1:7403 --threshold 2
npm run tube:backup -- --name "Ada Lattice" --title "Conway" --status    # what each host has claimed
```

### What NUT-11 does on our mint (Nutshell 0.22.1)

Checked against the live test mint (`test/endowment.test.ts`) and read in its
`cashu/mint/conditions.py`:

- **After the locktime, both paths are open.** The refund key is added to
  the main path; it does not replace it. A quorum of auditors can still move
  a payment the host has not yet claimed.
- **`n_sigs` counts only on the main path.** The refund path needs
  `n_sigs_refund` signatures (default 1) from the refund keys. A 2-of-3
  auditor lock is claimed by the host alone. With two refund keys and
  `n_sigs_refund` 2, one refund signature is refused.
- **A lock past its locktime with no refund key can be spent by anyone.**
  Every endowment lock has one.
- **SIG_INPUTS signs only the secret,** so two auditors' signatures let
  whoever holds them spend into outputs of their choosing (shown on the
  mint). Under `SIG_ALL` the same signatures fail on any other outputs. The
  cost of `SIG_ALL`: all inputs of a swap must carry the same lock, so it
  takes one swap per payment (host × period).
- The locktime is the mint's clock against `locktime < now`.

### The race at the locktime

The mint does not stop a quorum after the locktime, so there is a window
between the locktime and the host's claim:
- An honest auditor stops signing `marginSec` before each locktime. The
  default is half the grace period, at least 1 s.
- Hosts claim on their first tick after the locktime (every 5 s in the
  demo).
- **What is left:** a colluding quorum can take a payment the host has not
  claimed yet. The same quorum could take it before the locktime anyway (see
  below).

A host that deletes its piece right after the last check before a locktime is
still paid for that period. It is caught in the next one. The loss is bounded
by one period's pay.

### Checked (`test/endowment.test.ts`, `test/endowment-backup.test.ts`)

Against the live mint, with periods of 2 to 4 seconds:
- **A host is paid with every auditor gone:**
  - its claim with its key alone succeeds after the locktime;
  - the result is ordinary ecash in its wallet.
- **A host cannot claim early,** and nobody else's key opens its refund path.
- **Two of three auditors move a failed host's payment before the
  locktime:**
  - afterwards the old host's claim fails ("spent");
  - the new host restores the moved proofs from the mint and claims them.
- **One auditor cannot move a payment.** These are all refused:
  - one auditor's signature;
  - the same signature twice;
  - an auditor's signature plus the host's.
- **Signatures bind the outputs.** A quorum's signatures do not let the
  collector swap in outputs of its own.
- **Forged outputs are refused.** An auditor refuses a proposal whose
  blinded messages do not match the secrets on show. Had two auditors signed
  it, the money would have gone to the forger, as the test shows.
- **After the locktime:**
  - honest auditors refuse to sign;
  - the mint still lets a quorum spend (the residual risk above).
- **A whole endowed backup:**
  - 5 storage hosts, 3 pieces (any 2), 3 periods, 3 auditor services;
  - one host damages its piece and one auditor vanishes;
  - the lead finds the damage, rebuilds the piece onto a spare host and,
    with the second auditor's signature over HTTP, moves all three of the
    cheat's payments;
  - the cheat claims 0 periods, the others and the replacement 3 each, and
    every auditor claims its fees;
  - an auditor refuses a well-formed proposal to move an *honest* host's
    pay, because the host passes its own check.

Fail-first, each re-run with the check removed:
- Without the auditor's own host check, it signed the proposal against the
  honest host.
- Without the locktime margin, an auditor would sign after the locktime.
- The first run of the whole test caught a real bug: the cheat was paid all
  three periods. Auditors running in one process shared one record object,
  so the second auditor saw the lead's change as its own and refused. Each
  auditor now keeps its own copy.

### What it costs, against the calculator

The calculator's "once, for good" price, c × (1 + d) / (d + g), assumes two
things:
- the money set aside earns d a year;
- each year's payment falls with the storage price by g.

Locked ecash does neither:
- **No interest:** ecash earns nothing. With d = 0 the same formula gives
  c / g, 2,990 sat for the example, not 2,093.
- **Fixed amounts:** each period's amount is fixed when it is locked. The
  endowment pays today's price every period. Locking a falling schedule would
  match c / g for a perpetuity, but only if hosts accept amounts below their
  current price. Ours do not: a host accepts a payment only if it covers its
  contract price.
- **Finite:** it lasts N periods, not for good. N is bounded by how long you
  trust the mint (below).
- **Fees:**
  - every claim pays the mint's input fee (0.1 sat per proof here, rounded
    up per swap, so about 1 sat a period per host);
  - each payment carries a margin to survive one move;
  - the auditors are paid too.

For the example (three copies, 299 sat a year, `endowmentCost` in
`src/lib/backup-math.ts`):

| Term | Periods | Paid to hosts | Fees and move margin | 3 auditors at 1 sat a period | Locked | Calculator, paid once |
|---|---|---|---|---|---|---|
| 5 years | monthly | 1,620 | 360 | 360 | 2,340 | 2,093 |
| 10 years | monthly | 3,240 | 720 | 720 | 4,680 | 2,093 |
| 20 years | monthly | 6,480 | 1,440 | 1,440 | 9,360 | 2,093 |
| 10 years | weekly | 3,120 | 3,120 | 3,120 | 9,360 | 2,093 |

- **Use long periods.** Weekly periods double the cost: at 2 sat per host per
  period, the fee and the move margin cost as much as the storage. Daily
  periods are absurd on a sat mint (GAPS D12). A millisat or fee-free mint
  removes most of the gap.
- **The calculator's price buys a little under five years** of a locked
  endowment, not forever.
- **The money is tied up:** spent at once, untouchable for the whole term,
  earning nothing.

### What is left

- **A quorum of auditors is a custodian.** Any k of them, colluding, can
  move every payment not yet claimed, for every host and period, to
  themselves. NUT-11 has no way to restrict where money may go. Defences:
  - pick independent auditors and a high k;
  - each host's payments are under the same quorum, so separate auditor
    sets per piece would limit what one quorum can reach (not built).

  If fewer than k auditors remain, nothing can move. Hosts are still paid,
  but failed pieces are repaired with nobody to pay the new host.
- **The auditor set is fixed** in every lock. A vanished auditor cannot be
  replaced without a quorum re-locking every payment (possible, not built).
- **One mint holds years of money** (P6):
  - funding refuses a keyset whose NUT-02 `final_expiry` falls before the
    last claim;
  - a mint that closes, or drops old keysets without notice, loses
    everything;
  - spreading an endowment over several mints is not built.
- **Prices change; amounts don't:**
  - **prices fall:** hosts are overpaid. Moving a healthy host to a cheaper
    one is not built (honest auditors refuse to move a host that passes).
  - **prices rise:** a host may walk away, and a replacement must accept
    what is locked. If none will, the piece is lost.
- **Auditors are paid for time, not for work.** A lazy auditor still gets
  its fee. Its fees could be moved by the others (not built). Repairs are not
  paid beyond the lead's fee.
- **The public record goes stale.** The creator's signed record (kind 30066)
  cannot be updated once the creator has gone. After a repair, only the
  auditors and the new host know where that piece is. Restoring from the
  record still works while k of its listed hosts hold their pieces.
  Auditors publishing location hints is not built.
- **Privacy:**
  - every payment of an endowment shows the same auditor keys to the mint
    when spent;
  - NUT-28 blinded keys (P2BK) would hide them (not used).
- **One swap per host per period** at claim time (the mint sees it). Paying
  by channel costs the host no swap per period.
- **A host that refuses its payments still received them.** They stay
  claimable by it after the locktime unless a quorum moves them.

## What is not solved

- **Someone must keep paying, or an endowment must** (above). Without one,
  the agent (the creator's, or one they hire) has to be online once a period.
  An endowment pays for a fixed number of periods from locked ecash. It is
  not "for good": it is bounded by the mint's lifetime and costs more than the
  calculator's one-time price (GAPS D10).
- **Sybils and correlated hosts** (above). No storage network we looked at can
  prove that two hosts are two people.
- **Hosts that pass checks without storing what they are paid for, or that
  refuse downloads.** Planned: each host's piece encrypted differently, so
  that one copy cannot stand in for another, and the creator's own copy kept
  by default.
- **Repairs read k pieces,** that is, the whole video's size, for each loss.
  Codes with cheaper repair exist (regenerating codes, LRC); at this scale it
  does not matter.
- **The erasure code is hand-written.** No maintained pure-JS Reed–Solomon
  library exists (the candidates are a native addon and unmaintained ports).
  It is arithmetic, not cryptography. Every erasure pattern up to 6-of-10 and
  random patterns of 10-of-16 are tested, and every rebuilt blob is
  hash-checked against the creator's signature, so a bug could lose data but
  cannot corrupt it silently.
