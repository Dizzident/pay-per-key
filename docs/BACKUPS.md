# Paid backups (Phase 9)

Paid seeding (SEEDING.md) keeps a video available while people watch it.
Nobody seeds a video nobody watches. A backup is the creator paying to keep it
anyway: hosts are paid to store pieces of it, checked every period, and
replaced when they fail.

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
   is caught once is never paid again.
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
- pieces lost during an interval are noticed together at its end;
- their replacements arrive `repair` days later;
- the video is lost as soon as n − k + 1 pieces are missing at once.

**The cost a year** is

    size × n/k × price per GB-month × 12  +  n × a fixed cost per host

The fixed cost covers the checks, channel fees and each host's minimum
charge per period. It is why "more, smaller pieces" does not always win.

**Paying once, for good**, if storage keeps getting cheaper by g a year and
money is worth d a year more now than later:

    one-time = cost × (1 + d) / (d + g)

A backup is worth buying while the expected loss it avoids, (loss without −
loss with) × V, is more than it costs. The calculator also finds the cheapest
layout that meets a target, such as "lose it at most 1 time in 1,000 a year".

Example: an hour of video (375 MB), 20,000 sat of earnings next year, halving
yearly, so V ≈ 36,000 sat; hosts at 11 sat per GB-month, 5% vanishing a month,
weekly checks, one-day repairs, 50 sat per host per year.

| Layout | Stored | Lost in a year | Cost a year | Once, for good |
|---|---|---|---|---|
| one copy | 1× | 46% | – | – |
| 2 full copies | 2× | 1 in 107 | 199 sat | 1,393 sat |
| 3 full copies | 3× | 1 in 7,700 | 299 sat | 2,089 sat |
| 6 pieces, any 4 | 1.5× | 1 in 400 | 374 sat | 2,620 sat |
| 10 pieces, any 6 | 1.67× | 1 in 176,000 | 583 sat | 4,077 sat |
| 16 pieces, any 10 | 1.6× | under 1 in a million | 879 sat | 6,154 sat |

At $100,000 per bitcoin, three copies cost 30¢ a year, or $2.09 once. With no
fixed cost per host, erasure coding is cheaper than copies at every level of
safety. Adding the fixed cost is what makes three copies cheapest at 1 in
1,000.

## Checking the model (`scripts/backup-sim.ts`)

### Monte Carlo

A Monte Carlo of the agent, with 100,000 simulated years per row:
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

## What is not solved

- **Someone must keep paying.** Hosts are paid per proven period, so the
  agent (the creator's, or one they hire) has to be online once a period.
  "Pay once, for good" is a price, not yet a mechanism: holding that money and
  paying from it over decades needs an endowment someone trusts, or a
  long-lived contract (GAPS D10).
- **Sybils and correlated hosts** (above).
- **Repairs read k pieces,** that is, the whole video's size, for each loss.
  Codes with cheaper repair exist (regenerating codes, LRC); at this scale it
  does not matter.
- **The erasure code is hand-written.** No maintained pure-JS Reed–Solomon
  library exists (the candidates are a native addon and unmaintained ports).
  It is arithmetic, not cryptography. Every erasure pattern up to 6-of-10 and
  random patterns of 10-of-16 are tested, and every rebuilt blob is
  hash-checked against the creator's signature, so a bug could lose data but
  cannot corrupt it silently.
