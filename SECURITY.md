# Security

**pay-per-key is not secure. It is a demonstration, pending completion.** No version is supported for real use.

- Use it with test mints and test money only, on your own machine.
- Where the docs say something "cannot" happen or is "private", they describe the design, and what our own tests check. No human auditor has confirmed any of it.
- Known problems: [docs/GAPS.md](docs/GAPS.md), and "Still open" in [docs/REVIEW-55-2026-12-25.md](docs/REVIEW-55-2026-12-25.md).

## What must happen before that changes

- A security audit by people, of the whole project, with what it finds fixed.
- The open items in the documents above, settled or accepted knowingly.
- Fixes to the two known flaws in the draft payment-channel standard it builds on ([docs/CHANNELS.md](docs/CHANNELS.md)).
- Trials on real mints with small amounts, by people who know they may lose them.

## Reporting a problem

Open an issue on GitHub. Nobody should be running this with anything to lose, so flaws in it can be discussed in the open. If yours also affects software that others use for real (a mint, a wallet, a library), tell its authors privately first.
