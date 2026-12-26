/**
 * Review of retainers (docs/RETAINERS.md): the creator's agent: what a seeder, or anyone who posts an
 * offer, can do to its money, its list and itself. Each test says what should
 * hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ownTicket, ticketHeader, ticketPublic } from '../src/lib/tickets.ts';
import { attachOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient, defaultGateway, fetchGatewayPins, pinTags } from '../src/lib/ohttp.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { KIND, RelayPool } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { parseRetainerList } from '../src/tube/retainer-events.ts';
import { Cleanup, bodyOf, challenge, hostile, host, listen, makeVideo, newSk, noMint, now, offer, seeder, setup, sleep, until, wallet } from './reviewret-lib.ts';

type Ctx = Awaited<ReturnType<typeof setup>>;
const listed = async (c: Ctx, pool: RelayPool = c.pool) =>
  ((await pool.query([{ kinds: [KIND.retainers], authors: [c.creator], '#d': [c.video.manifest.contentId] }])).events.map((e) => parseRetainerList(e))[0]?.retained ?? []).map((r) => r.seller);
/** An honest seeder that holds the video. */
async function honest(c: Ctx, clean: Cleanup, o: Parameters<typeof seeder>[2] = {}) {
  const free = await host([c.video]);
  clean.add(free.close);
  const s = await seeder(c.root, c.pool, o);
  clean.add(() => s.close());
  await s.seed(c.video.manifestSha256, [free.url]);
  return s;
}
const junkTicket = (n: number) => ({ nonce: randomBytes(32).toString('hex'), sig: randomBytes(48).toString('hex'), n });

