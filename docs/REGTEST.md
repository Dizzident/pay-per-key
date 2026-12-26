# Mints on real (test) Lightning

> **Not secure: a demonstration, pending completion.** Never use it with real money, and do not rely on it for privacy. See [SECURITY.md](../SECURITY.md).


The other test mints use Nutshell's FakeWallet backend: every invoice a
mint issues pays itself, and it "pays" any invoice without contacting
anyone. That is enough to test the Cashu side, but not a payment between
two mints. `npm run regtest:up` starts a private Lightning network where
payments are real (on a private chain), so they can fail, hang and settle.

```
bitcoind (regtest) ── lnd-a ═══ channel (10M sat, 5M pushed to b) ═══ lnd-b
                        │                                              │
               mint A  http://127.0.0.1:3350               mint B  http://127.0.0.1:3351
               (Nutshell, LndRestWallet,                   (Nutshell, LndRestWallet,
                input fee 100 ppk, like :3338)              no input fee, like :3339)
```

- `npm run regtest:up` (scripts/regtest.sh) is idempotent. It creates what is missing, mines, funds both nodes on chain, opens the channel if there is none, starts the mints, and waits until they answer. The first run takes about 20 s; later runs take about 4 s.
- `npm run regtest:down` removes the containers and the network. All regtest state is lost.
- The LND REST ports are 127.0.0.1:18081 (a) and 127.0.0.1:18082 (b). Their TLS certificates and admin macaroons are copied to `out/regtest/` (gitignored) for the tests.

Containers: `ppk-regtest-bitcoind`, `ppk-regtest-lnd-a`, `ppk-regtest-lnd-b`, `ppk-regtest-mint-a`, `ppk-regtest-mint-b`, on the Docker network `ppk-regtest`. It does not touch the `ppk-mint*` containers.

## Images

Pulled by digest, so a changed tag cannot change what runs. The digest is the multi-platform index Docker Hub lists for the tag; checked on 2026-12-21.

| Image | Tag | Digest | Source |
|---|---|---|---|
| `bitcoin/bitcoin` | 32.1 (Bitcoin Core v32.1.0) | `sha256:4c7b3041e3be2f48ed8422d235067d583f5bc37d157682932a29fa4f437dfec8` | See below: **not** published by the Bitcoin Core project. |
| `lightninglabs/lnd` | v0.21.8-beta | `sha256:f17b2944b1b76396cccbe58feac469b6cefb5f407557ac77f0880f136fb935f9` | Lightning Labs' own Docker Hub organisation. Built from github.com/lightningnetwork/lnd. `lnd --version` reports `0.21.8-beta commit=v0.21.8-beta`. |
| `cashubtc/nutshell` | 0.22.1 | `sha256:05b536e0e3d6beee75417ece319a3f89a687d34cfb3cc12c6b19d253104b450e` | The Cashu project's organisation; the same image the FakeWallet test mints run. |

**About `bitcoin/bitcoin`.** The Bitcoin Core project publishes no Docker image. The image's own Docker Hub description says:
- it is "unofficial", "not endorsed or associated with the Bitcoin Core project";
- it is "aimed at testing environments";
- it is built by the CI in github.com/willcl-ark/bitcoin-core-docker. Will Clark is a Bitcoin Core contributor.
- the Debian-based tags, like the one used here, contain the release binaries from bitcoincore.org. The build checks their signatures against the guix.sigs repository with Bitcoin Core's own `verify_binaries.py`.

That is good enough for a private regtest chain with test money. It is not good enough for real money: there, build from source or verify the release yourself.

LND v0.22.0-beta came out on 2026-12-18. v0.21.8 is used instead, because Nutshell 0.22.1's LND backend was written against 0.21 (its code comments say so).

## Privacy

- **After the one-time pulls, nothing leaves the machine.** The pulls tell Docker Hub that this IP fetched these images.
- **bitcoind** runs with `-listen=0 -dnsseed=0 -fixedseeds=0`, so it neither looks for peers nor accepts them. Regtest has no public network anyway.
- **The LND nodes** only peer with each other, on the Docker network. Their P2P port is not published.
- **The published ports** (3350, 3351, 18081, 18082) are bound to 127.0.0.1.
- **The Docker network itself is not cut off from the internet.** Published ports do not work on an `--internal` network. Nothing in these containers has a reason to connect out, but that is a configuration fact, not something enforced.
- **Credentials:** the macaroons in `out/regtest/` give full control of the regtest nodes, which hold only regtest coins. The wallets are created with `--noseedbackup`: unencrypted, no seed. That is fine for regtest and never acceptable for real funds.

