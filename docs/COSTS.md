# What an hour of watching costs, and how low a price can go

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


`tsx scripts/cost-model.ts` (prices are inputs at its top). Estimates from public prices of December 2026 and CPU times measured here (PERFORMANCE.md). Nothing was bought and no real money moved.

**Short answer:** delivering an hour of 720p costs about $0.003 on the cheapest servers and about $0.012 on a budget CDN, with viewers' addresses hidden. That is 6 to 26 msat per 4-second segment, against the demo's 1,000. Bandwidth is nearly all of it. Prices that low need a mint with millisat units: on a mint with whole-sat fees, fees alone cost about $0.11 an hour.

| An hour of | cheap server, $1.20/TB | budget CDN, $5/TB |
|---|---|---|
| 480p (1 Mbit/s) | $0.0011 (2.2 sat) | $0.0046 (9 sat) |
| 720p (2.5 Mbit/s) | $0.0028 (5.6 sat) | $0.0115 (23 sat) |
| 1080p (5 Mbit/s) | $0.0056 (11 sat) | $0.0230 (46 sat) |

At $50,000 a bitcoin (25 December 2026), 1 sat is $0.0005.

## What is in it

- **Bandwidth, twice:** from the host to the OHTTP relay, and from the relay to the viewer. Without the relay it halves, and hosts see viewers' addresses. That is not the default and not recommended.
- **CPU:** relay, key server and mint, from measurements, at an assumed $5 per core-month, one third busy. Under 10% of the total everywhere in the table.

## What is not

- **Creators' income,** and any profit for hosts, relays, seeders or mints. These are floors, not prices.
- **Storage:** an hour of 720p is 1.1 GB, about 1 cent a month at $0.01/GB, whether watched or not. It matters when a video is watched fewer than about 4 times a month.
- **Getting money in and out:** Lightning routing on each top-up and withdrawal (roughly 0.5 to 1 sat plus 0.01 to 0.1% per hop), so top-ups should be 1,000 sat or more. Buying bitcoin with a card or on an exchange costs more than everything here and is outside the system.
- **People:** administration, abuse handling, legal advice, tax.

## Fees at public mints

Read from their public `/v1/keysets` on 25 December 2026, not used: input fees of 0 to 150 ppk across seven that answered; one lists a fee-free msat keyset. A fee is rounded up to a whole unit per swap, so at 100 ppk an hour of 16-key channels (about 228 swaps) costs at least 228 sat ($0.11) on a sat mint and 228 msat ($0.0001) on a msat mint. A free mint is a favour, not a business model, and holds the money of everyone who uses it.

## Prices to consider

| Price per hour | per 4-s segment | At 720p on cheap servers |
|---|---|---|
| $0.01 | 22 msat | about 70% left after delivery |
| $0.02 | 44 msat | about 85% left |
| $0.05 | 111 msat | about 94% left |
| $0.45 (the demo) | 1,000 msat | over 99% left |

## Sources

- Hetzner traffic, about $1.20 per TB beyond what is included: https://egresscost.com/hetzner
- Bunny CDN volume tier, $0.005 per GB: https://docs.bunny.net/cdn/pricing
- Lightning fees: https://www.spark.money/research/lightning-routing-fee-market-equilibrium (advertised medians, not what payments really paid)
- Bitcoin price: https://cryptotimes.io/2026/12/25/bitcoin-price-today-btc-retakes-50k-on-christmas-day-wiping-out-343m-in-bearish-bets/
