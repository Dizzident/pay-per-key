# The market for storage and bandwidth (Phase 10)

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


Before this, sellers posted a fixed price they set by hand, and buyers took
the cheapest. Now prices move without anyone setting them, buyers ask for
quotes, and they weigh price against what they know of a seller's record.
Pure logic is in `src/lib/market.ts`; the rest is in the storage host, the
seeder and the backup agent.

## Sellers: prices that follow supply and demand

- **A storage host prices by a supply curve.** Its price rises with how
  full it is: from a floor (what the space costs it) to a ceiling (3× in the
  demo), slowly at first (quadratic). When it fills, it gets dearer and
  buyers go elsewhere; when it empties, it gets cheaper and they come back.
  A static curve can't oscillate the way a controller reacting to its own
  last move can.
- **The price is agreed at upload and holds for the contract.** The host
  re-announces its list price on the relays when it moves by a tenth.
- **A seeder prices by demand.** Its price per segment is its floor while it
  can serve everyone, then rises with requests per second over capacity,
  measured over the last 30 seconds, up to a ceiling. For two minutes after
  a change it still accepts the previous price, so buyers who haven't seen
  the new offer aren't refused.

## Buyers: requests for bids

A creator backing up a video publishes a **request** (Nostr kind 20067,
ephemeral, from a throwaway key): how many pieces, their size, the mint, and
optionally a top price. Every host with room answers with a **signed quote**
(kind 20068): its price as it would be with the piece stored, valid for ten
minutes. The quote is binding: uploading with `X-PPK-Bid: <quote id>` gets
that price, or a refusal if the quote is unknown, used or expired. The
agent holds the host to it too: an upload answered with a higher price or a
shorter period is not used.

## Choosing: price against record

Every check of a host is a proof that passed or failed. The agent keeps a
**ledger** of them for every host it has used, across all of a creator's
backups, and ranks hosts by **expected cost**:

    price × (1 + chance of failing a check × cost of a repair, in periods)

The chance of failing is a Beta-posterior estimate: the host's record,
starting from a prior. The prior is **the buyer's own failure rate across every
host it has checked** (empirical Bayes): a stranger is assumed typical, not
good. Before it has 100 checks, the prior is 1 in 100.

- **Attestations** (only with `--attest`: they show which hosts a creator uses).
  Creators publish what they have seen of each host
  (kind 30067, one per attester and host: checks, failures, first and last
  seen). A buyer counts **only attesters it trusts** (`--trust`). Anyone
  else's praise could come from the host itself.
- **Moving.** Every few minutes, `npm run tube:backup -- --watch` asks for
  bids again. If a host not yet used for the video would cost at least 25%
  less by expected cost, it copies the piece there and stops paying the old
  host, which deletes the piece after its grace period. An unproven host has
  to be clearly cheaper than a proven one to win.

## What the simulations show

### Storage (`scripts/market-sim.ts`)

A simulated year, with no network:
- 20 videos a day, each stored as 6 pieces of 0.125 GB;
- 40 hosts at the start, a sixth of them flaky;
- new hosts join when the going price is well above their cost.

Results are the mean of 5 runs, with every policy facing the same hosts and
the same failures:

| Policy | Hosts at the end | Space used | Pieces on flaky hosts | Repairs per 1,000 piece-days | Cost with repairs (sat per GB-month) |
|---|---|---|---|---|---|
| cheapest list price | 113 | 80% | 12.9% | 7.27 | 15.89 |
| each creator's own ledger | 112 | 81% | 12.7% | 7.18 | 15.94 |
| ledgers shared by trusted attestation | 102 | 89% | 10.1% | 5.91 | 16.36 |

- **Price discovery works.** New contracts start near the hosts' floors
  (7.4) and rise as space fills (to about 18 by month 5). Then new hosts keep
  joining, which holds the price there. Supply follows price.
- **One creator's own ledger is worth nothing.** A creator uses six hosts, so
  it learns almost nothing about the rest. Reputation only works when it is
  shared, which is why attestations exist, and why trusting the right
  attesters matters.
- **Shared reputation buys durability, not savings.** It cut repairs by 19%
  and pieces on flaky hosts by a fifth, but cost 3% more. Flaky hosts keep
  losing pieces, so they stay empty and cheap. Avoiding them costs money; the
  return is fewer repairs, which means fewer chances to lose a video.
- **My first run said the opposite** (reputation made things worse). There
  were two causes:
  - mismatched units in the simulation, which made the repair penalty 30× too small;
  - a default prior as pessimistic as a flaky host (1 in 20), so newcomers
    and flaky hosts looked the same.

  The prior is now the buyer's own pooled failure rate.

### Bandwidth (`scripts/swarm-sim.ts --price-ceiling 3`)

Neither the usual wave nor one 2.7 times bigger (203 viewers, peaking at 8 a
second) ever pushed a seeder to 1.5 times its capacity for 30 seconds, so no
seeder raised its price. Buyers back off from a busy seeder and spread across
the others, and new seeders join first. In this design supply moves before
price does. Demand pricing is a backstop for real shortages; it is covered by
unit tests but never fired in a simulation.

## Limitations

- **At sat granularity, the minimum of 1 unit per period swamps small
  pieces.** A 100 MB piece at 10 sat per GB-month costs 0.03 sat a day, but
  pays 1 sat a day: 30× the list price. Prices only mean something here on a
  millisat mint, or with long periods. The demo's 30-second periods are all
  at the minimum. (The tests scale prices up and use month-long periods.)
- **Quotes are held in memory.** A host that restarts refuses its earlier
  quotes (409), and the buyer moves to the next host.
- **Prices for agreed contracts never change.** A host that fills up can't
  reprice its old contracts; only new ones pay more.
- **A good record is not proof of an honest host.** A patient cheat earns one
  too, and a published record shows which hosts a creator uses.
- **Attestations are claims, not proofs.** They are only as good as the
  attesters a buyer trusts. A trusted attester could lie about a host, and
  the host can't answer it.
- **Who trusts whom is left to the creator** (`--trust`). Building
  that web of trust (follows, NIP-51 lists) is not done.
