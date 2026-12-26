/**
 * Review of 47e5479 (MAXREVIEW3.md): a creator pays for a backup ahead (src/tube/endowment.ts, endowBackup; src/lib/endowment.ts,
 * fundEndowment). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { newSecpKey } from '../src/lib/locked.ts';
import { fundEndowment } from '../src/lib/endowment.ts';
import { continueEndowment, endowBackup, planEndowment, type EndowmentDraft } from '../src/tube/endowment.ts';
import { Cleanup, noMint } from './reviewret-lib.ts';
import { front } from './maxreview3-lib.ts';
import { backedUp } from './maxreview6-lib.ts';

const sum = (xs: number[]) => xs.reduce((t, x) => t + x, 0);

describe('what a creator locks to pay three storage hosts for twelve periods', { skip: noMint, timeout: 150_000 }, () => {
  for (const [title, breaks] of [['is known to the hosts, or given back to be handed out again (control)', false], ['is known to the hosts, or given back to be handed out again, also when the line to one of them breaks', true]] as [string, boolean][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const b = await backedUp(clean, mint.url, 12, 0, (r) => (breaks && r.path.endsWith('/endow') ? (r.res.destroy(), 'handled') : undefined));
      const o = { wallet: b.wallet, descriptor: b.agent.descriptor, pieces: b.agent.report.pieces, auditors: [{ pubkey: newSecpKey().pk }], threshold: 1, periods: 12, periodSec: 3600, graceSec: 600, auditorFee: 0 };
      const plan = await planEndowment(o);
      const before = b.creator.balance;
      let said = '';
      const e = await endowBackup({ ...o, funder: b.creator }, plan).catch((x: Error) => ((said = `${x.message} (${(x.cause as { code?: string } | undefined)?.code ?? ''})`), undefined));
      const atHosts = sum((await Promise.all(b.hosts.map((h) => b.held(h)))).flat());
      t.diagnostic(`${plan.budget.locked} sat locked for 12 periods; the wallet had ${before} sat and has ${b.creator.balance}; the hosts know of payments worth ${atHosts} sat; endowBackup ${e ? `gave back all payments, and says who refused theirs: ${e.refused.length}` : `threw: ${said}`}`);
      assert.ok(e || atHosts >= plan.budget.locked, 'the only copy of the payments is in memory: one fetch that fails (or the end of the program) before all are handed out, and the rest is locked for good to hosts that do not know of it');
    });

  for (const [title, ends] of [
    ['reaches a host that was away, from the draft that was kept', 'never'],
    ['is locked once, also when the program ends between the mint’s answer and the next write', 'after the swap'],
  ] as [string, string][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      let away = true;
      const b = await backedUp(clean, mint.url, 12, 0, (r) => (away && r.path.endsWith('/endow') ? (r.res.destroy(), 'handled') : undefined));
      const o = { wallet: b.wallet, descriptor: b.agent.descriptor, pieces: b.agent.report.pieces, auditors: [{ pubkey: newSecpKey().pk }], threshold: 1, periods: 12, periodSec: 3600, graceSec: 600, auditorFee: 0 };
      const plan = await planEndowment(o);
      const before = b.creator.balance;
      let kept = '';
      const save = async (d: EndowmentDraft | undefined) => {
        if (ends === 'after the swap' && kept) throw new Error('the program ends here');
        kept = d ? JSON.stringify(d) : '';
      };
      const first = await endowBackup({ ...o, funder: b.creator, save }, plan).catch((e: Error) => e.message);
      if (typeof first === 'string') assert.equal(first, 'the program ends here', 'control');
      else assert.ok(first.refused.length > 0, 'control: a host did not take its payments');
      away = false;
      const draft = JSON.parse(kept) as EndowmentDraft;
      const e = await continueEndowment({ funder: b.creator, wallet: b.wallet, save: async (d) => void (kept = d ? JSON.stringify(d) : '') }, draft);
      const atHosts = sum((await Promise.all(b.hosts.map((h) => b.held(h)))).flat());
      t.diagnostic(`${plan.budget.locked} sat locked; the wallet had ${before} and has ${b.creator.balance}; the hosts know of ${atHosts} sat; refused: ${e.refused.length}`);
      assert.deepEqual([atHosts, e.refused.length], [plan.budget.locked, 0]);
      assert.ok(before - b.creator.balance <= plan.budget.locked + 5, 'it paid once');
    });

  for (const [title, refused] of [['is not lost when it takes several swaps (control)', false], ['is not lost when it takes several swaps and the mint turns the second away', true]] as [string, boolean][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const b = await backedUp(clean, mint.url, 12, 0);
      const plan = await planEndowment({ wallet: b.wallet, descriptor: b.agent.descriptor, pieces: b.agent.report.pieces, auditors: [{ pubkey: newSecpKey().pk }], threshold: 1, periods: 12, periodSec: 3600, graceSec: 600, auditorFee: 0 });
      let swaps = 0;
      if (refused) mint.instead = (path) => (path === '/v1/swap' && ++swaps === 2 ? [429, '{"detail":"Rate limit exceeded."}'] : undefined);
      const before = b.creator.balance;
      // (500 outputs a swap unless told otherwise; 40 here, so that it takes a few.)
      const slots = await fundEndowment(b.creator, b.wallet, plan.terms, plan.specs, 40).catch((e: Error) => e);
      const gone = before - b.creator.balance;
      t.diagnostic(`${plan.budget.locked} sat to lock; ${slots instanceof Error ? `failed: ${slots.message}` : `${slots.length} payments made`}; the wallet had ${before} sat and has ${b.creator.balance}`);
      assert.ok(!(slots instanceof Error) || gone <= 5, 'what the earlier swaps locked is thrown away with the error');
    });
});
