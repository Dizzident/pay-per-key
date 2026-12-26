/**
 * Review of 47e5479 (MAXREVIEW3.md): auditors move the payments for a lost piece to another host, one swap for each period
 * (src/tube/endowment.ts, replace). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Cleanup, noMint } from './reviewret-lib.ts';
import { front, nutshellLimit } from './maxreview3-lib.ts';
import { endowed } from './maxreview6-lib.ts';

describe('three auditors of a backup, one of whose hosts has lost its piece, move all payments for it to another host', { skip: noMint, timeout: 120_000 }, () => {
  it('(control: 3 periods)', (t) => run(t, 3));
  it('(control: 24 periods)', (t) => run(t, 24));
  it('also when that host does not answer just when it is told of them', (t) => run(t, 3, { hostAway: true }));
  it('also when the mint turns one of the moves away', (t) => run(t, 3, { refused: 2 }));
  it('also when there are 24 periods, and the mint has the limits Nutshell comes with', (t) => run(t, 24, { limited: true }));

  async function run(t: import('node:test').TestContext, periods: number, o: { hostAway?: boolean; refused?: number; limited?: boolean } = {}) {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    let away = !!o.hostAway;
    const b = await endowed(clean, mint.url, periods, (r) => (away && r.path.endsWith('/endow') ? ((away = false), { status: 503, body: 'starting' }) : undefined));
    let swaps = 0;
    let turnedAway = 0;
    if (o.refused) mint.instead = (path) => (path === '/v1/swap' && ++swaps === o.refused ? (turnedAway++, [429, '{"detail":"Rate limit exceeded."}']) : undefined);
    if (o.limited) nutshellLimit(mint);
    await b.lose();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    for (let i = 0; i < 6; i++) {
      await b.round();
      t.mock.timers.tick(100_000); // (the mint's limit is over)
    }
    t.mock.timers.reset();
    const { moved, hasPiece, held } = await b.now();
    t.diagnostic(`${periods} periods; after six rounds, 100 s apart, the piece counts as moved: ${moved}; the new host has it: ${hasPiece}, and knows of ${held} payments; told ${b.seen.handed} times; ${b.log.filter((m) => /repair|refused|did not take/.test(m)).at(-1) ?? ''}`);
    assert.ok(moved && hasPiece, 'control: the piece is at the new host');
    assert.equal(held, periods, 'the new host is told of its payments once, after the last move, and not at all if one of the moves fails; the next check finds the piece in order, so nobody comes back to it: what was moved is locked to a host that does not know of it, what was not stays with the host that lost the piece');
  }
});
