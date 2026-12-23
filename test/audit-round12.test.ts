/**
 * Audit 2026-12-22, check of round 12 (r11 at 42c7215):
 * docs/AUDIT-2026-12-22.md, "Round 12 check (42c7215)".
 *
 * THIS TEST FAILS ON PURPOSE on 42c7215: it states what should hold and
 * shows, in its failure message, what happens instead. It changes nothing
 * in src/. It passes on 68002a9 (round 11): round 12's.
 *
 * - I1 (minor, C1's class: a balance shown that is not there): H1's fix
 *   leaves what records set aside in `held` through "Restore from words",
 *   whatever the scan finds. That is right for proofs the mint shows
 *   unspent (H1). It is not right for proofs the other device (the same
 *   12 words) has restored and spent meanwhile: the scan finds them signed
 *   and spent, they stay held, and once there is room they are written.
 *   The wallet then lists 40 sat the mint shows spent, and only a later
 *   restore, once their record is gone, drops them. On 68002a9 the
 *   restore took them out of `held` (as it did H1's unspent ones), and the
 *   save ended the top-up with nothing to write: for spent proofs, the
 *   right outcome. Without a restore, every round writes them (spent) once
 *   there is room; round 12 takes away the clean-up the restore did.
 *   (`proofs` is not affected: sync() removes another tab's recorded inputs
 *   at every step, and this tab's own records' proofs are never in it.)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Proof } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { kvCounters, newMnemonic, restoreFromSeed, seedOptions } from '../src/lib/seed-wallet.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

const kv = () => {
  const m = new Map<string, string>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v) };
};
const proofsOf = (w: ViewerWallet) => (w as unknown as { proofs: Proof[] }).proofs;
const heldOf = (w: ViewerWallet) => (w as unknown as { held: Proof[] }).held;
const spentIn = async (w: ViewerWallet, ps: Proof[]) => {
  if (!ps.length) return 0;
  const st = await w.wallet.checkProofsStates(ps);
  return ps.filter((_, i) => st[i]?.state === 'SPENT').reduce((t, p) => t + p.amount.toNumber(), 0);
};

describe('audit: round 12 check, "Restore from words" with storage full and the other device (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('I1: a top-up held in the tab, spent by the other device meanwhile: after "Restore from words" the wallet lists nothing spent', { timeout: 60_000, todo: "C1's class, with storage full: a balance shown that is not there, nothing lost (marked todo by team-lead at the merge, with F3 and H2; the auditor's fix is in docs/AUDIT-2026-12-22.md, round 12 check)" }, async () => {
    const words = newMnemonic();
    const counters = kvCounters(kv(), 'vault:counter:');
    const q = new Quota();
    const store = q.store();
    const w = await ViewerWallet.open(MINT, { store, walletOptions: seedOptions(words, counters) });
    await w.topUp(30);
    // Room for the record, not for the proofs: 40 held in the tab (H1).
    q.full(1500);
    await w.topUp(40);
    const held = w.unsavedBalance;
    // The other device (the same words) restores from them and gives everything it finds to a site, which redeems it.
    const theirs = kvCounters(kv(), 'vault:counter:');
    const other = await ViewerWallet.open(MINT, { store: new Quota().store(), walletOptions: seedOptions(words, theirs) });
    await other.add(await restoreFromSeed(other.wallet, theirs, 'sat'));
    const site = await ViewerWallet.open(MINT, { store: new Quota().store() });
    const redeemed = await site.receive(await other.withdraw());
    // This device: "Restore from words" (the vault, on the wallet it has); then there is room; then the next load.
    const found = await w.restoreFromWords(counters);
    const after = { balance: w.balance, held: w.unsavedBalance, spent: await spentIn(w, [...proofsOf(w), ...heldOf(w)]) };
    q.limit = Infinity;
    await w.saveUnsaved();
    w.pageGone();
    const next = await ViewerWallet.open(MINT, { store, walletOptions: seedOptions(words, counters) });
    const back = await next.takeBackInterrupted();
    const spent = await spentIn(next, proofsOf(next));
    assert.deepEqual(
      { spentListed: spent, balance: next.balance },
      { spentListed: 0, balance: 0 },
      `${held} held in the tab (storage full); the other device restored and gave a site everything (it redeemed ${redeemed}). "Restore from words" found ${found}; after it ${after.held} were still held, ${after.spent} of what this wallet held spent at the mint. Once there was room, a load holds ${next.balance} ("Take it back" returned ${back}), ${spent} of it spent`,
    );
  });
});
