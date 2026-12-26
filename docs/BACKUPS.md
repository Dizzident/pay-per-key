# Paid backups (Phase 9)

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


Paid seeding (SEEDING.md) keeps a video available while people watch it.
Nobody seeds a video nobody watches. A backup is the creator paying to keep it
anyway: hosts are paid to store pieces of it, checked every period, and
replaced when they fail.

> **Experimental: do not rely on this as your only copy.**
>
> - **Keep your own copy** (the agent does, by default). Then nothing below
>   can cost you the video. For most creators a disk at home and an ordinary
>   cloud account are simpler and cheaper than paid hosts. (A cloud account
>   names its owner.)
> - **We cannot tell whether two hosts are the same person.** If they are, the
>   whole backup can go in one day.
> - **A host can prove for years that it has your piece, and still refuse to
>   give it back.**
> - **Hosts delete your video after your payments stop:** 30 days, unless they
>   say otherwise.
> - **Nobody can sell storage "for good".** Prices move, and an endowment is
>   money held by one mint: if the mint closes, it is gone.
>
> The agent was repaired on 2026-12-25 after the investigation in
> [BACKUPS_INVESTIGATION.md](BACKUPS_INVESTIGATION.md), which describes the
> code before that.

## How it works

1. **Pieces.** The creator's backup agent takes the video's encrypted blobs
   (the signed manifest and every segment, exactly as on the mirrors), keeps a
   copy of them on the creator's disk, and erasure-codes them into **n pieces,
   any k of which rebuild everything** (`src/lib/erasure.ts`: systematic
   Reed–Solomon over GF(256)). 6 pieces with any 4 enough stores 1.5× the
   video and survives any 2 hosts failing at once. Three full copies store 3×
   and survive the same.
2. **Unique pieces.** Each piece is then encrypted once more under a key of its
   own that no host is given (`src/lib/piece-keys.ts`: HKDF, AES-256-CTR).
   Without this, any k pieces give all n, and the first k are slices of the
   public files, so hosts could share one copy, or keep none and read the
   mirror when asked. With it, a host can answer for a piece only by storing
   it. A piece made again gets a new key, and sizes are padded to a few (12%
   more at most), so hosts cannot tell a video by its size.
3. **Hosts.** Anyone can sell storage. A storage host announces a replaceable
   Nostr note (kind 10066): price per GB-month, the length of a period, the
   largest piece it takes, its mint. The demo seeders sell storage too
   (`storage` option of `startSeeder`, `src/tube/storage.ts`). The agent gives
   each piece to a different host key, cheapest first. It holds a host to its
   word: exactly for a quote, within a quarter for a list price that may have
   moved. `--max-month` caps what a backup may cost.
4. **Proof, then payment.** The agent keeps only each piece's hash, size and
   Merkle root over 4 KiB chunks. It looks at every host daily (or once a
   period, if that is shorter), asking for a few random chunks with their
   Merkle paths (`src/lib/merkle.ts`), and pays once a period, only if every
   chunk verifies. A host that has thrown away a fraction f of its piece
   passes one check with probability (1 − f)^samples. With 16 samples, a host
   that kept half is caught 65,535 times in 65,536. One that kept 90% is caught
   81% of the time per check. A host that is caught once is never paid again.
   What a check shows is that somebody stores that piece now. It does not show
   that two hosts are two people.
5. **A miss is not a loss.** A look or a payment that does not get through is
   tried again within the hour, and hosts keep a piece for 30 days past its
   paid period. If no host answers and neither does the mint, the agent takes
   it to be offline itself and blames nobody. Every request has a time and a
   size limit, so a host that never finishes an answer holds up no one.
6. **Repair.** A piece is lost when its host fails a check, says it no longer
   has the piece, or has been silent for three days (three periods, if they are
   shorter than a day). The agent makes the piece again from the creator's own
   copy, or from k others, and gives it to a host it has not used for this
   video. (One that was only silent may be used again after a month.) A damaged
   own copy is made good from the hosts.
7. **Restore.** The creator needs only their Nostr key: a record of the hosts,
   hashes and roots (kind 30066) is on the relays, encrypted for them, under a
   name that does not say which video it is for. It does show that they have a
   backup. If fewer than k whole pieces can be had, the agent asks for chunks
   instead: a host that refuses downloads, or whose piece has a bad spot, still
   answers checks, and a check gives chunks.
