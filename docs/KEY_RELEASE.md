# Threshold key release (Phase 10, T1)

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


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
   per (author, video), and take them only in a request the author signed over
   its whole body and the agent's own address, so nobody else can replace them,
   another agent included. Older terms do not replace
   newer ones. (Before 2026-12-26 the request was not signed: shares sent then
   should be entrusted again.)
2. **Buying.** The viewer prepays each agent in one swap. Per share it pays:
   - **the creator's part**, as ecash locked to the creator's key *and* the
     agent's, both required (NUT-11 `n_sigs` 2);
   - **the agent's fee**, locked to the agent alone.

   Both have a refund locktime: an hour from the agent's clock, read from
   its info page just before the prepay. An agent that does not answer that
   (asked twice, a second apart, 10 s each) is not prepaid; it is skipped
   like one that refused (since 2026-12-24).
   The agent checks everything offline (DLEQ, locks, locktime, never seen
   before) and returns its share.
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
- **Several mints.** An agent can take the ecash of several (`mints`), and the
  signed terms say for each agent which of the creator's mints it takes
  (`agents[i].mints`; without it, the `mint` of the terms). A viewer asks only
  agents that take its own mint's ecash (`termsAt`), so at a mint that fewer
  than the threshold take, no key is released. The key server redeems each
  payment at the mint that made it, and an agent goes on at the others while
  one is away (`test/several-mints.test.ts`).
- **The creator should collect before the refund locktime** (an hour in the
  player): after it the viewer could take the payment back too. The player
  never does, as its purse goes with the page, so an agent keeps what it holds
  for a creator until the mint says that it is spent (60 days at most). An
  agent that goes down for good holding payments costs the creator those
  payments.
- **Unused prepaid shares are lost to the viewer.** A purse (its proofs and
  refund key) lives only in the page. So shares prepaid and not used are
  never reclaimed: when a viewing ends early, or when an agent answers the
  clock request and then fails the share request. A batch is up to 20 shares
  per agent. Before 2026-12-24 an agent that was down was prepaid too, at
  the device's hour: a key counted at 4 sat took 25 from the wallet
  (`test/release.test.ts`, "an agent that does not answer"). The same is
  true of `locked` mode's purses.
  - **What persisting would take.** Store each purse (proofs, refund secret
    key, locktime, agent) in the wallet's storage before its prepay swap.
    Drop it when it is used up. At a visit after the locktime, swap what is
    left with the refund key's signature (NUT-11 refund path; the wallet's
    `receive` already takes a key).
  - **Its privacy cost:** the refund shows the mint proofs whose secrets carry
    the refund key and locktime the agent saw in the shares it was paid
    with. So the agent and the mint together link the reclaiming visit to
    that viewing, as channels' "check later" does. It would need the same
    treatment: opt-in, done alone at a random moment, labelled, and a
    linkability scenario.
  - **A cheaper alternative:** smaller batches put less at stake, at two
    more swaps per agent per batch.
- **Agents are paid per share sold, not for holding shares.** An unpopular
  video's agents earn nothing; nothing makes them keep its shares.
- **A full agent lets go of what earned it nothing.** Uploads are free, so
  strangers can fill an agent. When it is full (`maxHeldBytes`, 1 GiB), the
  oldest videos make room that have not earned their place: 1 sat in fees for
  each 64 KB, some 1,700 keys. Those that have stay for a year after
  their last sale (for good, 16,384 sat would fill an agent for ever). A creator can earn
  its video's place at once by buying a share itself (`entrustKeys` with a
  `wallet`); its own part of that payment comes back to it.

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
  - honest agents redeem their fees;
  - the purse's refund locktime is an hour from the agent's clock;
  - an agent that does not answer is not prepaid, and the key comes from the others.
- `scripts/release-smoke.ts`, in the browser, with every request to the key
  server blocked:
  - the player finds the terms;
  - it buys all 5 keys as 2 shares each and plays to the end;
  - the creator's key server collects its part from the agents within 30 s.
