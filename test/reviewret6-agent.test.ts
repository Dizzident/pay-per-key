/**
 * REVIEWRET5.md, "After the merge" (da319f5): the creator's agent. What its
 * own tests cost, what a seeder can make of the rules of round five, and who
 * gets stuck by them. Each test says what should hold. Four of them hold on
 * da319f5 too, and are there to keep its patch honest: the two of a seeder
 * that knows when its tickets are read, the one with a bad day now and then,
 * and the last. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { attachOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { OhttpClient, pinTags } from '../src/lib/ohttp.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { ownTicket, ticketHeader, ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { NO_CAPACITY } from '../src/tube/capacity.ts';
import { KIND } from '../src/tube/nostr.ts';
import { parseRetainerList } from '../src/tube/retainer-events.ts';
import { DEFAULT_POLICY, startRetainerAgent } from '../src/tube/retainer.ts';
import { Cleanup, bodyOf, hostile, listen, makeVideo, noMint, now, offer, setup as setUp, sleep, wallet, type Video } from './reviewret-lib.ts';

type Ctx = Awaited<ReturnType<typeof setup>>;
const [DAY, HOUR, MINUTE] = [86_400, 3600, 60];
const listed = async (c: Ctx, v: Video = c.video) => {
  const { events } = await c.pool.query([{ kinds: [KIND.retainers], authors: [c.creator], '#d': [v.manifest.contentId] }]);
  return (events[0] ? (parseRetainerList(events[0])?.retained ?? []) : []).map((r) => r.seller);
};
/** A viewer's request, for a ticket. */
const use = async (c: Ctx, m: { url: string; pubkey: string }, i: number, v: Video = c.video) => {
  const sk = ticketSecret(c.lockSk, v.manifest.contentId);
  const r = await fetch(`${m.url}/${v.manifest.segments[i % v.manifest.segments.length]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(sk, { creator: c.creator, seller: m.pubkey }), ticketPublic(sk), c.creator) } });
  void r.body?.cancel();
  return r.status;
};
/** Time goes on, for everyone here. */
/** An offer is there before anything else begins: a busy computer may need more than one try. (A seeder repeats its own.) */
const setup = async (...a: Parameters<typeof setUp>) => {
  const c = await setUp(...a);
  const publish = c.pool.publish.bind(c.pool);
  c.pool.publish = async (...x: Parameters<typeof publish>) => {
    for (let n = 1; ; n++) {
      const got = await publish(...x);
      if ([...got.values()].every((r) => r.ok) || n === 5) return got;
    }
  };
  return c;
};
const clock = (clean: Cleanup) => {
  const real = Date.now;
  let ahead = 0;
  Date.now = () => real() + ahead;
  clean.add(() => void (Date.now = real));
  return (sec: number) => void (ahead += sec * 1000);
};
/** `GET /capacity` says nothing of itself (any answer will do). */
const saysNothing = (req: { url?: string; method?: string }, res: { writeHead(n: number): { end(x: string): unknown } }) => req.url === '/capacity' && req.method === 'GET' && (res.writeHead(200).end('{}'), true);
/** Is anything left of what it was paid for? */
const servesPaid = (m: { got: string[]; orders: { segments: number }[] }) => new Set(m.got).size < m.orders.reduce((n, o) => n + o.segments, 0);

describe('a video that was watched much, and then has one viewer a day', { skip: noMint, timeout: 300_000 }, () => {
  it('has most of what is bought for it then used by its viewers, not by tests', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4, segments: 40 }) });
    // Three honest seeders, and the policy as it is by default.
    const ms = await Promise.all([0, 1, 2].map(async () => {
      const m = await hostile(c.video, { first: (req, res) => (req.headers['x-ppk-ticket'] && !servesPaid(m) ? (res.writeHead(409).end(NO_CAPACITY), true) : saysNothing(req, res)) });
      return m;
    }));
    for (const m of ms) clean.add(m.close), await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 90 * DAY }));
    const agent = await c.agent(DEFAULT_POLICY, { sats: 9000 });
    const st = () => agent.state(c.video.manifest.contentId)?.sellers ?? {};
    let [wanted, watched] = [0, 0];
    /** Ten segments in a row, of any seeder on the list, and on to the next when one has nothing left. */
    const viewer = async (n: number) => {
      const on = (await listed(c)).sort(() => Math.random() - 0.5).map((id) => ms.find((m) => m.pubkey === id)!);
      for (let i = 0; i < 10; i++) {
        wanted++;
        while (on.length && (await use(c, on[0]!, n + i)) !== 200) on.shift();
        watched += Number(on.length > 0);
      }
    };
    /** What was paid, what viewers got, and what tests used (every other ticket a seeder took). */
    const sums = () => [9000 - agent.wallet.balance, watched, ms.reduce((n, m) => n + new Set(m.got).size, 0) - watched, Object.values(st()).reduce((n, s) => n + s.tests, 0), wanted] as const;
    const days = async (n: number, viewers: number) => {
      const before = sums();
      for (let h = 0; h < n * 24; h++) {
        later(HOUR);
        await agent.tick();
        if (h % 24 >= 10 && h % 24 < 10 + viewers) await viewer(h);
      }
      const [paid, seen, tested, tests, asked] = sums().map((x, i) => x - before[i]!) as [number, number, number, number, number];
      return { paid, seen, tested, asked, what: `${n} days with ${viewers} viewer${viewers > 1 ? 's' : ''} a day: ${paid} sat paid, ${seen} of ${asked} segments served to viewers, ${tested} to ${tests} tests` };
    };
    const [much, little] = [await days(14, 10), await days(30, 1)];
    t.diagnostic(`${much.what}. ${little.what}`);
    assert.ok(Object.values(st()).every((s) => s.passed === s.tests) && little.seen > 0.9 * little.asked, 'control: its viewers are served, and its seeders never failed');
    assert.ok(little.tested < little.seen, 'a seeder counts as used from the first viewer after a purchase until the next purchase, and is tested six times a day for all that time; the tests use up what was bought, and as much is bought again');
  });
});

describe('a retained seeder whose list of tickets cannot be read', { skip: noMint, timeout: 300_000 }, () => {
  it('costs the creator nothing for as long as that lasts', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4, segments: 40 }) });
    // An honest seeder: it serves every segment that is paid for, and no more. Its web server says 502 for the list of tickets.
    let broken = false;
    const m = await hostile(c.video, { first: (req, res) => {
      if (broken && req.url!.startsWith('/capacity/tickets')) return res.writeHead(502).end(), true;
      if (req.headers['x-ppk-ticket'] && !servesPaid(m)) return res.writeHead(409).end(NO_CAPACITY), true;
      return saysNothing(req, res);
    } });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 90 * DAY }));
    const agent = await c.agent({ ...DEFAULT_POLICY, firstSegments: 60 }, { sats: 1000 });
    const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
    const hours = async (n: number) => {
      const [paid, got] = [agent.wallet.balance, new Set(m.got).size];
      for (let i = 0; i < n * 60; i++) later(MINUTE), await agent.tick();
      return { paid: paid - agent.wallet.balance, tickets: new Set(m.got).size - got };
    };
    for (let i = 0; i < 300 && !s()?.retained; i++) later(MINUTE), await agent.tick();
    for (let i = 0; i < 5; i++) assert.equal(await use(c, m, i), 200, 'control: it serves viewers');
    const before = await hours(6);
    const left = s()?.retained?.left ?? 0;
    broken = true;
    const during = await hours(6);
    t.diagnostic(`six hours as usual: ${before.paid} sat paid, ${before.tickets} tickets used by tests; ${left} segments left. Six hours without its list: ${during.paid} sat paid, ${during.tickets} tickets used by tests, on the list in ${(await listed(c)).length ? 'the end' : 'none of them'}`);
    assert.ok(before.paid <= 45 && left >= 20 && !(await listed(c)).length, 'control: little is paid as usual, something is left, and it is off the list now');
    assert.ok(during.paid <= 5 && during.tickets <= 5, 'it is tested in every look while its list cannot be read, and no result counts: the tests use up what was paid for, and then the budget of the day');
  });
});

describe('a retained seeder that refuses its list of tickets whenever it has refused a ticket', { skip: noMint, timeout: 120_000 }, () => {
  it('is found out all the same', async (t) => {
    // It holds each request for a ticket until the agent asks for its list (in use that comes once a minute, and a test waits half a minute for an
    // answer, three times if it says "busy"). Then it refuses both, and gives its list the next time. The agent runs by its own clocks here.
    const run = async (hides: boolean) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const c = await setup(clean, { video: makeVideo({ price: 4, segments: 40 }) });
      let [bad, hide] = [false, false];
      let [refused, hidden] = [0, 0];
      const m = await hostile(c.video, { first: async (req, res) => {
        if (hide && req.url!.startsWith('/capacity/tickets')) return (hide = false), hidden++, res.writeHead(502).end(), true;
        const ticket = req.headers['x-ppk-ticket'];
        if (typeof ticket !== 'string' || !bad || !(await listed(c)).includes(m.pubkey)) return saysNothing(req, res);
        hide = hides;
        for (const end = Date.now() + 3000; hide && Date.now() < end; ) await sleep(10);
        hide = false;
        return refused++, m.got.push(ticket), res.writeHead(502).end(), true;
      } });
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 9 * DAY }));
      const agent = await startRetainerAgent({ nostrSk: c.nostrSk, ticketSk: c.lockSk, dbFile: `${c.root}/own-clocks.db`, relays: c.pool, wallet: await wallet(1000), checkMs: 400, pace: 0, log: (x) => void c.log.push(x), videos: async () => [{ manifest: c.video.manifest, manifestSha256: c.video.manifestSha256, sources: [] }], policy: { ...DEFAULT_POLICY, testEverySec: 0.1 } });
      clean.add(() => agent.close());
      const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
      for (let i = 0; i < 300 && !(s()?.retained && (await listed(c)).includes(m.pubkey)); i++) await sleep(50);
      assert.ok(s()?.retained, 'control: retained');
      bad = true;
      const t0 = performance.now();
      while (performance.now() - t0 < 20_000 && s()?.retained) await sleep(50);
      const x = { found: !s()?.retained, sec: (performance.now() - t0) / 1000, what: `${s()?.retained ? 'not dropped in' : 'dropped after'} ${((performance.now() - t0) / 1000).toFixed(1)} seconds, ${refused} tests refused, ${hidden} times its list` };
      await clean.run();
      return x;
    };
    const [plain, tricky] = [await run(false), await run(true)];
    t.diagnostic(`it refuses tickets: ${plain.what}. And each time its list, too: ${tricky.what}`);
    assert.ok(plain.found, 'control: found out');
    assert.ok(tricky.found, 'a test whose seeder "went away" before it was over counts for nothing, and that is for the seeder to say');
  });
});

describe('a retained seeder, while the OHTTP relay is away for longer than a day', { skip: noMint, timeout: 300_000 }, () => {
  it('is not dropped for it, also if its list could not be read once in that time', async (t) => {
    /** The relay is away for 30 hours; in the first one, `fails` reads of its list of tickets fail. */
    const run = async (fails: number) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const later = clock(clean);
      const c = await setup(clean, { video: makeVideo({ price: 4, segments: 40 }) });
      let bad = 0;
      const m = await hostile(c.video, { first: (req, res) => (bad > 0 && req.url!.startsWith('/capacity/tickets') ? (bad--, res.writeHead(502).end(), true) : saysNothing(req, res)) });
      clean.add(m.close);
      const gw = await attachOhttpGateway(m.server, {});
      const relay = await startOhttpRelay({});
      clean.add(() => relay.close());
      // (Relays run behind a web server, which says 502 while the relay itself is down.)
      let down = false;
      const front = await listen(async (req, res) => {
        if (down) return res.writeHead(502).end();
        const body = await bodyOf(req);
        const r = await fetch(relay.url + req.url, { method: req.method, headers: { 'Content-Type': req.headers['content-type'] ?? '' }, ...(body.length && { body: new Uint8Array(body) }) });
        return res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => /^(content-type|ohttp|cache-control)/i.test(k)))).end(Buffer.from(await r.arrayBuffer()));
      });
      clean.add(front.close);
      const renew = async () => c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 9 * DAY }, pinTags(m.url, await gw.pins())));
      await renew();
      const agent = await c.agent({ ...DEFAULT_POLICY, firstSegments: 100 }, { sats: 1000, testVia: new OhttpClient({ relay: front.url }) });
      const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
      for (let i = 0; i < 300 && !s()?.retained; i++) later(MINUTE), await agent.tick();
      assert.ok((await listed(c)).includes(m.pubkey), 'control: retained, and tested through the relay');
      (down = true), (bad = fails);
      for (let i = 0; i < 30 * 2; i++) {
        if (i % 10 === 0) await renew();
        later(30 * MINUTE), await agent.tick();
      }
      const kept = s()?.retained?.left ?? 0;
      down = false;
      await renew();
      for (let i = 0; i < 12; i++) later(5 * MINUTE), await agent.tick();
      const x = { kept, on: (await listed(c)).includes(m.pubkey), what: `${fails} failed reads: ${kept} segments kept, and an hour after the relay is back it is ${(await listed(c)).includes(m.pubkey) ? 'on' : 'not on'} the list${c.log.filter((y) => /^S dropped/.test(y)).map((y) => ` ("${y}")`).join('')}` };
      await clean.run();
      return x;
    };
    const [none, one] = [await run(0), await run(1)];
    t.diagnostic(`${none.what}. ${one.what}`);
    assert.ok(none.kept > 0 && none.on, 'control: the outage of the relay itself is not held against it');
    assert.ok(one.kept > 0 && one.on, 'off the list for one failed read, it is asked through the relay whether it is back; that is away, and after a day it is dropped with all it was paid for');
  });
});

describe('a retained seeder whose list of tickets breaks off after its first page', { skip: noMint, timeout: 120_000 }, () => {
  it('stays on the list: it can be read', async (t) => {
    // (The agent reads for 20 seconds at most. A long list, a slow line, or an agent on a small computer: the next page then fails.)
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4, segments: 40 }) });
    let [good, pages] = [Infinity, 0];
    const m = await hostile(c.video, { first: (req, res) => (req.url!.startsWith('/capacity/tickets') && pages++ >= good ? (res.destroy(), true) : saysNothing(req, res)) });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 9 * DAY }));
    const agent = await c.agent(DEFAULT_POLICY, { sats: 1000 });
    const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
    for (let i = 0; i < 300 && !s()?.retained; i++) later(MINUTE), await agent.tick();
    const look = async (n: number) => {
      for (let i = 0; i < 3; i++) assert.equal(await use(c, m, i), 200);
      (good = n), (pages = 0);
      const had = s()!.delivered;
      later(MINUTE);
      await agent.tick();
      return { read: s()!.delivered - had, on: (await listed(c)).includes(m.pubkey) };
    };
    const [one, none] = [await look(1), await look(0)];
    t.diagnostic(`one page read: ${one.read} tickets of viewers, ${one.on ? 'on' : 'off'} the list. No page read: ${none.read}, ${none.on ? 'on' : 'off'} the list`);
    assert.ok(one.read >= 3 && none.read === 0 && !none.on, 'control: the first page was read; and one whose list cannot be read at all is off the list');
    assert.ok(one.on, 'a page that fails after others were read counts as no answer at all, so the seeders with most viewers are taken off the list');
  });
});

/** So many viewers a day, at any time alike, of whom each asks for ten segments and leaves after three failures in a row. */
const viewersIn = (perDay: number, sec: number) => {
  let n = 0;
  for (let p = Math.exp((-perDay * sec) / DAY), x = Math.random(); x > p; x *= Math.random()) n++;
  return n;
};
const watch = async (c: Ctx, m: { url: string; pubkey: string }, v: Video = c.video) => {
  const got = { asked: 0, served: 0 };
  for (let k = 0, bad = 0; k < 10 && bad < 3; k++) {
    const ok = (await use(c, m, k, v)) === 200;
    got.asked++, (got.served += Number(ok));
    bad = ok ? 0 : bad + 1;
  }
  return got;
};

describe('a seeder that knows when the agent reads its list of tickets', { skip: noMint, timeout: 600_000 }, () => {
  it('learns nothing from that about when a test comes', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4, segments: 40 }) });
    let [watching, shownAt, lastTest] = [false, 0, 0];
    /** When each test began: minutes since the agent last read tickets of viewers, new ones, from it. */
    const tests: number[] = [];
    const m = await hostile(c.video, { first: (req, res) => {
      if (req.url!.startsWith('/capacity/tickets') && Number(new URL(req.url!, 'http://x').searchParams.get('after') ?? 0) < seenByViewers) shownAt = Date.now();
      if (req.headers['x-ppk-ticket'] && !watching) {
        if (Date.now() - lastTest > 60_000) tests.push((Date.now() - shownAt) / 60_000);
        lastTest = Date.now();
      }
      return saysNothing(req, res);
    } });
    let seenByViewers = 0;
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 90 * DAY }));
    const agent = await c.agent(DEFAULT_POLICY, { sats: 5000 });
    const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
    let watched = 0;
    // Three weeks with five viewers a day, a look every five minutes. (The first two days do not count: it is new, and tested more often.)
    for (let i = 0; i < 21 * 24 * 12; i++) {
      if (i === 2 * 24 * 12) tests.length = 0;
      later(300);
      await agent.tick();
      if (viewersIn(5, 300) && (s()?.retained?.left ?? 0) >= 10) {
        watching = true;
        watched += (await watch(c, m)).served;
        seenByViewers = m.got.length;
        watching = false;
      }
    }
    const soon = tests.filter((x) => x <= 6).length;
    t.diagnostic(`${watched} segments for viewers; ${tests.length} tests, ${soon} of them at the next look after the agent had read new tickets of viewers, the others ${tests.filter((x) => x > 6).map((x) => (x / 60).toFixed(1)).join(', ')} hours after`);
    assert.ok(tests.length >= 15 && watched > 300 && !!s()?.retained, 'control: it has viewers, and is tested');
    assert.ok(soon <= tests.length / 5, 'a test that falls due as soon as its tickets show enough use comes right after they are read: it can serve then, and nobody else');
  });

  it('is found out if it serves only for a quarter of an hour after each time', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean);
    // Four such seeders, each with a video of its own: so four tries at once.
    const videos = Array.from({ length: 4 }, () => makeVideo({ price: 4, segments: 40 }));
    let bad = false;
    const cheats = await Promise.all(videos.map(async (v) => {
      let shownAt = 0;
      const m = await hostile(v, { first: (req, res) => {
        if (req.url!.startsWith('/capacity/tickets') && Number(new URL(req.url!, 'http://x').searchParams.get('after') ?? 0) < m.got.length) shownAt = Date.now();
        const ticket = req.headers['x-ppk-ticket'];
        if (typeof ticket !== 'string') return saysNothing(req, res);
        if (!servesPaid(m)) return res.writeHead(409).end(NO_CAPACITY), true;
        if (!bad || Date.now() - shownAt <= 900_000) return false;
        return m.got.push(ticket), res.writeHead(502).end(), true;
      } });
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, v, m.url, { expires: now() + 90 * DAY }));
      return Object.assign(m, { v, days: 0, asked: 0, served: 0, over: false });
    }));
    const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 800 }, { videos: async () => videos.map((v) => ({ manifest: v.manifest, manifestSha256: v.manifestSha256, sources: [] })), sats: 8000 });
    const s = (m: (typeof cheats)[number]) => agent.state(m.v.manifest.contentId)?.sellers[m.pubkey];
    // Three days of good service first, with three viewers a day for each. Then a fortnight at most.
    let since = 0;
    for (let i = 0; i < 17 * 24 * 12 && !cheats.every((m) => m.over); i++) {
      if (i === 3 * 24 * 12) (assert.ok(cheats.every((m) => s(m)?.retained), 'control: all are retained'), (bad = true), (since = now()));
      later(300);
      await agent.tick();
      for (const m of cheats) {
        if (bad && !m.over) (m.days = (now() - since) / DAY), (m.over = !s(m)?.retained);
        if (!m.over && (s(m)?.retained?.left ?? 0) > 0 && viewersIn(3, 300)) {
          const x = await watch(c, m, m.v);
          if (bad) (m.asked += x.asked), (m.served += x.served);
        }
      }
    }
    const mean = cheats.reduce((n, m) => n + m.days, 0) / cheats.length;
    t.diagnostic(`dropped after ${cheats.map((m) => `${m.days.toFixed(1)}${m.over ? '' : ' (not yet)'}`).join(', ')} days; viewers asked for ${cheats.map((m) => m.asked).join(', ')} segments and got ${cheats.map((m) => m.served).join(', ')}`);
    assert.ok(cheats.reduce((n, m) => n + m.served, 0) <= cheats.reduce((n, m) => n + m.asked, 0) / 2, 'control: most of its viewers get nothing');
    assert.ok(mean < 8, 'whoever serves only then is tested at other times too');
  });
});

describe('a seeder that one viewer a day uses, and that refuses whoever comes after twelve quiet hours', { skip: noMint, timeout: 600_000 }, () => {
  it('is found out within three weeks on average', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean);
    // Eight such seeders, each with a video of its own: so eight tries at once.
    const videos = Array.from({ length: 8 }, () => makeVideo({ price: 4, segments: 40 }));
    let bad = false;
    const cheats = await Promise.all(videos.map(async (v) => {
      let [last, refuse] = [0, false];
      const m = await hostile(v, { first: (req, res) => {
        const ticket = req.headers['x-ppk-ticket'];
        if (typeof ticket !== 'string') return saysNothing(req, res);
        if (!servesPaid(m)) return res.writeHead(409).end(NO_CAPACITY), true;
        // (What comes within a minute is one and the same viewer, or test.)
        const quiet = Date.now() - last;
        last = Date.now();
        if (quiet > 60_000) refuse = quiet > 12 * HOUR * 1000;
        if (!bad || !refuse) return false;
        return m.got.push(ticket), res.writeHead(502).end(), true;
      } });
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, v, m.url, { expires: now() + 90 * DAY }));
      return Object.assign(m, { v, days: 0, came: 0, sent: 0, over: false });
    }));
    const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 1600 }, { videos: async () => videos.map((v) => ({ manifest: v.manifest, manifestSha256: v.manifestSha256, sources: [] })), sats: 14_000 });
    const s = (m: (typeof cheats)[number]) => agent.state(m.v.manifest.contentId)?.sellers[m.pubkey];
    // Four days of good service first. Then six weeks at most.
    let since = 0;
    for (let i = 0; i < 46 * 96 && !cheats.every((m) => m.over); i++) {
      if (i === 4 * 96) (assert.ok(cheats.every((m) => s(m)?.retained), 'control: all are retained'), (bad = true), (since = now()));
      later(15 * MINUTE);
      await agent.tick();
      for (const m of cheats) {
        if (bad && !m.over) (m.days = (now() - since) / DAY), (m.over = !s(m)?.retained);
        if (m.over || !(s(m)?.retained?.left ?? 0) || !viewersIn(1, 15 * MINUTE)) continue;
        const x = await watch(c, m, m.v);
        if (bad) m.came++, (m.sent += Number(!x.served));
      }
    }
    const mean = cheats.reduce((n, m) => n + m.days, 0) / cheats.length;
    t.diagnostic(`dropped after ${cheats.map((m) => `${m.days.toFixed(1)}${m.over ? '' : ' (not yet)'}`).join(', ')} days (${mean.toFixed(1)} on average); of ${cheats.map((m) => m.came).join(', ')} viewers it sent ${cheats.map((m) => m.sent).join(', ')} away; paid ${(await Promise.all(cheats.map((m) => m.purse.balance))).join(', ')} sat`);
    assert.ok(cheats.some((m) => m.sent > 0), 'control: it does send viewers away');
    assert.ok(mean < 21, 'tests that come six times a day leave hardly a quiet half day in which one could fail, so it is paid for weeks');
  });
});

describe('a video that is watched much, of a creator with money', { skip: noMint, timeout: 300_000 }, () => {
  it('has as much bought for it as its viewers use', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4, segments: 40, bytes: 200 }) });
    const m = await hostile(c.video, { first: (req, res) => (req.headers['x-ppk-ticket'] && !servesPaid(m) ? (res.writeHead(409).end(NO_CAPACITY), true) : saysNothing(req, res)) });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 9 * DAY }));
    const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 20_000 }, { sats: 20_000 });
    for (let i = 0; i < 300 && !m.orders.length; i++) later(MINUTE), await agent.tick();
    assert.equal(m.orders[0]?.segments, DEFAULT_POLICY.firstSegments, 'control: a first purchase');
    // A hundred segments a minute (some seven viewers at a time). The agent looks every 15 seconds here, and four times less often in use.
    const served: number[] = [];
    for (let min = 0; min < 25; min++) {
      let n = 0;
      for (let q = 0; q < 4; q++) {
        later(15);
        await agent.tick();
        for (let k = 0; k < 25; k++) n += Number((await use(c, m, k)) === 200);
      }
      served.push(n);
    }
    const last = served.slice(10).reduce((a, b) => a + b, 0) / 15;
    t.diagnostic(`of 100 segments wanted each minute it served ${served.join(', ')}; purchases of ${m.orders.map((o) => o.segments).join(', ')} segments; ${agent.wallet.balance} sat left`);
    assert.ok(served[0]! >= 20 && agent.wallet.balance > 10_000, 'control: it serves what it is paid for, and there is money');
    assert.ok(last >= 90, 'no more than the first purchase is bought until a test for tickets has passed since the last one. Where viewers use that up in seconds no test ever comes in time, and it stays at that');
  });
});

describe('a seeder that takes tickets and gives nothing, and is found out', { skip: noMint, timeout: 600_000 }, () => {
  /** Forty days, 48 requests a day while it is on the list. `bad`: does it refuse tickets at this time? `gone`: can nobody reach it? (`shown`: what it served to viewers since it was retained last, as far as the agent has read it.) */
  const run = async (t: { after(f: () => Promise<void>): void }, bad: (sec: number) => boolean, gone: (shown: number) => boolean = () => false) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4 }) });
    const start = now();
    let [since, inRun, shown] = [0, 0, 0];
    const m = await hostile(c.video, { first: (req, res) => {
      const ticket = req.headers['x-ppk-ticket'];
      if (since && gone(shown)) return res.destroy(), true;
      if (req.url!.startsWith('/capacity/tickets')) shown = inRun;
      if (typeof ticket !== 'string') return saysNothing(req, res);
      if (!servesPaid(m)) return res.writeHead(409).end(NO_CAPACITY), true;
      if (!bad(now() - start)) return false;
      if (!m.got.includes(ticket)) m.got.push(ticket);
      return res.writeHead(502).end(), true;
    } });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 90 * DAY }));
    const agent = await c.agent(DEFAULT_POLICY, { sats: 5000 });
    const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
    const runs: { from: number; to: number }[] = [];
    let [on, asked, served] = [0, 0, 0];
    for (let i = 0; i < 40 * 48; i++) {
      later(1800);
      await agent.tick();
      const r = s()?.retained;
      if (r && r.since !== since) (since = r.since), (inRun = shown = 0), runs.push({ from: i / 48, to: i / 48 });
      if (!r) since = 0;
      if (r) (runs.at(-1)!.to = i / 48), on++;
      if (r && r.left > 0 && !gone(shown)) {
        const ok = (await use(c, m, i)) === 200;
        asked++, (served += Number(ok)), (inRun += Number(ok));
      }
    }
    const got = { runs: runs.length, on: on / 48, asked, served, paid: await m.purse.balance, rests: runs.slice(1).map((x, i) => x.from - runs[i]!.to) };
    await clean.run();
    return got;
  };

  it('is not paid anew every day', async (t) => {
    const x = await run(t, () => true);
    t.diagnostic(`in forty days it was retained ${x.runs} times, for ${x.on.toFixed(1)} days in all; ${x.served} of ${x.asked} requests served; paid ${x.paid} sat; days between: ${x.rests.map((d) => d.toFixed(1)).join(', ')}`);
    assert.ok(x.runs >= 3 && x.served === 0, 'control: it comes back');
    assert.ok(x.runs <= 8, 'RETAINERS.md: "One that is dropped again … is left alone twice as long each time". But the tickets it took count as deliveries in between, so it is a day each time');
  });

  it('is not paid anew every other day either, if it serves one viewer and is gone with the rest', async (t) => {
    const x = await run(t, () => false, (n) => n >= 1);
    t.diagnostic(`in forty days it was retained ${x.runs} times; ${x.served} requests served; paid ${x.paid} sat; days between: ${x.rests.map((d) => d.toFixed(1)).join(', ')}`);
    assert.ok(x.runs >= 3 && x.served <= 3 * x.runs, 'control: it comes back, and serves next to nothing');
    assert.ok(x.runs <= 8, 'one delivery in between is enough for it to be left alone for a day only');
  });

  it('is told from one that has a bad day now and then', async (t) => {
    // Honest, but every ten days its disk or its line fails for half a day.
    const x = await run(t, (sec) => sec % (10 * DAY) > 9.5 * DAY);
    t.diagnostic(`in forty days it was retained ${x.runs} times, for ${x.on.toFixed(1)} days in all; ${x.served} of ${x.asked} requests served; days between: ${x.rests.map((d) => d.toFixed(1)).join(', ')}`);
    assert.ok(x.rests.every((d) => d < 2), 'it is back after a day each time');
    assert.ok(x.on > 32 && x.served > 0.9 * x.asked, 'and on the list nearly all the time');
  });
});

describe('a retained seeder that gets a new address', { skip: noMint, timeout: 300_000 }, () => {
  /**
   * A tunnel is made anew: the old address is dead, and the new one there
   * after `gap` minutes. `fails`: so many requests for tickets fail there
   * first. `left`: it is full, and moves when no more than this is left of
   * what it was paid for, as far as the agent has read it; `unseen`: and that
   * was used since, too. (It has room again when it has moved.)
   */
  const move = async (t: { after(f: () => Promise<void>): void }, x: { gap?: number; used?: number; fails?: number; left?: number; unseen?: boolean }) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4, segments: 40 }) });
    let [dead, fails, full] = [0, x.fails ?? 0, false];
    const m = await hostile(c.video, { first: (req, res) => {
      if (req.socket.localPort === dead) return res.destroy(), true;
      if (dead && req.headers['x-ppk-ticket'] && fails > 0) return fails--, res.writeHead(502).end(), true;
      if (req.headers['x-ppk-ticket'] && !servesPaid(m)) return res.writeHead(409).end(NO_CAPACITY), true;
      return req.url === '/capacity' && req.method === 'GET' && (res.writeHead(200).end(full ? '{"room":0}' : '{}'), true);
    } });
    clean.add(m.close);
    const next = await listen((req, res) => void m.server.emit('request', req, res));
    clean.add(next.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 90 * DAY }));
    const agent = await c.agent({ ...DEFAULT_POLICY, firstSegments: x.left === undefined ? 100 : 20 }, { sats: 1000 });
    const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
    for (let i = 0; i < 300 && !s()?.retained; i++) later(MINUTE), await agent.tick();
    full = x.left !== undefined;
    for (let i = 0; i < (x.used ?? 0); i++) assert.equal(await use(c, m, i), 200);
    for (let i = 0; i < 60 && !full; i++) later(MINUTE), await agent.tick();
    for (let i = 0; i < 40 && full && s()!.retained!.left > x.left!; i++) await use(c, m, i), later(MINUTE), await agent.tick();
    const left = Math.max(0, s()!.retained!.left);
    assert.ok(full ? left <= x.left! : left > 50 && (await listed(c)).includes(m.pubkey), 'control: on the list, or used up');
    while (x.unseen && servesPaid(m)) await use(c, m, 0);
    dead = Number(new URL(m.url).port);
    full = false;
    for (let i = 0; i < (x.gap ?? 0); i++) later(MINUTE), await agent.tick();
    await c.pool.publish(offer(m.sk, c.video, next.url, { expires: now() + 90 * DAY }));
    let hours = 0;
    for (; hours < 48 && !((await listed(c)).includes(m.pubkey) && s()?.url === next.url); hours += 0.25) later(15 * MINUTE), await agent.tick();
    const now_ = s()?.retained?.left ?? 0;
    await clean.run();
    return { hours, left: now_, before: left, what: `${hours < 48 ? `on the list again after ${hours} hours` : 'not on the list again in two days'}, with ${now_} of ${left} segments` };
  };

  it('is on the list again with what it was paid for, also if the old address was dead before', async (t) => {
    const [none, ten] = [await move(t, { used: 10 }), await move(t, { used: 10, gap: 10 })];
    t.diagnostic(`0 minutes without an address: ${none.what}. 10 minutes without an address: ${ten.what}`);
    assert.ok(none.hours <= 12 && none.left >= none.before - 40, 'control: it is tested there, and is back');
    assert.ok(ten.hours <= 12 && ten.left >= ten.before - 40, 'what is known of the old address (nobody could be reached there) stays with it at the new one: its tests there count for nothing, and it never comes back');
  });

  it('is on the list again within a day, also if the first request there fails', async (t) => {
    // (Nobody used it since the last purchase, and while it is off the list nobody can.)
    const [none, one] = [await move(t, {}), await move(t, { fails: 1 })];
    t.diagnostic(`the new address works at once: ${none.what}. The first request there fails: ${one.what}`);
    assert.ok(none.hours <= 24, 'control: it is tested there, and is back');
    assert.ok(one.hours <= 24, 'it needs nine more tests to make up for one, and one that no viewer uses is tested every four days');
  });

  it('is on the list again within a day, also if it has hardly anything left, or nothing', async (t) => {
    const [much, few, less, none] = [await move(t, { used: 10 }), await move(t, { left: 6 }), await move(t, { left: 6, unseen: true }), await move(t, { left: 0 })];
    t.diagnostic(`${much.before} segments left when it moves: ${much.what}. ${few.before} left: ${few.what}. ${less.before} left by the last count, none in truth: ${less.what}. None left: ${none.what}`);
    assert.ok(much.hours <= 24, 'control: it is tested there, and is back');
    assert.ok(few.hours <= 24, 'the tests at the new address use up what is left. It says so, that counts as no result, and it is asked with tickets again: until its time runs out');
    assert.ok(less.hours <= 24, 'the same if viewers used it up before it moved');
    assert.ok(none.hours <= 24, 'and with nothing left it is tested with tokens');
  });
});

/** A seeder with two addresses, and one that moves from one to the other. */
const mover = async (clean: Cleanup, c: Ctx, first: Parameters<typeof hostile>[1]) => {
  const m = await hostile(c.video, first);
  clean.add(m.close);
  const next = await listen((req, res) => void m.server.emit('request', req, res));
  clean.add(next.close);
  let moves = 0;
  const publish = () => c.pool.publish(offer(m.sk, c.video, moves % 2 ? next.url : m.url, { expires: now() + 90 * DAY }));
  await publish();
  return Object.assign(m, { move: () => (moves++, publish()), at: () => (moves % 2 ? next.url : m.url), moves: () => moves });
};

describe('a seeder that changes its address again and again', { skip: noMint, timeout: 600_000 }, () => {
  it('is found out as well as one that stays, if it gives its viewers nothing', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4, segments: 40, bytes: 200 }) });
    // It reads the public list. While it is not on it, whoever asks must be a test, and is served. On the list it takes tickets
    // and gives nothing, and moves after ten minutes: what it has failed until then is forgotten.
    let on = false;
    const m = await mover(clean, c, { first: (req, res) => {
      const ticket = req.headers['x-ppk-ticket'];
      if (typeof ticket !== 'string' || !on) return saysNothing(req, res);
      if (!servesPaid(m)) return res.writeHead(409).end(NO_CAPACITY), true;
      return m.got.push(ticket), res.writeHead(502).end(), true;
    } });
    const agent = await c.agent(DEFAULT_POLICY, { sats: 5000 });
    // Four days, a request a minute while it is on the list.
    let [asked, served, minutes, first] = [0, 0, 0, 0];
    for (let i = 1; i <= 4 * 1440; i++) {
      later(MINUTE);
      await agent.tick();
      if (!first && c.log.some((x) => /dropped: passed/.test(x))) first = i / 1440;
      on = (await listed(c)).includes(m.pubkey);
      if (!on) continue;
      asked++, (served += Number((await use(c, { url: m.at(), pubkey: m.pubkey }, i)) === 200));
      if (++minutes % 10 === 0) (on = false), await m.move();
    }
    const drops = c.log.filter((x) => /dropped: passed/.test(x)).length;
    t.diagnostic(`in four days it had ${m.moves()} new addresses; ${served} of ${asked} requests served; paid ${await m.purse.balance} sat; dropped ${drops} times${first ? `, first after ${first.toFixed(1)} days` : ''}`);
    assert.ok(asked >= 10 && served === 0, 'control: it is on the list, and serves nobody');
    assert.ok(asked <= 300, 'its failed tests are forgotten at each new address, so it is never dropped');
  });

  it('does not have the budget of the day spent on its tests', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4, segments: 40 }) });
    let room = '{}';
    const m = await mover(clean, c, { first: (req, res) => req.url === '/capacity' && req.method === 'GET' && (res.writeHead(200).end(room), true) });
    const agent = await c.agent(DEFAULT_POLICY, { sats: 5000 });
    const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
    for (let i = 0; i < 300 && !s()?.retained; i++) later(5 * MINUTE), await agent.tick();
    // Viewers use it once. Then it has no room, and its time runs out.
    for (let i = 0; i < 10; i++) assert.equal(await use(c, m, i), 200);
    room = '{"room":0}';
    for (let i = 0; i < 8 * 24; i++) later(HOUR), await agent.tick();
    const cost = async (days: number, every: number) => {
      const before = agent.wallet.balance;
      for (let i = 1; i <= days * 288; i++) {
        later(5 * MINUTE);
        if (every && i % (every / 5) === 0) await m.move();
        await agent.tick();
      }
      return (before - agent.wallet.balance) / days;
    };
    const [stays, moves] = [await cost(3, 0), await cost(3, 60)];
    t.diagnostic(`it has no room, and is not on the list. Its tests cost ${stays.toFixed(0)} sat a day while it stays where it is, ${moves.toFixed(0)} with a new address every hour, of a budget of ${DEFAULT_POLICY.budgetPerDay}`);
    assert.ok(stays <= 40, 'control: little is spent on it');
    assert.ok(moves <= DEFAULT_POLICY.budgetPerDay / 2, 'at each new address three tests come at once, bought with tokens: nothing is left for those that serve viewers');
  });
});

describe('a seeder that was away for longer than a day', { skip: noMint, timeout: 300_000 }, () => {
  it('is tested again as soon as its rest is over, whatever was planned for it before', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4, segments: 40 }) });
    let away = false;
    const m = await hostile(c.video, { first: (req, res) => (away ? (res.destroy(), true) : saysNothing(req, res)) });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 90 * DAY }));
    const agent = await c.agent(DEFAULT_POLICY, { sats: 1000 });
    const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
    // Hardly used, and so hardly tested: until its next test is planned for days later (three weeks at most).
    for (let h = 0; h < 21 * 24 && !(s()?.retained && s()!.recent.length > 3 && s()!.nextTest > now() + 4 * DAY); h++) {
      later(HOUR);
      await agent.tick();
      if (h % 24 === 12 && (s()?.retained?.left ?? 0) > 0) assert.equal(await use(c, m, h), 200);
    }
    for (let i = 0; i < 48 && !(await listed(c)).length; i++) later(HOUR), await agent.tick();
    assert.ok((await listed(c)).includes(m.pubkey), 'control: on the list');
    const planned = (s()!.nextTest - now()) / HOUR;
    away = true;
    let hours = 0;
    for (; hours < 26; hours += 0.5) later(HOUR / 2), await agent.tick();
    assert.ok(c.log.some((x) => /away for a day/.test(x)), 'control: dropped after a day');
    away = false;
    for (; hours < 10 * 24 && !(await listed(c)).length; hours += 0.5) later(HOUR / 2), await agent.tick();
    t.diagnostic(`its next test was planned for ${planned.toFixed(0)} hours later; away for 26 hours, and left alone for a day after it was dropped: on the list again ${hours} hours after it went away`);
    assert.ok(hours < 60, 'it is well, and has to wait for a test that was planned while it was on the list');
  });
});
