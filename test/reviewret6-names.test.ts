/**
 * REVIEWRET5.md, "After the merge", W10: names cost nothing, and so all that
 * have delivered nothing yet share half of the day's budget. A name that
 * takes tickets and gives nothing has those tickets to show. The first test
 * fails on 794d994; the second holds there too, and is there to keep the cure
 * honest. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ownTicket, ticketHeader, ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { NO_CAPACITY } from '../src/tube/capacity.ts';
import { DEFAULT_POLICY } from '../src/tube/retainer.ts';
import { Cleanup, hostile, makeVideo, noMint, now, offer, setup } from './reviewret-lib.ts';

const [DAY, MINUTE] = [86_400, 60];

/** `seeders` offer a video, with the policy as it is by default. `perDay` viewers a day want ten segments each, from one on the list, and leave it after three failures. */
async function days(o: { seeders: number; honest: boolean; days: number; perDay: number }) {
  const clean = new Cleanup();
  const real = Date.now;
  let ahead = 0;
  Date.now = () => real() + ahead;
  clean.add(() => void (Date.now = real));
  try {
    const c = await setup(clean, { video: makeVideo({ price: 4, segments: 40, bytes: 200 }) });
    const all: Awaited<ReturnType<typeof hostile>>[] = [];
    for (let i = 0; i < o.seeders; i++) {
      const m: Awaited<ReturnType<typeof hostile>> = await hostile(c.video, {
        first: (req, res) => {
          const ticket = req.headers['x-ppk-ticket'];
          if (ticket && m.got.length >= m.orders.reduce((n, x) => n + x.segments, 0)) return res.writeHead(409).end(NO_CAPACITY), true;
          if (ticket && !o.honest) return m.got.push(String(ticket)), res.writeHead(502).end(), true;
          return req.url === '/capacity' && req.method === 'GET' && (res.writeHead(200).end('{}'), true);
        },
      });
      clean.add(m.close);
      all.push(m);
      for (let n = 0; n < 5 && ![...(await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 90 * DAY }))).values()].every((r) => r.ok); n++);
    }
    const agent = await c.agent(DEFAULT_POLICY, { sats: DEFAULT_POLICY.budgetPerDay * (o.days + 1) });
    const id = c.video.manifest.contentId;
    const sk = ticketSecret(c.lockSk, id);
    const spent: number[] = [];
    let [before, served] = [agent.wallet.balance, 0];
    for (let i = 1; i <= o.days * 288; i++) {
      ahead += 5 * MINUTE * 1000;
      await agent.tick();
      for (let n = o.perDay / 288; n > 0; n--) {
        if (Math.random() >= n) continue;
        const on = all.filter((m) => (agent.state(id)?.sellers[m.pubkey]?.retained?.left ?? 0) > 0);
        const m = on[Math.floor(Math.random() * on.length)];
        for (let k = 0, bad = 0; m && k < 10 && bad < 3; k++) {
          const r = await fetch(`${m.url}/${c.video.manifest.segments[k]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(sk, { creator: c.creator, seller: m.pubkey }), ticketPublic(sk), c.creator) } });
          void r.body?.cancel();
          if (r.status === 200) served++, (bad = 0);
          else bad++;
        }
      }
      if (i % 288 === 0) spent.push(before - agent.wallet.balance), (before = agent.wallet.balance);
    }
    return { spent, served, names: all.filter((m) => m.orders.length).length };
  } finally {
    await clean.run();
  }
}

describe('new names, with the policy as it is by default', { skip: noMint, timeout: 600_000 }, () => {
  it('get no more than the half of the budget that new names share, if all they do is take tickets', async (t) => {
    const r = await days({ seeders: 20, honest: false, days: 3, perDay: 400 });
    t.diagnostic(`${r.names} names were paid; ${r.spent.join(', ')} sat a day, of ${DEFAULT_POLICY.budgetPerDay}`);
    assert.equal(r.served, 0, 'control: they give nothing');
    assert.ok(r.names >= 2, 'control: names are paid');
    // (Half, and one first purchase, for which there is always enough.)
    assert.ok(Math.max(...r.spent) <= DEFAULT_POLICY.budgetPerDay / 2 + DEFAULT_POLICY.firstSegments + 2, `they got ${r.spent.join(', ')} sat a day`);
  });

  it('are not held to it for long if they serve', async (t) => {
    const r = await days({ seeders: 1, honest: true, days: 4, perDay: 400 });
    t.diagnostic(`${r.served} segments served; ${r.spent.join(', ')} sat a day, of ${DEFAULT_POLICY.budgetPerDay}`);
    // (Viewers want far more than the budget buys.)
    assert.ok(r.spent.slice(1).every((x) => x > 0.75 * DEFAULT_POLICY.budgetPerDay), `it got ${r.spent.join(', ')} sat a day`);
  });
});
