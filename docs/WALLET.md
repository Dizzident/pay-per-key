# The viewer's wallet, outside the site (Phase 10, V5)

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


Before this, a viewer's money lived in each video site's `localStorage`.
- Clearing site data lost it.
- Any script on the site, or a cross-site scripting bug, could take all of it.

Now the money lives in a **wallet on its own origin** (`src/web/vault/`;
`http://127.0.0.1:8099` in the demo). A site holds only the small amounts the
viewer hands it. Viewers opt in on *Network & wallet → Use my wallet instead*.

## How it works

- **Asking.** The site opens the wallet as a popup and sends a request (`postMessage` to the wallet's exact origin): "50 sat for watching videos". The wallet shows the requesting origin as the browser reports it, so a site cannot pretend to be another. The viewer can:
  - allow it once;
  - allow it and let this site take up to an amount a day without asking (the window then closes by itself);
  - deny it.
- **What the site gets** is a token for the amount, sent only to the origin that asked. The site's page now has a *pocket*: what it holds is at most what it was given.
- **Returning.** *Return* hands everything the site holds back to the wallet, with no question asked.
- **Backup.** Every secret comes from 12 BIP-39 words (`@scure/bip39`; NUT-13 deterministic secrets). On a new device, *Restore from words* asks the mint to re-sign everything ever issued to those words (NUT-09) and keeps what is unspent (NUT-07). The code is `src/lib/seed-wallet.ts`.

## Checked

`test/vault.test.ts` runs against the real mint:
- a wallet rebuilt from its words gets back its balance, plus money it handed over that nobody redeemed;
- it does not get back money someone else redeemed;
- a mistyped word fails the checksum.

`scripts/vault-smoke.ts` runs in the browser:
- the site cannot see the wallet's storage;
- the wallet names the site and the amount;
- the second request, within the daily allowance, goes through without a question;
- a video is watched with the allowance;
- the site's change goes back;
- a fresh browser rebuilds the wallet (182 sat) from the 12 words.

## Limits

- **A popup per request.** Browsers partition a third-party iframe's storage by top-level site, so an embedded wallet would see a different, empty store on every site. A top-level popup does not have this problem. A browser extension or a native wallet (NIP-60/61, or a wallet app with a `cashu:` handler) would avoid the popup; the message protocol would stay the same.
- **The pocket is still in the site's storage,** and channel keys too. The exposure is what the viewer gave that site, not their whole balance.
- **Same machine, same browser profile.** Malware or a malicious extension can read the wallet origin's storage as well. The words are the backup, and anyone who has them can spend the money.
- **Every grant and return costs a mint swap,** so 1 sat of fees each in the demo (49 of 50 arrived).

## Money at several mints (P6)

A mint cannot see what you buy, but it holds the money: it can lose it,
freeze it, or vanish. Nothing in Cashu removes that trust, so the answer here
is to spread it. Every part is standard Cashu; there is no new protocol.

### Viewers

`MultiMintWallet` (`src/lib/multi-mint.ts`) is an ordinary wallet at each
mint, under one balance.
- **Paying.** A creator lists the mints it accepts in the signed manifest
  (`mints`), and its key server's 402 (NUT-18 `mints`) narrows that to the
  mints it will take right now. The wallet pays at one of those: the
  viewer's preferred mint if it can pay, otherwise the one holding the most,
  so the balance at the riskiest place drains first.
- **A cap per mint** (`maxPerMint`). Top-ups that would pass it are refused,
  and `rebalance()` moves the excess to the mint with the most room.
- **Moving money** between mints is Lightning: the destination mint issues an
  invoice (NUT-04 mint quote), the source mint pays it (NUT-05 melt, with the
  unused fee reserve coming back as NUT-08 change), and the destination mints
  the ecash. The destination quote is claimed only after the source reports
  the payment made, so a failed payment moves nothing.
- **A payment still in flight** keeps its proofs aside, saved with the
  wallet, neither spendable nor lost, until `settlePending()` learns the
  outcome from the mint.
- **Channels** are per mint: a viewer's channel to a creator opens at the
  mint it pays with. The payer asks `GET /channel/info?mint=<its mint>`.

In ppk·tube, a site lists several mints with `mints` in its config (the demo:
`--extra-mints http://127.0.0.1:3339`). The page then keeps a wallet and
channels per mint (stored under the same keys as before, so a single-mint
balance carries over). Each video is paid at a mint its creator accepts, and
the watch page says which. *Network & wallet* shows the balance per mint,
tops up or empties each, and sets the preferred mint. The cap and moves are
in the library, not yet in the page.

### Creators' key servers

`startKeyServer({ mintUrl, mints, maxPerMint, overflow })`:
- takes tokens, locked proofs and payment channels at every mint listed, and
  keeps each mint's ecash in its own purse (`src/lib/mint-purse.ts`; the
  primary mint keeps the table names a single-mint server used, so old state
  files still work). `balances()` reports each;