describe('the agent’s money', { skip: noMint, timeout: 300_000 }, () => {
  it('a seeder that shows made-up tickets is not paid again and again: at most one purchase is lost (the default policy)', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean, { video: makeVideo({ price: 4 }) });
    let sold = 0;
    const m = await hostile(c.video, { price: 2, tickets: (after) => (after < sold ? Array.from({ length: sold - after }, (_, i) => junkTicket(after + i + 1)) : []) });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { price: 2 }));
    // The defaults, but for the times: the tests come at once.
    const agent = await c.agent({ budgetPerDay: 200, maxSeeders: 3, maxPrice: 2, firstSegments: 20, maxSegments: 2000, minTests: 3, minDelivered: 10 }, { sats: 400 });
    for (let i = 0; i < 14; i++) {
      sold = m.orders.reduce((x, o) => x + o.segments, 0); // it says all of it is used
      await agent.tick();
    }
    const s = agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
    t.diagnostic(`${m.orders.length} purchases (${m.orders.map((o) => o.segments * o.price).join(' + ')} sat), ${s.delivered} segments delivered to viewers; spent today: ${agent.spentToday()} of 200`);
    assert.equal(s.delivered, 0, 'control: not one ticket was good');
    assert.equal(m.orders.length, 1, 'RETAINERS.md, Limits: "at most one purchase, which starts small and grows only with use"');
  });

  it('an offer that names another seeder’s address does not get the creator’s money thrown away', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const h = await honest(c, clean);
    // Three offers by a stranger with new keys and the honest seeder's address. (It runs no server and pays nothing.)
    for (let i = 0; i < 3; i++) await c.pool.publish(offer(newSk(), c.video, h.url, { name: `F${i}` }));
    const agent = await c.agent({ maxSeeders: 4 });
    const before = agent.wallet.balance;
    for (let i = 0; i < 4; i++) await agent.tick();
    const lost = c.log.filter((x) => / lost$/.test(x));
    t.diagnostic(`wallet ${before} → ${agent.wallet.balance}; ${lost.join('; ')}`);
    assert.deepEqual(lost, [], 'the honest seeder took the money and signed for it; the agent wanted another signature, and forgot the purchase');
  });

  it('is within the budget, also when many seeders are tested at once', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean, { video: makeVideo({ price: 4 }) });
    const m = await hostile(c.video, { price: 2, first: (req, res) => (typeof req.headers['x-cashu'] === 'string' ? (res.writeHead(200).end('junk'), void purse.receive(req.headers['x-cashu']).catch(() => undefined), true) : false) });
    const purse = await wallet(0);
    clean.add(m.close);
    for (let i = 0; i < 12; i++) await c.pool.publish(offer(newSk(), c.video, m.url, { price: 2 }));
    const agent = await c.agent({ budgetPerDay: 10 });
    await agent.tick();
    t.diagnostic(`a budget of 10 sat a day: ${agent.spentToday()} spent in the first round, ${200 - agent.wallet.balance} gone from the wallet`);
    assert.ok(agent.spentToday() <= 10, `${agent.spentToday()} sat spent of 10`);
  });

  it('is counted in full: refused orders cost the mint’s fees each time, and the budget does not see them', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const m = await hostile(c.video, { first: (req, res) => (req.url === '/capacity' ? (res.writeHead(409).end('{"error":"no"}'), true) : false) });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const w = await wallet(200);
    // (One test, then none, so that only the orders cost anything. By default a refused order is made again after 10 minutes.)
    const agent = await c.agent({ budgetPerDay: 200, firstSegments: 20, restSec: 0, testEverySec: 1e9 }, { wallet: w });
    await agent.tick();
    const [w0, s0, n0] = [w.balance, agent.spentToday(), c.log.length];
    for (let i = 0; i < 20; i++) await agent.tick();
    const [gone, counted, orders] = [w0 - w.balance, agent.spentToday() - s0, c.log.length - n0];
    t.diagnostic(`${orders} refused orders: ${gone} sat gone from the wallet, ${counted} counted against the budget`);
    assert.ok(orders >= 15, 'control: it kept ordering');
    assert.ok(gone <= counted, `${gone} sat gone, ${counted} counted`);
  });

  it('is not earned by a seeder that buys its own tickets', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean, { video: makeVideo({ price: 2 }) }); // (a key costs 2 sat a segment, as much as the seeder asks)
    const shown: ReturnType<typeof ownTicket>[] = [];
    const own: ReturnType<typeof ownTicket>[] = []; // each stands for a key it bought from the creator, for 2 sat
    const m = await hostile(c.video, { price: 2, tickets: (after) => (shown.push(...[...m.got.map((x) => ({ nonce: x.split('.')[0]!, sig: x.split('.')[1]! })), ...own].filter((x) => !shown.some((y) => y.nonce === x.nonce))), shown).slice(after).map((x, i) => ({ ...x, n: after + i + 1 })) });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { price: 2 }));
    const agent = await c.agent({ budgetPerDay: 1000, firstSegments: 20, maxSegments: 2000, minTests: 3, minDelivered: 10, testEverySec: 1e-6 }, { sats: 1200 }); // the default policy's prices and sizes
    for (let i = 0; i < 12; i++) {
      await agent.tick();
      const sold = m.orders.reduce((x, o) => x + o.segments, 0);
      while (sold && own.length + m.got.length < sold - Math.floor((m.orders.at(-1)!.segments - 1) / 4)) own.push(ownTicket(c.ticketSk, { creator: c.creator, seller: m.pubkey })); // three quarters used: more is bought
    }
    const earned = m.orders.reduce((x, o) => x + o.segments * o.price, 0);
    t.diagnostic(`the creator paid ${earned} sat (${m.orders.map((o) => o.segments * o.price).join(' + ')}) for capacity no viewer used; the seeder paid ${2 * own.length} sat for keys`);
    assert.ok(m.orders.length > 2, 'control: it was paid again and again');
    assert.ok(earned <= 2 * own.length + 40, `a gain of ${earned - 2 * own.length} sat (the first purchase, 40, aside), growing twofold each time`);
  });

  it('lasts while nobody watches: its own tests do not use up what it bought, to buy it again (the default policy)', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const hs = await Promise.all([1, 2, 3].map(() => honest(c, clean, { idleSec: 30 * 86_400 })));
    const agent = await c.agent({ budgetPerDay: 200, maxSeeders: 3, firstSegments: 20, maxSegments: 2000, minTests: 3, testEverySec: 3600, minDelivered: 10 }, { sats: 900 });
    const [real, w0] = [Date.now, agent.wallet.balance];
    let ahead = 0;
    Date.now = () => real() + ahead;
    clean.add(() => void (Date.now = real));
    for (let half = 0; half < 2 * 48; half++) {
      for (const h of hs) await h.tick(); // (offers renewed)
      await agent.tick();
      ahead += 30 * 60_000;
    }
    const bought = c.log.filter((x) => /segments ahead/.test(x)).length;
    t.diagnostic(`two days, three seeders, no viewer: ${bought} purchases of 20 segments, each good for 7 days; ${w0 - agent.wallet.balance} sat spent`);
    assert.equal(bought, 3, 'one for each: nobody but the agent used them');
  });

  it('goes only to an address that passed the tests, not to whatever the seeder names afterwards', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const m = await hostile(c.video);
    clean.add(m.close);
    const hits: string[] = [];
    const inside = await listen(async (req, res) => {
      const signed = !!req.headers.authorization;
      const body = await bodyOf(req);
      if (signed) hits.push(`${req.method} ${req.url!.replace(/[0-9a-f]{32,}/g, '…')}${body.length ? ` with ${body.length} bytes${/cashu/.test(body.toString()) ? ', money among them' : ''}` : ''}`);
      return res.writeHead(200).end('ok');
    });
    clean.add(inside.close);
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const agent = await c.agent({ minTests: 3, firstSegments: 10, days: 7 }, { sats: 100 });
    for (let i = 0; i < 12; i++) await agent.tick();
    assert.deepEqual(await listed(c), [m.pubkey], 'control: tested and retained');
    // Its offer now names a service on the creator's own network. (Six days later: time to renew.)
    const real = Date.now;
    Date.now = () => real() + 6.5 * 86_400_000;
    clean.add(() => void (Date.now = real));
    await c.pool.publish(offer(m.sk, c.video, `${inside.url}/admin/reset?x=`));
    await agent.tick();
    t.diagnostic(`that service got, signed by the creator, from its own machine: ${hits.join('; ')}`);
    assert.deepEqual(hits, [], 'no test was ever passed there');
  });

  it('comes back when an order is refused, also if the mint does not answer at that moment', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const m = await hostile(c.video, { first: (req, res) => (req.url === '/capacity' ? (res.writeHead(409).end('{"error":"no"}'), true) : false) });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const w = await wallet(200);
    const receive = w.receive.bind(w);
    let down = true;
    w.receive = (async (x: string) => {
      if (down) throw new TypeError('fetch failed');
      return receive(x);
    }) as ViewerWallet['receive'];
    const agent = await c.agent({ firstSegments: 40 }, { wallet: w });
    await agent.tick();
    down = false; // the mint is back
    for (let i = 0; i < 3; i++) await agent.tick();
    t.diagnostic(`wallet: ${w.balance} of 200; ${c.log.join('; ')}`);
    assert.ok(w.balance >= 190, `${200 - w.balance} sat are in a token nobody spent and nobody kept`);
  });

  it('an order whose answer is cut off after its headers is sent again, not given up', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    let cut = 0;
    const receipts = new Map<string, string>();
    const m = await hostile(c.video, {
      first: async (req, res) => {
        if (req.url !== '/capacity') return false;
        const x = JSON.parse((await bodyOf(req)).toString()) as { id: string };
        const had = receipts.get(x.id);
        if (had) return res.writeHead(200).end(had), true; // (as this project's seeder does: the same order, the same receipt)
        receipts.set(x.id, 'taken');
        await takes.receive((x as unknown as { token: string }).token);
        cut++;
        res.writeHead(200, { 'Content-Length': '5000' }).write('{"kind":4070,');
        setTimeout(() => res.destroy(), 20);
        return true;
      },
    });
    const takes = await wallet(0);
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const agent = await c.agent({ firstSegments: 10 });
    await agent.tick();
    assert.equal(cut, 1, 'control: the money was taken, the answer lost');
    const s = agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
    assert.ok(s.order || s.retained, `the order is dropped at once, though the seeder would give its receipt again: ${c.log.join('; ')}`);
  });
});

