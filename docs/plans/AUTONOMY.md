# Working without waiting: standing decisions

This file is for the lead and every agent working on pay-per-key. When a question comes up, answer it from this page and keep going. Stop and ask the user only for the items under "Ask the user". Written 2026-12-22 from the user's stated rules; the user can change any of it.

## The rules every answer follows

1. **Privacy comes first.** When privacy conflicts with scale, performance, cost or convenience, privacy wins.
2. **Defaults are the most private option.** A default may change only to one shown, by `test/linkability.test.ts`, to link nothing more than the current default. Today's default payment mode is `online`.
3. **Opt-in options may cost privacy** if their label says plainly what they link and who can see it. They are off by default. A setting that only some viewers turn on must not set those viewers apart when they aren't using it. If it does, say so in the label.
4. **No option a viewer picks may make their traffic look different** from other viewers' (for example their own channel size or price step) unless that is the option's stated purpose.
5. **Prove problems before fixing them.** Write a test that fails on the current code first, then the fix. Measure before choosing between options, and put the numbers in the docs.
6. **Use standard parts** (Cashu NUTs, Nostr NIPs, RFC 9458 OHTTP, existing libraries), not hand-rolled cryptography.
7. **No Tor or onion services**, anywhere.
8. **Test mints and regtest only.** No real money, no mainnet.
9. **Money follows the agreement made at the start.** Shares fixed when a payment or channel opens (creator, site commission, seeders) also apply to money that moves later (given-away leftovers, refunds, closes).
10. **Be honest in the docs.** GAPS.md, CHANNELS.md and PERFORMANCE.md say what is measured, what is assumed and what is still open.

## Decide without asking

- How to build something already agreed: code structure, tests, refactors, names, doc wording.
- Bug fixes, flaky tests, and broken scripts or tools found along the way.
- Departing from a brief when following it literally would link more, lose money, or not work. Do the safer thing, write down why in the commit and the docs, and report it.
- Performance and scaling changes that link nothing more (checked by the linkability test).
- Starting and stopping your own processes and test containers. Stop only what you started. Stop the demo with SIGTERM to its inner `tsx` node process, not the npm wrapper, or its relay and gateway are left running.
- Merging into `main` and pushing to the private repo, once `npm run check` (with `PPK_REGTEST_DIR`), `test/linkability.test.ts` twice, and every browser check on a freshly restarted demo all pass.
- Reading upstream issues and pull requests (cashubtc/nuts #296 and #463) and drafting replies. Drafts go to the user and are never posted without approval.

## Ask the user (stop that item, carry on with others)

- Changing any default that affects privacy, above all the default payment mode.
- Anything outside this machine and the private repo: GitHub comments, issues or pull requests, publishing the draft specs, making the repo public, contacting anyone.
- Real money, mainnet, a mint that isn't a test mint, creating accounts, buying anything.
- Who gets money, and how much, in cases rule 9 doesn't settle: new fees, new parties, changing what viewers pay.
- Deleting work someone else made, force-pushing, or rewriting `main`'s history.
- New major work beyond the queue below.

When you must ask, write the question in the report with your recommendation and the evidence for it, so the user can answer in one word. Keep working on whatever isn't blocked by it.

## Queue (in order; the lead hands these out)

1. **Task 9** (nutxx, in progress): site commission on given-away money; an opt-in check that a give-away arrived; a more reliable give-away if that links nothing.
2. **Amounts and denominations** (review items 4 and 5 in CHANNELS.md): model them in `test/linkability.test.ts` (fail first), then reduce what they reveal. For example, fixed-size channel funding, and change split so it can't be followed from one funding to the next. Report what remains.
3. **An independent re-review** of channel mode after 1 and 2, by an agent that didn't write the code (like linkreview), against rule 2. Its result goes to the user. Only the user decides whether payment channels become the default.
4. **Watch upstream** (#296, #463) at each check-in. Summarise replies for the user and draft answers; post nothing.
