# Plan: what moves to IndexedDB (after the merge)

Status: planned, not started. B4 (test/audit-round4.test.ts) is the acceptance test and is a todo until this lands. Details of the design: docs/AUDIT-2026-12-22.md, "Round 5 check", and the lead's round 5 thread.

Why: Web Locks are the browser's, shared by every renderer, but each renderer reads its own copy of localStorage, which other renderers' writes reach only later (R1). A decision made under a lock from that copy can be stale. The 1 s wait (`lateWrites`) narrows the window without closing it; B4 shows it failing under a 3 MB writer. An IndexedDB readwrite transaction reads what is committed, in every renderer.

## Wallet (viewer-wallet.ts, channel-payer.ts)

- Operation records (`o:`) are written to both stores. IndexedDB decides every "is this record still there?", under the operation's lock. The localStorage record stays, for the ordered stream (item 6), the audit tests, and the set-aside at load.
- `beginOp`: IndexedDB put, then the localStorage record and room (the quota check). Finishing: the localStorage writes, then the IndexedDB delete, then the lock goes.
- Channels' unstored marks: the same.
- New: `src/lib/op-log.ts` (an `OpLog` interface and an in-memory one), `src/web/idb-op-log.ts`, with a fallback to today's path. About 250 lines in src, 200 in tests. `test/renderers.ts` models IndexedDB as one log shared at once by all tabs.

## Vault (src/web/vault/vault.ts), added in round 6

1. **NUT-13 counters across renderers.** `kvCounters` reads and writes localStorage. Two vault windows in separate renderers (a site's popup and a vault tab, or two sites' popups) can reserve the same counters from their own copies. With 1867607 the second request now fails cleanly: 11003, not carried out, nothing taken. A retry from the same stale copy can meet the same counters again, though, and an identical request gets the mint's cached answer, so both windows hold the same proofs.
   - Fix: an IndexedDB `CounterSource`, with `reserve` reading and writing the counter in one readwrite transaction (it is already async).
   - Migration: the localStorage counter is the floor.
   - Within one renderer there is no race. cashu-ts 4.15 calls `reserve` once per prepare (`reserveFor`), and `kvCounters.reserve` has no await between its read and its write. The manual-counter paths (`reserveAt`, `advanceToAtLeast` with counter > 0) are never used by the app. `restoreFromSeed` only raises the counter.
2. **Allowances across renderers.** `withinAllowance` and `record` read and write localStorage. 09e2405 fixes the race within one popup; two popups in separate renderers can still both read the old "used today".
   - Fix: check and count in one IndexedDB readwrite transaction, and give back in another on a failed withdrawal.
   - Requests from one popup are then serialized by IndexedDB itself.
3. **First-run words.** `if (!words) setItem(newMnemonic())`: two vault windows opened for the first time at once each make words, and the last write wins. The other window's proofs then come from words the vault no longer shows.
   - Fix: create the words with an IndexedDB `add`, which fails if words are already there; then read back the words that won.
   - Migration: words already in localStorage are added the same way.
   - "Restore from words" replaces them in one transaction, with the counters.

Estimate for the vault part: about 100 lines in src, and a Brave test of two vault windows in separate renderers for each item (about 120 lines), using audit-round5's vault harness.