- with `maxPerMint`, refuses a payment that would take one mint past it, says
  where to pay instead, lists only the mints with room in its 402, and
  refuses new channels at a full mint. With `overflow: 'move'` it also moves
  each full mint's excess (down to half the cap) to the mint holding least;
- records each move before every step (proofs out of the purse and the move
  on record in one transaction, then the melt, then the mint). A restart
  finishes or settles any move a crash interrupted, and the change and newly
  minted outputs are deterministic (NUT-13), so the mint re-signs them
  (NUT-09).

Release agents, commission payouts to sites and the watchtower still use the
primary mint only.

### What the tests show, and what they cannot

`test/multi-mint.test.ts` runs against two independent local Nutshell mints
(`:3338` with a 100 ppk input fee, `:3339` without). It checks paying at either
mint, keeping the balances apart, a channel at the second mint, the cap
(refusing, then moving), a move that the paying mint fails, and a move left
in flight across a key-server restart.

**The test mints cannot pay each other.** Nutshell's FakeWallet marks every
invoice it issues as paid about three seconds later, whether or not anyone
paid it. It also "pays" any invoice it is asked to melt without contacting
anybody, returning an all-zero preimage. Checked directly: a quote at `:3339`
became PAID 1.5 s after it was created with nobody paying, and a melt at
`:3338` of that invoice succeeded with no preimage. With
`FAKEWALLET_BRR=false`, it would refuse any invoice it did not issue
("Only internal invoices can be used!"). The moves therefore prove that the
code drives NUT-04/05 correctly, in the right order, and keeps the books on
both sides, including failure and recovery (forced with FakeWallet's
per-invoice description overrides). They do not prove that value crossed
from one mint to the other.

**On real Lightning they can (2026-12-21).** `npm run regtest:up` runs two
mints on two LND regtest nodes with a channel between them, and
`test/regtest.test.ts` shows:
- value leaving one mint and arriving at the other;
- the channel balances moving by exactly the amount;
- refused payments, and payments hung in flight across a restart.

See [REGTEST.md](REGTEST.md). It found two bugs:
- a hung melt blocked the purse;
- a pending melt's change was lost after a crash.

Both are fixed. Moves and `payInvoice` now run the melt outside the wallet's
queue, and a key server settles moves still in flight every 30 s
(`settleMovesMs`).

### Costs and limits

- **Every move pays Lightning:** the routing fee, plus the source mint's fee
  reserve held until the payment settles (FakeWallet: 1 sat fee, a 2-sat
  reserve minimum). Small balances are not worth moving, so moves below
  `minMove` (default 10) are skipped.
- **The cap counts redeemed ecash and unredeemed locked proofs,** not funds
  locked in open channels at that mint. A full mint refuses new channels,
  but channels already open there keep being paid.
- **Two mints, two places to trust.** Spreading caps the loss from any one
  mint; it does not remove the trust. Federated mints (Fedimint-style
  threshold custody) would split the trust inside one mint.
- **Moving links a little.** The source mint sees an invoice paid and the
  destination sees it settled: amount and timing could connect the two, as
  for any Lightning payment.
- **The manifest fixes the accepted mints at publishing time.** A creator who
  adds a mint later can announce it (NIP-61 `kind:10019` lists the mints, and
  the publisher sends it), but the app does not read it yet.

**Money on its way to a site.** The wallet keeps a copy of what it gives, without
the site's name, until the site says that it has stored it, and takes it back
otherwise. The site stores it first, says so, and redeems it after that. If the
mint does not answer, it tries again within minutes and at the next visit.
