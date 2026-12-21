# Threshold key release (Phase 10, T1)

A creator's key server used to be the one thing a censor had to block, and the
one machine that had to stay up. Now a creator can split every segment key
among **release agents**: independent services that each hold one share. Any
`threshold` of them release a key, and fewer learn nothing about it. Viewers
fall back to the agents when the creator's key server is unreachable, or can
choose them anyway.

Code:
- `src/lib/release.ts`: splitting, payment and the viewer's side;
- `src/tube/release-agent.ts`: the agent;
- `entrustKeys` in `src/tube/publish.ts`.

Tests:
- `test/release.test.ts`;
- `scripts/release-smoke.ts`: a browser run with the key server blocked.

## How it works

1. **Splitting.** The creator splits each key with Shamir's scheme, using
   `shamir-secret-sharing`, an independently audited library with no
   dependencies. It hands agent i the i-th share of every key. It then
   publishes signed **terms** (Nostr kind 30068, d = contentId):
   - the agents, their keys and fees;
   - the threshold;
   - the creator's part per share.

   Viewers trust terms only from the video's own author. Agents store shares
   per (author, video), so nobody else can replace them.
2. **Buying.** The viewer prepays each agent in one swap. Per share it pays:
   - **the creator's part**, as ecash locked to the creator's key *and* the
     agent's, both required (NUT-11 `n_sigs` 2);
   - **the agent's fee**, locked to the agent alone.

   Both have a refund locktime, so if an agent disappears the viewer takes
   unused proofs back. The agent checks everything offline (DLEQ, locks,
   locktime, never seen before) and returns its share.
3. **Checking.** The viewer combines `threshold` shares. The key must decrypt
   the segment to the hash in the signed manifest, as before. If it doesn't,
   the viewer buys one more share and tries every subset. One lying agent
   costs one extra share, once; it is then skipped.
4. **The creator gets paid without trusting the agents.** An agent adds its
   signature to the creator's part straight away and lists it at
   `/release/owed/<creator key>`. The creator's key server collects it, adds
   its own signature and redeems it.
   - The agent cannot spend it: the mint refuses with "signatures (1) present
     for n_sigs (2)" (checked in the test).
   - Because the agent's key is in the lock, the viewer cannot pay two agents
     with one proof.

## What it costs

- A key costs `threshold × share price` to the creator, plus the cheapest
  `threshold` agents' fees. In the demo that is 2 × 1 + 1 + 1 = 4 sat, where
  the key server charges 2. Release is a fallback, not the cheap path.
- **The mint's input fee eats the smallest payments.** The demo mint charges
  0.1 sat per proof, rounded up per swap. The creator redeemed five 1-sat
  parts for 4 sat. Use bigger parts, or a millisat mint (P3).
- Each viewer pays two swaps per agent to prepay a batch (creator's part and
  fee), so `2 × threshold` swaps per batch instead of 1.

## What it does not solve

- **Agents can collude.** Any `threshold` of them can rebuild the keys and
  sell them without paying the creator. Choose agents run by different
  people, and a threshold above what one operator controls.
- **Agents learn what is watched,** as the key server does. With `threshold`
  agents per key, more parties see each viewing (by IP, unless the viewer uses
  Tor).
- **Shares are fixed at splitting.** Replacing an agent means splitting
  afresh. The old agents' shares still combine with one another.
- **The creator must collect before the refund locktime** (an hour in the
  player). An agent that goes down holding payments costs the creator those
  payments. The viewer can reclaim them after the locktime.
- **Agents are paid per share sold, not for holding shares.** An unpopular
  video's agents earn nothing; nothing makes them keep its shares.

## Checked

- `test/release.test.ts`, against the real mint:
  - any 2 of a 2-of-3 split rebuild the key;
  - 2 of a 3-of-4 split reveal nothing;
  - nobody else can replace a creator's shares;
  - a lying agent costs one share and is then skipped;
  - a proof for one agent is refused by another;
  - a replay is refused;
  - an agent cannot redeem the creator's part;
  - the creator collects every agent's payments (17 of 20 sat after mint fees);
  - collected payments are forgotten;
  - honest agents redeem their fees.
- `scripts/release-smoke.ts`, in the browser, with every request to the key
  server blocked:
  - the player finds the terms;
  - it buys all 5 keys as 2 shares each and plays to the end;
  - the creator's key server collects its part from the agents within 30 s.
