/**
 * Review of the fixes in 4503fd2 (MAXREVIEW2.md): what is left of M9 of MAXREVIEW.md (src/tube/retainer.ts). Says what
 * should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Cleanup, hostile, noMint, now, offer, setup } from './reviewret-lib.ts';

describe('capacity that no viewer used', { skip: noMint, timeout: 60_000 }, () => {
  /** On which days the agent, which looks now and then for 130 days, buys from its one seeder; `away`: its offer lapses for some days. */
  const bought = async (t: { after(f: () => Promise<void>): void }, away: boolean) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const m = await hostile(c.video, { price: 1 });
    clean.add(m.close);
    const agent = await c.agent({ firstSegments: 10, days: 7, testEverySec: 3600 }, { sats: 400 });
    const real = Date.now;
    const days: number[] = [];
    try {
      for (const day of [0, 1, 8, 9, 12, 15, 21, 50, 80, 95, 100, 105, 110, 120, 130]) {
        Date.now = () => real() + day * 86_400_000;
        if (!(away && day >= 9 && day < 20)) await c.pool.publish(offer(m.sk, c.video, m.url, { price: 1, expires: now() + 2 * 86_400 - 60 }));
        for (let i = 0; i < 2; i++) await agent.tick();
        while (days.length < m.orders.length) days.push(day);
      }
    } finally {
      Date.now = real;
    }
    return days;
  };
  it('is bought once more after 90 days (docs/RETAINERS.md), also from a seeder that was there all the time', async (t) => {
    const [control, always] = [await bought(t, true), await bought(t, false)];
    t.diagnostic(`bought on day ${control.join(' and ')} from a seeder that was away from day 9 to 20; on day ${always.join(' and ')} from one that was never away`);
    assert.ok(control.some((d) => d > 90), 'control');
    assert.ok(always.some((d) => d > 90), 'never: it stays on the books as retained and idle, which rules out a purchase (src/tube/retainer.ts, `r && idle(s)`), and from day 90 it takes up a place again');
  });

  /** One place. A seeder that is there from day 0 and is used by nobody, and a second one from `day` on: when does the second get bought? */
  const second = async (t: { after(f: () => Promise<void>): void }, day: number) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const [a, b] = [await hostile(c.video, { price: 1 }), await hostile(c.video, { price: 1 })];
    clean.add(a.close);
    clean.add(b.close);
    const agent = await c.agent({ maxSeeders: 1, firstSegments: 10, days: 7, testEverySec: 3600 }, { sats: 400 });
    const real = Date.now;
    try {
      // (The video finds its viewers when the second seeder comes: that one would be used.)
      for (const d of [0, 1, 7, 8, 9, 15, 22, 30, 40, 50, 60, 70, 80, 90, 95, 98, 99, 100, 101, 105, 115, 130, 160, 200]) {
        Date.now = () => real() + d * 86_400_000;
        await c.pool.publish(offer(a.sk, c.video, a.url, { price: 1, expires: now() + 40 * 86_400 }));
        if (d >= day) await c.pool.publish(offer(b.sk, c.video, b.url, { price: 1, expires: now() + 40 * 86_400 }));
        for (let i = 0; i < 2; i++) await agent.tick();
        if (b.orders.length) return d;
      }
    } finally {
      Date.now = real;
    }
    return undefined;
  };
  it('leaves its place to another seeder, also after 90 days', async (t) => {
    const [early, late] = [await second(t, 40), await second(t, 98)];
    t.diagnostic(`one place, first seeder unused since day 7; a second one that comes on day 40 is bought on day ${early ?? '(never)'}, one that comes on day 98 on day ${late ?? '(never, until day 200)'}`);
    assert.ok(early !== undefined, 'control');
    assert.ok(late !== undefined, 'from day 97 on the unused one holds the place again, and nothing is bought from it either');
  });
});