8. **Anyone else** needs the piece keys. `--release <file>` writes the record
   with them, to give to whom the creator likes, and `--restore --from <file>`
   uses it. The video still needs its own keys to be watched. Once hosts have
   that file they can fake their checks. Release agents
   ([KEY_RELEASE.md](KEY_RELEASE.md)) do not hold piece keys yet, so **if a
   creator disappears without releasing them, strangers cannot restore the
   video from its paid hosts.**

```bash
npm run tube:backup -- --name "Ada Lattice" --title "Conway"            # back up (6 pieces, any 4), check and pay once
npm run tube:backup -- --name "Ada Lattice" --title "Conway" --watch    # keep checking, paying and repairing
npm run tube:backup -- --name "Ada Lattice" --title "Conway" --status
npm run tube:backup -- --name "Ada Lattice" --title "Conway" --restore --out dir [--to http://mirror]
npm run tube:backup -- --name "Ada Lattice" --title "Conway" --leave 30 --checkers http://…,http://…
npm run tube:backup -- --name "Ada Lattice" --title "Conway" --back
```

One run at a time looks after a video: stop `--watch` before `--leave`, `--back`
or another change (`--status` and `--restore` may run beside it).

One program at a time has a wallet open. A creator's backups share one; a second
run beside `--watch` gives its video a wallet of its own, which that video keeps.

### Checkers: while the creator is away

A creator who will be offline can leave a backup to **checkers**
(`src/tube/checker.ts`, `npm run tube:checker`): anyone they choose, run by
anyone. A checker asks the hosts for chunks as the agent does, and after a
passed check hands the host its pay for the period.

- **The pay is a voucher** (`src/lib/voucher.ts`): ecash locked to that one
  host's key (NUT-11, `SIG_ALL`), which goes back to the creator after a
  locktime. **A checker cannot spend it,** nor hand
  it in for another piece: it names its own, as a salted hash. Together with a host, it could hand
  over that host's vouchers unearned: the most that can go wrong is the pay
  left for that host.
- **What a checker is told:** hosts' addresses, pieces' hashes and roots, the
  vouchers. Not which video, whose, or any key, so it cannot help a host fake
  a piece either.
- **What it learns:** that these pieces belong together, and the address of
  whoever hires it, unless they come through an OHTTP relay (it runs a
  gateway for that). With several checkers each is told of some pieces only:
  every piece goes to two, so with two checkers both know all of them, and
  with three each knows two thirds.
- **What it cannot do:** repair. A piece lost while the creator is away stays
  lost until they are back.
- **Its report is a hint.** On `--back` the agent asks the mint which vouchers
  were claimed, looks at every host itself, and pays on with the vouchers left.
  Those still left at the next `--leave` pay its first periods, and only what is
  missing is locked; so a `--leave` that failed half way can be run again.
- **It asks only hosts that announce themselves on the relays,** so nobody can
  aim it at other addresses.
- **Not built:** paying checkers, or any way to know that a checker does not
  run the hosts. Pick them as you would someone to water your plants.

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
- how soon a vanished host is noticed (the agent looks daily and gives it three
  days, which comes to the same as noticing at the end of a week);
- how long a repair takes.

The model steps from one check to the next:
- pieces lost during an interval are noticed together at its end;
- their replacements arrive `repair` days later;
- the video is lost as soon as n − k + 1 pieces are missing at once.

**The cost a year** is

    n × payments a year × (price of a piece per period, a whole sat at least + fees of a payment)

This is why "more, smaller pieces" does not always win.

**Paying once, for good:** if storage keeps getting cheaper by g a year and
money is worth d a year more now than later, one-time = cost × (1 + d) / (d + g).
This is arithmetic, not an offer. Ecash earns nothing, and nobody can promise
that storage keeps getting cheaper: do not read it as a price for "for good".

A backup is worth buying while the expected loss it avoids, (loss without −
loss with) × V, is more than it costs. The calculator also finds the cheapest
layout that meets a target, such as "lose it at most 1 time in 1,000 a year".

Example: an hour of video (375 MB), 20,000 sat of earnings next year, halving
yearly, so V ≈ 36,000 sat; hosts at 11 sat per GB-month, 5% vanishing a month,
one-day repairs.