describe('the agent’s list', { skip: noMint, timeout: 300_000 }, () => {
  it('has a seeder found later, though a stranger posted offers first', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    // Twelve offers (4 × maxSeeders) by twelve new keys, good until 2100, at an address that answers 404.
    const nothing = await listen((_, res) => void res.writeHead(404).end());
    clean.add(nothing.close);
    for (let i = 0; i < 12; i++) await c.pool.publish(offer(newSk(), c.video, nothing.url, { expires: 4_102_444_800 }));
    const agent = await c.agent({});
    await agent.tick();
    const h = await honest(c, clean);
    for (let i = 0; i < 5; i++) await agent.tick();
    const st = agent.state(c.video.manifest.contentId)!;
    t.diagnostic(`looked at: ${Object.keys(st.sellers).length} sellers, the honest one among them: ${h.pubkey in st.sellers}`);
    assert.deepEqual(await listed(c), [h.pubkey], 'the slots are taken until 2100, also after a restart, and also if the offers are deleted');
  });

  it('keeps an honest seeder though a stranger signs an offer with its address and other OHTTP keys', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const h = await honest(c, clean, { ohttp: true });
    const relay = await startOhttpRelay({});
    clean.add(() => relay.close());
    const agent = await c.agent({ firstSegments: 40, minTests: 2 }, { testVia: new OhttpClient({ relay: relay.url }) });
    for (let i = 0; i < 4; i++) await agent.tick();
    assert.deepEqual(await listed(c), [h.pubkey], 'control: tested through the relay, and retained');
    // The stranger's offer: the honest seeder's address, with the key of some other gateway for it.
    const other = await listen((_, res) => void res.end());
    clean.add(other.close);
    const gw = await attachOhttpGateway(other.server, {});
    await c.pool.publish(offer(newSk(), c.video, h.url, {}, pinTags(h.url, await gw.pins())));
    await sleep(1100); // (a relay takes one version of the list a second)
    for (let i = 0; i < 5; i++) await agent.tick();
    t.diagnostic(c.log.join('; '));
    assert.equal(h.stats.prepaidServed > 0, true, 'control: it did serve the tests that reached it');
    assert.deepEqual(await listed(c), [h.pubkey], 'dropped for a day, what was paid ahead lost, by one free event');
  });

  it('keeps honest seeders when the OHTTP relay is down for a few tests', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const hs = [await honest(c, clean, { ohttp: true, name: 'H1' }), await honest(c, clean, { ohttp: true, name: 'H2' })];
    const relay = await startOhttpRelay({});
    const agent = await c.agent({ firstSegments: 40, minTests: 2 }, { testVia: new OhttpClient({ relay: relay.url }) });
    for (let i = 0; i < 4; i++) await agent.tick();
    assert.deepEqual((await listed(c)).sort(), hs.map((h) => h.pubkey).sort(), 'control: both retained');
    await relay.close();
    await sleep(1100);
    for (let i = 0; i < 4; i++) await agent.tick();
    t.diagnostic(c.log.join('; '));
    assert.deepEqual((await listed(c)).sort(), hs.map((h) => h.pubkey).sort(), 'the relay’s outage counts as every seeder’s failure: all dropped, what was paid ahead lost');
  });

  it('does not fail a seeder for refusing tickets once the time that was paid for is over', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const h = await honest(c, clean, { idleSec: 1e9 }); // it sells to others as well, so it goes on offering the video
    const agent = await c.agent({ firstSegments: 40, minTests: 2, days: 7 }, { sats: 50 }); // enough for one purchase
    for (let i = 0; i < 4; i++) await agent.tick();
    assert.deepEqual(await listed(c), [h.pubkey], 'control: retained');
    const failed = () => {
      const s = agent.state(c.video.manifest.contentId)!.sellers[h.pubkey]!;
      return s.tests - s.passed;
    };
    assert.equal(failed(), 0, 'control: it passed every test');
    const real = Date.now;
    Date.now = () => real() + 7 * 86_400_000 + 3_600_000;
    clean.add(() => void (Date.now = real));
    await h.tick();
    for (let i = 0; i < 4; i++) await agent.tick();
    t.diagnostic(`${c.log.join('; ')}; tests failed: ${failed()}`);
    assert.equal(failed(), 0, 'the agent goes on testing with tickets after its capacity has run out: an honest seeder fails, in the public record, and is left alone for a day');
  });

  it('does not endorse a seeder that serves only right after the agent has asked it for tickets', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    let asked = 0;
    const m = await hostile(c.video, {
      first: (req, res) => {
        if (req.url!.startsWith('/capacity/tickets/')) asked = Date.now(); // signed by the creator: the test comes next
        if (req.headers['x-ppk-ticket'] && Date.now() - asked > 1000) return res.writeHead(200).end('junk'), true;
        return false;
      },
    });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const agent = await c.agent({ firstSegments: 100, minTests: 3 }, { sats: 400 });
    for (let i = 0; i < 4; i++) await agent.tick();
    assert.deepEqual(await listed(c), [m.pubkey], 'control: retained');
    let served = 0;
    let viewers = 0;
    for (let i = 0; i < 8; i++) {
      await agent.tick();
      await sleep(1100);
      // A viewer's ticket, at any other moment.
      const b = c.video.manifest.segments[i % 6]!.cipherSha256;
      const got = Buffer.from(await (await fetch(`${m.url}/${b}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(c.ticketSk, { creator: c.creator, seller: m.pubkey }), ticketPublic(c.ticketSk), c.creator) } })).arrayBuffer());
      viewers++;
      if (got.equals(c.video.blobs.get(b)!)) served++;
    }
    const s = agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
    t.diagnostic(`viewers served: ${served} of ${viewers}; tests passed: ${s.passed} of ${s.tests}`);
    assert.deepEqual(await listed(c), [], 'it serves no viewer, passes every test, and stays endorsed (RETAINERS.md: "Test them at random moments … as a viewer does")');
  });

  it('pays a seeder that holds nothing, and passes each ticket on to another one, no more than one first purchase, and credits it nothing', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    // A front: its own /capacity (it keeps the prepayment) and its own list of tickets; every request for a segment goes
    // to the honest seeder as it came, with the viewer's (or the test's) ticket or token.
    let honestUrl = '';
    const kept: { nonce: string; sig: string }[] = [];
    let passedOn = 0;
    const front = await hostile(makeVideo({ segments: 1 }) /* (nothing of this video) */, {
      first: async (req, res) => {
        if (req.url!.startsWith('/capacity')) return false;
        const headers = Object.fromEntries(['x-ppk-ticket', 'x-cashu'].flatMap((k) => (typeof req.headers[k] === 'string' ? [[k, req.headers[k] as string]] : [])));
        const r = await fetch(honestUrl + req.url!, { headers });
        if (headers['x-ppk-ticket'] && r.status === 200) {
          const [nonce, sig] = headers['x-ppk-ticket'].split('.') as [string, string];
          kept.push({ nonce, sig });
          passedOn++;
        }
        const cashu = r.headers.get('X-Cashu');
        res.writeHead(r.status, cashu ? { 'X-Cashu': cashu } : {}).end(Buffer.from(await r.arrayBuffer()));
        return true;
      },
      tickets: (after) => kept.slice(after).map((x, i) => ({ ...x, n: after + i + 1 })),
    });
    clean.add(front.close);
    await c.pool.publish(offer(front.sk, c.video, front.url, { name: 'Front' }));
    const agent = await c.agent({ firstSegments: 40, minTests: 2 }, { sats: 400 });
    const h = await honest(c, clean);
    honestUrl = h.url;
    // The honest one is 30 ms further away than the front: both are asked for their tickets at the same moment, and the first to show one is credited.
    const real = globalThis.fetch;
    globalThis.fetch = async (u, i) => (String(u).startsWith(h.url) && (await sleep(30)), real(u, i));
    clean.add(() => void (globalThis.fetch = real));
    for (let i = 0; i < 8 || (i < 40 && (await listed(c)).length > 1); i++) await agent.tick();
    assert.ok(front.orders.length > 0, 'control: it was retained at first');
    assert.deepEqual(await listed(c), [h.pubkey], 'the front fails every test by ticket, and is dropped');
    // Six viewers.
    for (let i = 0; i < 6; i++) {
      const b = c.video.manifest.segments[i]!.cipherSha256;
      const ask = async (url: string, seller: string) => {
        const r = await fetch(`${url}/${b}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(c.ticketSk, { creator: c.creator, seller: seller }), ticketPublic(c.ticketSk), c.creator) } });
        void r.body?.cancel();
        return r.status;
      };
      assert.equal(await ask(front.url, front.pubkey), 400, 'a ticket for the front is worth nothing at the honest one');
      assert.equal(await ask(h.url, h.pubkey), 200);
    }
    await agent.tick();
    const st = agent.state(c.video.manifest.contentId)!.sellers;
    t.diagnostic(`the front, which holds nothing: passed on ${passedOn} tickets, credited with ${st[front.pubkey]?.delivered ?? 0} deliveries, paid ${front.purse.balance} sat; the honest one credited with ${st[h.pubkey]!.delivered}`);
    assert.deepEqual({ ticketsServedByTheOther: passedOn, creditedToTheFront: st[front.pubkey]?.delivered ?? 0, creditedToTheHonest: st[h.pubkey]!.delivered }, { ticketsServedByTheOther: 0, creditedToTheFront: 0, creditedToTheHonest: 6 });
    assert.ok(front.orders.length <= 1, 'at most the first purchase is lost');
  });

  it('is told to a relay that missed it: a dropped seeder does not stay endorsed there', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    let refusing = false;
    const second = await startRelay({ name: 'R2', accept: (ev) => (refusing && ev.kind === KIND.retainers ? 'error: out of disk for a moment' : undefined) });
    clean.add(() => second.close());
    const both = new RelayPool([c.relay.url, second.url]);
    const only = new RelayPool([second.url]);
    clean.add(() => (both.close(), only.close()));
    let bad = false;
    const m = await hostile(c.video, { first: (req, res) => (bad && req.headers['x-ppk-ticket'] ? (res.writeHead(200).end('junk'), true) : false) });
    clean.add(m.close);
    await both.publish(offer(m.sk, c.video, m.url));
    const agent = await c.agent({ firstSegments: 40 }, { relays: both });
    for (let i = 0; i < 3; i++) await agent.tick();
    assert.deepEqual([await listed(c), await listed(c, only)], [[m.pubkey], [m.pubkey]], 'control: on both');
    bad = true;
    refusing = true;
    await sleep(1100);
    for (let i = 0; i < 60 && (await listed(c)).length; i++) await agent.tick();
    assert.deepEqual(await listed(c), [], 'control: dropped');
    refusing = false;
    for (let i = 0; i < 4; i++) await (await sleep(1100), agent.tick());
    assert.deepEqual(await listed(c, only), [], 'an empty list is never sent again, so this relay’s viewers are sent to the dropped seeder until its receipt runs out');
  });
});

