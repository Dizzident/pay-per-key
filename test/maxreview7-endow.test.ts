/**
 * Review of fb47c68 (MAXREVIEW3.md): an endowment whose funding is cut off (src/lib/endowment.ts, fundEndowment;
 * src/tube/endowment.ts, continueEndowment). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { newSecpKey } from '../src/lib/locked.ts';
import { continueEndowment, endowBackup, planEndowment, type EndowmentDraft } from '../src/tube/endowment.ts';
import { Cleanup, noMint, sleep } from './reviewret-lib.ts';
import { FROM_A_PROXY } from './maxreview3-lib.ts';
import { backedUp, rotatingMint } from './maxreview6-lib.ts';

const sum = (xs: number[]) => xs.reduce((t, x) => t + x, 0);

describe('a creator who pays three storage hosts ahead pays once, and the hosts know of all of it', { skip: noMint, timeout: 90_000 }, () => {
  it('(control)', (t) => run(t, {}));
  it('also when the mint’s answer to the swap is lost, and the line stays bad for ten seconds', (t) => run(t, { badFor: 10_000 }));
  it('also when the program ends right after the swap, and is started again', (t) => run(t, { ends: 'after' }));
  it('also when the program ends before the swap, and the mint has changed its keyset when it is started again', (t) => run(t, { ends: 'before', rotates: true }));
  it('also when the mint has changed its keyset since the program was started', (t) => run(t, { rotates: true }));

  async function run(t: import('node:test').TestContext, o: { badFor?: number; ends?: 'before' | 'after'; rotates?: boolean }) {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await rotatingMint();
    clean.add(mint.close);
    const b = await backedUp(clean, mint.url, 12, 0);
    const terms = { wallet: b.wallet, descriptor: b.agent.descriptor, pieces: b.agent.report.pieces, auditors: [{ pubkey: newSecpKey().pk }], threshold: 1, periods: 12, periodSec: 3600, graceSec: 600, auditorFee: 0 };
    const plan = await planEndowment(terms);
    const before = b.creator.balance;
    const drafts: string[] = [];
    const log: string[] = [];
    const keep = { log: (m: string) => void log.push(m), save: async (d: EndowmentDraft | undefined) => void drafts.push(d ? JSON.stringify(d) : 'dropped') };
    let e: Awaited<ReturnType<typeof endowBackup>> | undefined;
    let said = '';
    if (o.rotates && !o.ends) mint.rotated = true;
    if (o.badFor) {
      let until = 0;
      mint.instead = (path) => (path !== '/v1/swap' && until < Date.now() ? undefined : until > Date.now() ? [503, FROM_A_PROXY] : undefined);
      // (The first swap is carried out, and nothing more is heard for a while.)
      mint.answered = (path, status) => (path === '/v1/swap' && status === 200 && !until ? ((until = Date.now() + o.badFor!), [503, FROM_A_PROXY]) : undefined);
    }
    if (o.ends === 'before') {
      // The draft is written, and the swap never sent.
      const stop = { ...b.creator, sendToOutputs: () => Promise.reject(new Error('the program ends here')) } as unknown as typeof b.creator;
      await endowBackup({ ...terms, ...keep, funder: stop }, plan).catch(() => undefined);
    } else e = await endowBackup({ ...terms, ...keep, funder: b.creator }, plan).catch((x: Error) => ((said = x.message), undefined));
    if (o.ends) {
      if (o.rotates) mint.rotated = true;
      // Started again with what was written first.
      e = await continueEndowment({ funder: b.creator, wallet: b.wallet, ...keep }, JSON.parse(drafts[0]!) as EndowmentDraft).catch((x: Error) => ((said = x.message), undefined));
    }
    for (let i = 0; i < 20 && b.creator.balance < before - plan.budget.locked - 5; i++) await sleep(250);
    const atHosts = sum((await Promise.all(b.hosts.map((h) => b.held(h)))).flat());
    const paid = before - b.creator.balance;
    t.diagnostic(`${plan.budget.locked} sat to lock; the hosts know of ${atHosts}; the wallet is ${paid} sat poorer; ${e ? `refused by ${e.refused.length}` : `threw: ${said}`}; drafts written: ${drafts.map((d) => (d === 'dropped' ? d : `${(JSON.parse(d) as EndowmentDraft).funding?.proofs.filter(Boolean).length ?? 0} locked`)).join(', ')}; ${log.at(-1) ?? ''}`);
    assert.equal(atHosts, plan.budget.locked);
    assert.ok(paid <= plan.budget.locked + 5, 'it paid more than once, or its change is not back');
  }
});