## What it proves

`test/regtest.test.ts` skips cleanly when the network is down.
1. **Value crosses between mints.**
   - A move of 120 sat from mint A to mint B is one melt at A, which pays B's invoice over the channel, then a mint at B. It took about 0.4 s.
   - B's wallet gains 120. The channel balance moves by exactly 120 at both nodes (`/v1/balance/channels`).
   - The move cost 1 sat: mint A's input fee. Lightning routing over one channel cost nothing, and the unused fee reserve came back as change.
   - The way back, from B to A, cost 0.
   - Top-ups are real payments, made by the other node.
2. **A payment refused by the network** gives the proofs back. The invoice was cancelled before payment, so LND fails it, the melt is UNPAID, and the balance is unchanged.
3. **A payment in flight survives a restart.**
   - The payee is an LND hold invoice, so the HTLC sits at the payee until it is settled or cancelled. `payInvoice` reports it pending after 3 s, with the proofs held aside and saved.
   - A new wallet process opens the saved state and still sees the pending payment. It stays usable: a top-up goes through meanwhile.
   - When the payee settles, `settlePending()` marks it paid. When the payee cancels, every held proof comes back.
   - **Cost found:** a wallet without deterministic secrets (NUT-13) cannot rebuild the change after a crash. In the test, a 30-sat payment held a 64-sat proof, and 34 sat of change was lost. Without a crash, the wallet applies the mint's late answer with its change. A wallet with NUT-13 secrets (the vault's 12-word wallet) could restore the change with NUT-09, but `settlePending()` does not do that yet.
4. **A key server's move that hangs.** The payee node is frozen with `docker pause` after mint B issued its invoice.
   - The purse keeps redeeming payments meanwhile.
   - A restart in the middle finds the move still in flight.
   - Once the node is unfrozen, `MintPurse.resumeMoves` (the key server's `settleMoves`, every 30 s) finishes it. The 30 sat is minted at B, and the fee equals a plain move's: the melt's change was restored from the NUT-13 counters recorded for it.

Real Lightning found two bugs FakeWallet could not:
- **A move held the purse's lock while waiting for the melt.** A payment stuck in flight would have blocked every redemption at that mint. Melts now run outside the lock, and the outcome is applied once, by the melt's answer or by `settleMoves()`.
- **The change of a melt still in flight was lost after a crash.** Later operations marked NUT-13 counters past the change outputs as saved, so the restore at start-up never looked at them. Moves now record the exact counter range of their change outputs (cashu-ts `onCountersReserved`) and restore only that range.

### Nothing else depends on FakeWallet

The existing channel and key-server tests run unchanged against mint A. A preload, `test/lib/regtest-payer.ts`, pays each mint quote from the other node:

```bash
npm run regtest:up
PPK_MINT=http://127.0.0.1:3350 NODE_OPTIONS="--import $PWD/test/lib/regtest-payer.ts" \
  node --import tsx --test --test-concurrency=1 test/channel.test.ts test/channel-checks.test.ts \
  test/channel-guard.test.ts test/persistence.test.ts test/spilman-mint.test.ts test/spilman-review.test.ts \
  test/spilman-close-blocking.test.ts test/spilman-rr-unsupported-mint.test.ts test/e2e.test.ts \
  test/locked.test.ts test/htlc.test.ts test/release.test.ts test/endowment.test.ts test/vault.test.ts \
  test/sites.test.ts test/market.test.ts
```

Result on 2026-12-21:
- 84 tests: 82 pass, 0 fail, 2 todo. The todos are the two known channel flaws (docs/CHANNELS.md), the same as on FakeWallet. In the first batch the HTLC test failed, because its child process lacked the payer (see below); it passed when rerun with `NODE_OPTIONS`.
- The msat channel variant still runs on the FakeWallet msat mint (:3340), because the regtest mints are sat only.
- The HTLC test starts its experiment in a child process. Use `NODE_OPTIONS`, as above, rather than a bare `--import`, so the child gets the payer too.