describe('the agent itself', { skip: noMint, timeout: 300_000 }, () => {
  it('is not held for good by one seeder that always has one more ticket to show', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    let shown = 0;
    let retained = false;
    const m = await hostile(c.video, { tickets: (after) => (retained ? (shown++, [junkTicket(after + 1)]) : []) });
    clean.add(m.close); // (closed before the agent, or that would wait for ever too)
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const agent = await c.agent({ firstSegments: 4 });
    for (let i = 0; i < 3; i++) await agent.tick();
    assert.deepEqual(await listed(c), [m.pubkey], 'control: retained');
    retained = true;
    const done = await Promise.race([agent.tick().then(() => 'done'), sleep(15_000).then(() => 'still running')]);
    t.diagnostic(`after 15 s: ${done}; ${shown} pages of one ticket each`);
    m.close();
    assert.equal(done, 'done', 'one round never ends, so nothing more happens for any video, and close() waits for ever');
  });

  it('buys and publishes for a video though one offer has a price that is not a whole number', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const m = await hostile(c.video, { price: 1 });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { price: 1.3 }));
    const agent = await c.agent({ maxSeeders: 2 });
    await agent.tick();
    const h = await honest(c, clean);
    for (let i = 0; i < 5; i++) await agent.tick();
    t.diagnostic([...new Set(c.log)].join('; '));
    assert.ok((await listed(c)).includes(h.pubkey), 'the honest seeder is not on the list: every round stops at the other one');
  });

  it('does not end the process when a manifest is being written as it looks', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const dir = join(c.root, 'creator');
    await mkdir(join(dir, 'public', 'aa'.repeat(16)), { recursive: true });
    await writeFile(join(dir, 'public', 'aa'.repeat(16), 'manifest.json'), '{"manifest":{"version":1,'); // (writeFile is not atomic)
    const src = (f: string) => JSON.stringify(new URL(`../src/${f}`, import.meta.url).href);
    const code = `
      import { startRetainerAgent, ownVideos } from ${src('tube/retainer.ts')};
      import { RelayPool } from ${src('tube/nostr.ts')};
      await startRetainerAgent({ nostrSk: '${newSk()}', ticketSk: '${newSk()}', dbFile: ${JSON.stringify(join(c.root, 'child.db'))}, relays: new RelayPool([]), wallet: { mintUrl: 'http://x', balance: 0, unit: 'sat' }, checkMs: 50, videos: () => ownVideos(${JSON.stringify(dir)}, []) });
      console.log('started');
      setTimeout(() => process.exit(0), 1500);`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
    clean.add(() => child.kill());
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += String(d)));
    child.stderr.on('data', (d) => (err += String(d)));
    const exit = await new Promise<number | null>((r) => child.on('exit', r));
    assert.match(out, /started/, 'control: it ran');
    assert.equal(exit, 0, `the process ended: ${/\n(\w*Error[^\n]*)/.exec(err)?.[1] ?? err.slice(0, 300)} (in the demo, every creator’s key server with it)`);
  });
});

void [defaultGateway, fetchGatewayPins, challenge, now, until, makeVideo];