| Layout | Stored | Lost in a year, **if hosts are independent** | Cost a year, paid weekly |
|---|---|---|---|
| 2 full copies | 2× | 1 in 107 | 521 sat |
| 3 full copies | 3× | 1 in 7,700 | 782 sat |
| 6 pieces, any 4 | 1.5× | 1 in 400 | 1,564 sat |
| 10 pieces, any 6 | 1.67× | 1 in 176,000 | 2,607 sat |

- **With one operator behind every host,** failing as often as any single host,
  the yearly loss is **46%** whatever the layout. With the creator's own copy as
  well (a disk that fails in 5% of years), it is 1 in 620 or better (calculated,
  `scripts/backup-loss.ts`).
- **5% of hosts vanishing a month** is an input with no source.
- **Until 2026-12-25** the agent gave a silent host a whole second period, and
  the real odds for 6 pieces, any 4, were 1.3%, not 1 in 400. It now looks
  daily and gives up after three days: 1 in 470 in a simulation of that rule.
- **Cost:** a host is paid a whole sat at least, and each weekly payment costs
  about 4 sat in mint fees (measured on a mint that charges 100 ppk). At
  $49,347 per bitcoin (2026-12-25), 1,564 sat is about 77¢. Hosts set the
  period: paid every four weeks with pay made ahead, the same six hosts came to
  156 sat (8¢, measured over four payments and scaled up).

## Checking the model (`scripts/backup-sim.ts`)

### Monte Carlo

A Monte Carlo of the model's own rules, with 100,000 simulated years per row.
It shares the model's assumptions, so it confirms the arithmetic, not that
hosts are independent:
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
agent never gives two pieces to one host key. An endowment's payment names
its piece in the lock (since 2026-12-26; older ones are not taken any more), as
a hash that shows the mint nothing. It cannot keep another piece, but two hosts
that share a key and both hold the piece cannot see that the other was given
the same payment. **It cannot tell when one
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

> **Experimental, and not for real money yet.** The auditors were repaired on
> 2026-12-25: until then, one dishonest auditor or a planted record could take
> hosts' pay. No outsider has reviewed this. Enough auditors acting together can
> still take it all. A longer term is also a longer bet on one mint and on the
> price of storage in sats: we suggest a year at most.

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
   payment, sealed to it (NIP-44). The endowment's id is the hash of its terms,
   which name a key the creator made for it alone. That key signs the record:
   hosts, pieces and payments. An auditor takes nothing else, so nobody can hand
   it a record of their own first. It challenges every host twice a period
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
   - the current host fails **its own** challenge. A host that does not answer
     has not failed yet: the auditor must have seen it silent for a quarter of a
     period (three days at most), in three looks or more, with no long gap
     between them. One answer starts this over. If the mint does not answer
     either, the auditor takes itself to be offline;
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
- **A host away for longer than that** (a quarter of a period, three days at
  most) can lose all its pay still to come, piece or no piece.
- **Anyone can send an auditor an endowment of their own,** and so have it
  look at addresses they choose. Limiting that is not built.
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
- **Uploads are free, and give way.** A piece nobody has paid for does not count
  as sold, so it does not move the price, and the oldest such pieces are deleted
  when a new one needs the space. The agent pays the first period at its first
  look, right after uploading. Someone who sends a host's whole capacity in those
  few seconds can still push a new piece out; the agent then places it again.
- **Endowments need plain pieces,** as auditors must rebuild them, so hosts can
  share or fetch those. Endowing a unique backup is refused.
- **Hosts see the agent's address** unless it runs through an OHTTP relay,
  which takes pieces up to 1 MiB (`test/backup-by-relay.test.ts`).
- **Repairs read k pieces,** that is, the whole video's size, for each loss.
  Codes with cheaper repair exist (regenerating codes, LRC); at this scale it
  does not matter.
- **The erasure code is hand-written.** No maintained pure-JS Reed–Solomon
  library exists (the candidates are a native addon and unmaintained ports).
  It is arithmetic, not cryptography. Every erasure pattern up to 6-of-10 and
  random patterns of 10-of-16 are tested, and every rebuilt blob is
  hash-checked against the creator's signature, so a bug could lose data but
  cannot corrupt it silently.
