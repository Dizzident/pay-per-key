/**
 * REVIEWRET4.md, the creator's agent, left alone for weeks: short outages of
 * honest seeders, places held by seeders that are on no list, videos taken
 * for quiet that are watched, and money promised and not paid. Each test says
 * what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson } from '../src/lib/canonical.ts';
import { generateCreatorKeys, signEd25519 } from '../src/lib/crypto.ts';
import type { LiveEntry, LiveStart, LiveWindow, Signed } from '../src/lib/live.ts';
import { ownTicket, ticketHeader, ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { NO_CAPACITY } from '../src/tube/capacity.ts';
import { KIND } from '../src/tube/nostr.ts';
import { parseRecord, parseRetainerList } from '../src/tube/retainer-events.ts';
import { DEFAULT_POLICY, ownStreams } from '../src/tube/retainer.ts';
import { MINT, Cleanup, bodyOf, hostile, makeVideo, noMint, now, offer, setup, sha, type Video } from './reviewret-lib.ts';

type Ctx = Awaited<ReturnType<typeof setup>>;
type Bad = Awaited<ReturnType<typeof hostile>>;
const [DAY, HOUR] = [86_400, 3600];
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
const clock = (clean: Cleanup) => {
  const real = Date.now;
  let ahead = 0;
  Date.now = () => real() + ahead;
  clean.add(() => void (Date.now = real));
  return (sec: number) => void (ahead += sec * 1000);
};
/** `GET /capacity` says nothing of itself (any answer will do). */
const saysNothing = (req: { url?: string; method?: string }, res: { writeHead(n: number): { end(x: string): unknown } }) => req.url === '/capacity' && req.method === 'GET' && (res.writeHead(200).end('{}'), true);

describe('an honest seeder', { skip: noMint, timeout: 300_000 }, () => {
  it('that was away for ten minutes is still on the list afterwards, with what it was paid ahead', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4 }) });
    let away = false;
    const m = await hostile(c.video, { first: (req, res) => (away ? (res.destroy(), true) : saysNothing(req, res)) });
    clean.add(m.close);
    // Its offers are good for five minutes, and made anew before that, as the seeder's here.
    const hello = () => c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 300 }));
    await hello();
    const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 1000 }, { sats: 2500 });
    const s = () => agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
    // A week in which viewers use it, and it passes every test.
    for (let h = 0; h < 7 * 24; h++) {
      later(HOUR);
      await hello();
      await agent.tick();
      if (s().retained) for (let i = 0; i < 3; i++) assert.equal(await use(c, m, i), 200);
    }
    await agent.tick();
    const [left, run, tests, passed] = [s().retained!.left, s().loyal!, s().recent.length, s().recent.filter((x) => x.ok).length];
    assert.deepEqual([await listed(c), passed], [[m.pubkey], tests], 'control: on the list, and it never failed a test');
    // It is switched off and on again: a new kernel, a power cut. The agent looks once a minute.
    away = true;
    let dropped = 0;
    for (let min = 1; min <= 10; min++) {
      later(60);
      await agent.tick();
      if (!dropped && !s().retained) dropped = min;
    }
    away = false;
    await hello();
    for (let i = 0; i < 5; i++) later(60), await agent.tick();
    const [soon, rest] = [await listed(c), Math.round((s().restUntil - now()) / HOUR)];
    for (let h = 0; h < 48; h++) later(HOUR), await hello(), await agent.tick();
    t.diagnostic(`two days later: ${s().retained ? `on the list again, with ${s().retained!.left} paid for ahead and ${(s().loyal?.earned ?? 0) / 1000} sat of bonus earned` : 'not on the list'}; of the ${left} it had been paid for before, the agent knows ${s().retained && s().retained!.left >= left - 40 ? 'still' : 'nothing any more'}`);
    t.diagnostic(`before: ${passed} of its last ${tests} tests passed, ${s().delivered} segments delivered, ${left} paid for and not used yet, ${run.earned / 1000} sat of bonus earned. ${dropped ? `Dropped after ${dropped} minutes: ${c.log.filter((x) => /dropped/.test(x)).join('; ')}; left alone for another ${rest} hours` : 'Not dropped'}`);
    assert.deepEqual(soon, [m.pubkey], 'RETAINERS.md: "An outage of the mint, the relays or the seeder is waited for, not held against anyone"');
  });

  it('is paid its bonus, also if purchases use up the budget every day', async (t) => {
    const paid = async (budgetPerDay: number) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const later = clock(clean);
      const c = await setup(clean, { video: makeVideo({ price: 4 }) });
      let bonus = 0;
      const m = await hostile(c.video, {
        first: async (req, res) => (req.url === '/capacity/bonus' ? ((bonus += (JSON.parse((await bodyOf(req)).toString()) as { amount: number }).amount), res.writeHead(200).end('{}'), true) : saysNothing(req, res)),
      });
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 90 * DAY }));
      const agent = await c.agent({ firstSegments: 20, maxSegments: 200, minDelivered: 3, testEverySec: 1e6, bonusPct: 20, bonusDays: 3, budgetPerDay }, { sats: 2500 });
      const s = () => agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
      for (let i = 0; i < 2; i++) await agent.tick();
      let segments = 0;
      for (let h = 0; h < 14 * 24; h += 6) {
        // Many viewers: what it was paid for is used up, four times a day.
        for (let n = Math.min(60, s().retained?.left ?? 0); n > 0; n--) assert.equal(await use(c, m, segments++), 200);
        later(6 * HOUR);
        await agent.tick();
      }
      const what = `with ${budgetPerDay} sat a day: ${s().delivered} segments delivered in 14 days, bonus due every 3 days; paid: ${bonus} sat, still owed: ${Math.floor((s().loyal?.earned ?? 0) / 1000)}; said in the log: ${c.log.filter((x) => /bonus/.test(x)).at(-1) ?? 'nothing'}`;
      await clean.run();
      return { bonus, what };
    };
    const [rich, poor] = [await paid(1000), await paid(60)];
    t.diagnostic(`${rich.what}. ${poor.what}`);
    assert.ok(rich.bonus > 0, 'control: paid, if the budget is large');
    assert.ok(poor.bonus > 0, 'purchases come first in every round, and take what a day allows; the bonus waits for a day that never comes');
  });

  it('is paid its bonus, also if it was away for ten minutes just then', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4 }) });
    let away = false;
    let bonus = 0;
    const m = await hostile(c.video, {
      first: async (req, res) => {
        if (away) return res.writeHead(502).end(), true; // (the web server in front of it, while it starts again)
        if (req.url === '/capacity/bonus') {
          const x = JSON.parse((await bodyOf(req)).toString()) as { amount: number; token: string };
          bonus += await m.purse.receive(x.token);
          return res.writeHead(200).end('{}'), true;
        }
        return saysNothing(req, res);
      },
    });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 90 * DAY }));
    const agent = await c.agent({ firstSegments: 20, maxSegments: 200, minDelivered: 3, testEverySec: 1e6, bonusPct: 100, bonusDays: 30, budgetPerDay: 1000 }, { sats: 600 });
    const s = () => agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
    for (let i = 0; i < 2; i++) await agent.tick();
    for (let day = 0; day < 29; day++) {
      if (day % 6 === 0) for (let i = 0; i < 5; i++) assert.equal(await use(c, m, i), 200);
      later(DAY);
      await agent.tick();
    }
    const earned = Math.floor(s().loyal!.earned / 1000);
    assert.ok(earned >= 20 && now() - s().loyal!.since < 30 * DAY, 'control: a bonus is earned, and due tomorrow');
    later(DAY);
    away = true;
    for (let min = 0; min < 10; min++) later(60), await agent.tick();
    away = false;
    for (let day = 0; day < 10; day++) later(DAY), await agent.tick();
    t.diagnostic(`${earned} sat earned in 30 days on the list; paid ten days later: ${bonus}. Still owed by the agent’s own count: ${Math.floor((s().loyal?.earned ?? 0) / 1000)}. ${c.log.filter((x) => /bonus|money/.test(x)).join('; ')}`);
    assert.ok(s().retained, 'control: it was on the list all the time');
    assert.ok(bonus >= earned - 1, 'five tries in five minutes, then the money is taken back, and what was earned is forgotten');
  });
});

describe('a place on the list', { skip: noMint, timeout: 300_000 }, () => {
  it('is not held for weeks by seeders that say "all used", and show no tickets for it', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4 }) });
    // Three, under names that cost nothing. Each passes the first tests and takes the money. From then on it says "no capacity
    // left" to everyone, and its list of tickets cannot be had.
    const ms: Bad[] = [];
    for (let i = 0; i < 3; i++) {
      const m = await hostile(c.video, {
        first: (req, res) => {
          if (req.url?.startsWith('/capacity/tickets/')) return res.writeHead(500).end(), true;
          if (typeof req.headers['x-ppk-ticket'] === 'string') return res.writeHead(409).end(NO_CAPACITY), true;
          return saysNothing(req, res);
        },
      });
      clean.add(m.close);
      ms.push(m);
      await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 90 * DAY }));
    }
    const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 1000 }, { sats: 2500 });
    const st = () => agent.state(c.video.manifest.contentId)?.sellers ?? {};
    for (let i = 0; i < 40 && !ms.every((m) => st()[m.pubkey]?.retained); i++) later(900), await agent.tick();
    assert.ok(ms.every((m) => st()[m.pubkey]!.retained), 'control: all three were chosen');
    // Then an honest one offers the video too.
    const honest = await hostile(c.video, { first: saysNothing });
    clean.add(honest.close);
    await c.pool.publish(offer(honest.sk, c.video, honest.url, { expires: now() + 90 * DAY }));
    const on: number[] = [];
    let there = false;
    while (on.length < 90 && !there) {
      later(8 * HOUR);
      await agent.tick();
      const now3 = await listed(c);
      there = now3.includes(honest.pubkey);
      on.push(now3.length);
    }
    const kept = (await Promise.all(ms.map((m) => m.purse.balance))).reduce((a, b) => a + b, 0);
    t.diagnostic(`on the list at each look, eight hours apart: ${on.join(' ')}. The honest one is on it ${there ? `after ${(on.length / 3).toFixed(1)} days` : 'not in 30 days'}. The three got ${kept} sat and served no viewer; failed tests held against them: ${ms.map((m) => st()[m.pubkey]?.recent.filter((r) => !r.ok).length ?? 0).join(', ')}`);
    assert.ok(there && on.length < 6, 'off the list, never counted as failed, and each still holds one of the three places; when their week is over, the video counts as one that nobody watches');
  });
});

describe('money paid ahead', { skip: noMint, timeout: 300_000 }, () => {
  it('does not grow week by week, where as many watch every day', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4 }) });
    const m = await hostile(c.video, { first: saysNothing });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 200 * DAY }));
    const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 1000 }, { sats: 14_000 });
    const s = () => agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
    for (let i = 0; i < 40 && !agent.state(c.video.manifest.contentId)?.sellers[m.pubkey]?.retained; i++) later(900), await agent.tick();
    // (How it goes depends on where the first purchases, each twice the one before, come to a stop. With 40 a day that is by chance: 3 of 10 runs went well.)
    const [perDay, weeks] = [52, 12];
    const left: number[] = [];
    const began = agent.wallet.balance;
    for (let day = 1; day <= weeks * 7; day++) {
      for (let part = 0; part < 4; part++) {
        for (let i = 0; i < perDay / 4 && s().retained; i++) assert.equal(await use(c, m, i), 200);
        later(6 * HOUR);
        await agent.tick();
      }
      if (day % 14 === 0) left.push(s().retained?.left ?? 0);
    }
    const [week, spent] = [7 * perDay, began - agent.wallet.balance];
    t.diagnostic(`${perDay} segments a day, ${week} a week. Paid for and not used yet, every two weeks: ${left.join(', ')}. In ${weeks} weeks: ${s().delivered} segments delivered, ${spent} sat paid, at 1 sat a segment`);
    assert.ok(s().retained && s().delivered > 5 * week, 'control: on the list all the time');
    assert.ok(left.at(-1)! <= 3 * week, 'when its week is nearly over it is paid for twice what was used, whatever is left: half of it stays there each time, and is lost if the seeder is ever dropped');
  });
});

describe('viewers who come back', { skip: noMint, timeout: 300_000 }, () => {
  it('after half a year find a seeder on the list again: each is tried once more after 90 days, or another has its place', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4 }) });
    const make = async () => {
      const m = await hostile(c.video, { first: saysNothing });
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 400 * DAY }));
      return m;
    };
    const old = [await make(), await make(), await make()];
    const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 1000 }, { sats: 2500 });
    const st = () => agent.state(c.video.manifest.contentId)?.sellers ?? {};
    for (let i = 0; i < 40 && !old.every((m) => st()[m.pubkey]?.retained); i++) later(900), await agent.tick();
    assert.ok(old.every((m) => st()[m.pubkey]?.retained), 'control: three on the list');
    // Nobody watches for 100 days. The three go on offering the video, as before. Then a fourth one offers it too.
    const days = async (n: number) => {
      let on = 0;
      for (let i = 0; i < n * 2; i++) later(12 * HOUR), await agent.tick(), on += Number((await listed(c)).length > 0);
      return on / 2;
    };
    const first = await days(100);
    const orders = old.map((m) => m.orders.length);
    const other = await make();
    const second = await days(80);
    t.diagnostic(`days with somebody on the list: ${first} of the first 100, ${second} of the 80 after them. Purchases from the three: ${old.map((m, i) => `${m.orders.length} (${orders[i]} by day 100)`).join(', ')}; from the one that came on day 100: ${other.orders.length}`);
    assert.ok(old.every((m) => m.orders.length >= 1) && first >= 5, 'control: bought from once each, for a week');
    assert.ok(second > 0, 'RETAINERS.md: "After 90 days it is tried once more itself, since a video may find its viewers late"');
  });

  it('every day do not lose their seeder to three that nobody used, months ago, and that are never bought from again', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4 }) });
    const make = async () => {
      const m = await hostile(c.video, { first: saysNothing });
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 400 * DAY }));
      return m;
    };
    const old = [await make(), await make(), await make()];
    const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 1000 }, { sats: 20_000 });
    const st = () => agent.state(c.video.manifest.contentId)?.sellers ?? {};
    for (let i = 0; i < 40 && !old.every((m) => st()[m.pubkey]?.retained); i++) later(900), await agent.tick();
    assert.ok(old.every((m) => st()[m.pubkey]?.retained), 'control: three on the list');
    // Nobody watches in the first month. Then a fourth one offers it, and viewers come: 12 segments a day, all from the fourth.
    for (let i = 0; i < 60; i++) later(12 * HOUR), await agent.tick();
    const other = await make();
    const at: number[] = [];
    let served = 0;
    const passes = (m: Bad) => `${st()[m.pubkey]?.recent.filter((x) => x.ok).length}/${st()[m.pubkey]?.recent.length}`;
    let last = '';
    for (let day = 31; day <= 210; day++) {
      let on = false;
      for (let part = 0; part < 2; part++) {
        if ((await listed(c)).includes(other.pubkey)) {
          on = true;
          for (let i = 0; i < 6; i++) if ((await use(c, other, i)) === 200) served++;
        }
        later(12 * HOUR);
        await agent.tick();
      }
      if (on) {
        at.push(day);
        last = `tests passed then: the three ${old.map(passes).join(', ')}, the fourth ${passes(other)}`;
      }
    }
    const [before, after] = [at.filter((d) => d > 35 && d <= 90).length, at.filter((d) => d > 190).length];
    t.diagnostic(`the fourth served ${served} segments. It was on the list on ${before} of the days 36 to 90, on ${after} of the days 191 to 210, last on day ${at.at(-1)} (${last}). Purchases in all this time: from the three ${old.map((m) => m.orders.length).join(', ')}, from the fourth ${other.orders.length}. Left in the agent’s wallet: ${agent.wallet.balance} sat`);
    assert.ok(agent.wallet.balance > 2000 && agent.wallet.balance < 20_000, 'control: there is money');
    assert.ok(before >= 50, 'control: on the list, and used, for two months');
    assert.ok(after >= 18, 'after 90 days the three count for the places again, but nothing is bought from them: they keep the places, and the one that viewers use is not bought from any more');
  });

  it('after two quiet weeks find a retained seeder again, if some served them every day before', async (t) => {
    /** Three seeders, used every day for two weeks; then nobody watches for a while; then viewers come every day again. */
    const pause = async (days: number) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const later = clock(clean);
      const c = await setup(clean, { video: makeVideo({ price: 4 }) });
      const ms: Bad[] = [];
      for (let i = 0; i < 3; i++) {
        const m = await hostile(c.video, { first: saysNothing });
        clean.add(m.close);
        ms.push(m);
        await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 200 * DAY }));
      }
      const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 1000 }, { sats: 2500 });
      const st = () => agent.state(c.video.manifest.contentId)?.sellers ?? {};
      /** One day: whoever is on the list is used, if anybody watches. */
      const day = async (watched: boolean) => {
        const on = await listed(c);
        if (watched) for (const m of ms) if (on.includes(m.pubkey)) for (let i = 0; i < 4; i++) await use(c, m, i);
        for (let i = 0; i < 4; i++) later(6 * HOUR), await agent.tick();
        return on.length;
      };
      for (let d = 0; d < 14; d++) await day(true);
      assert.equal((await listed(c)).length, 3, 'control: three on the list');
      const delivered = ms.map((m) => st()[m.pubkey]!.delivered);
      assert.ok(delivered.every((n) => n >= 40), 'control: each served viewers for two weeks');
      for (let d = 0; d < days; d++) await day(false);
      let without = 0;
      while (without < 40 && !(await day(true))) without++;
      const what = `a pause of ${days} days, after ${delivered.join(', ')} segments delivered: afterwards viewers found nobody on the list for ${without === 40 ? 'at least 40' : without} days`;
      await clean.run();
      return { without, what };
    };
    const [short, long] = [await pause(4), await pause(16)];
    t.diagnostic(`${short.what}; ${long.what}`);
    assert.ok(short.without <= 1, 'control: after four quiet days they are still there');
    assert.ok(long.without <= 7, 'one purchase that nobody used, and a seeder is not bought from for 90 days, whatever it delivered before; and with three such, nobody else for 14');
  });
});

/** A live stream in a creator's folder, as `npm run tube:live` leaves it: twelve segments, and `more()` of them later. */
async function onAir(root: string) {
  const keys = generateCreatorKeys();
  const streamId = randomBytes(16).toString('hex');
  const sign = <T>(body: T): Signed<T> => ({ body, signature: signEd25519(canonicalJson(body), keys.privateKeyPem) });
  const start = sign<LiveStart>({ version: 1, type: 'live-start', streamId, title: 'on air', creator: keys.publicKey, keyServer: 'http://127.0.0.1:1', unit: 'sat', mints: [MINT], startedAt: new Date().toISOString(), segmentSeconds: 4, price: 4 });
  const blobs = new Map<string, Buffer>();
  const entries: Signed<LiveEntry>[] = [];
  const dir = join(root, 'public', streamId);
  const more = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const b = randomBytes(1000);
      blobs.set(sha(b), b);
      entries.push(sign<LiveEntry>({ type: 'live-entry', streamId, index: entries.length, duration: 4, iv: '00'.repeat(16), cipherSha256: sha(b), plainSha256: sha(randomBytes(8)), madeAt: now() }));
    }
    await writeFile(join(dir, 'live.json'), JSON.stringify({ start, entries: entries.slice(-30) } satisfies LiveWindow));
    await touch();
  };
  /** Written just now, by the clock of the test. */
  const touch = () => utimes(join(dir, 'live.json'), Date.now() / 1000, Date.now() / 1000);
  const raw = Buffer.from(JSON.stringify(start));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'start.json'), raw);
  await more(12);
  const video = { manifest: { contentId: streamId, get segments() { return entries.map((e) => e.body); } }, manifestSha256: sha(raw), blobs, keys: [] } as unknown as Video;
  return { video, more, touch };
}

describe('a live stream', { skip: noMint, timeout: 120_000 }, () => {
  it('that was interrupted for two hours is settled when it is really over', async (t) => {
    const settled = async (pause: number) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const later = clock(clean);
      const c = await setup(clean);
      const live = await onAir(c.root);
      const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
      clean.add(() => mirror.close());
      let bonus = 0;
      const m = await hostile(live.video, {
        first: async (req, res) => (req.url === '/capacity/bonus' ? ((bonus += (JSON.parse((await bodyOf(req)).toString()) as { amount: number }).amount), res.writeHead(200).end('{}'), true) : saysNothing(req, res)),
      });
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, live.video, m.url, { expires: now() + 5 * DAY }));
      const agent = await c.agent({ liveSegments: 30, maxSegments: 60, bonusPct: 100, minDelivered: 3, budgetPerDay: 1000 }, { videos: () => ownStreams(c.root, [mirror.url]), sats: 400 });
      const s = () => agent.state(live.video.manifest.contentId)?.sellers[m.pubkey];
      const watch = async (n: number) => {
        for (let i = 0; i < n; i++) assert.equal(await use(c, m, i, live.video), 200);
      };
      /** On air for ten minutes: seen by the agent once a minute. */
      const air = async () => {
        for (let i = 0; i < 10; i++) later(60), await live.more(2), await agent.tick();
      };
      const recorded = async () => (await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [c.creator] }])).events.flatMap((ev) => parseRecord(ev)?.sellers ?? []).reduce((n, x) => n + x.delivered, 0);
      await air();
      assert.ok(s()?.retained, 'control: retained for the stream');
      await watch(5);
      await agent.tick();
      // The creator's line fails; the stream goes on afterwards.
      for (let sec = 0; sec < pause; sec += 300) later(300), await agent.tick();
      const [before, paid] = [await recorded(), bonus];
      await air();
      assert.ok(s()?.retained, 'control: retained after the interruption too');
      await watch(7);
      later(5), await live.touch();
      await agent.tick();
      // And now it is over.
      for (let i = 0; i < 40; i++) later(300), await agent.tick();
      const got = { recorded: (await recorded()) - before, bonus: bonus - paid, on: (await listed(c, live.video)).length };
      const what = `interrupted for ${pause / 60} minutes: of the 7 segments after it ${got.recorded} are on the record and ${got.bonus} paid as bonus; still on the list three hours after the end: ${got.on}`;
      await clean.run();
      return { ...got, what };
    };
    const [short, long] = [await settled(1800), await settled(7200)];
    t.diagnostic(`${short.what}; ${long.what}`);
    assert.deepEqual([short.recorded, short.bonus, short.on], [7, 7, 0], 'control: after half an hour');
    assert.deepEqual([long.recorded, long.bonus, long.on], [7, 7, 0], 'an hour after its first end it counts as settled, and is never looked at again once it really ends');
  });

  it('around the clock has a retained seeder again soon after two days without viewers', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean);
    const live = await onAir(c.root);
    const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
    clean.add(() => mirror.close());
    const m = await hostile(live.video, { first: saysNothing });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, live.video, m.url, { expires: now() + 60 * DAY }));
    const agent = await c.agent({ ...DEFAULT_POLICY, minTests: 1, budgetPerDay: 1000 }, { videos: () => ownStreams(c.root, [mirror.url]), sats: 1000 });
    const s = () => agent.state(live.video.manifest.contentId)?.sellers[m.pubkey];
    /** One hour on air. True if a viewer found a seeder on the list, and was served. */
    const hour = async (watched: boolean) => {
      const on = (await listed(c, live.video)).includes(m.pubkey);
      if (watched && on) for (let i = 0; i < 2; i++) assert.equal(await use(c, m, live.video.manifest.segments.length - 1 - i, live.video), 200);
      for (let i = 0; i < 4; i++) later(900), await live.more(1), await agent.tick();
      return on;
    };
    for (let h = 0; h < 48; h++) await hour(true);
    assert.ok(s()?.retained && s()!.delivered > 60, 'control: two days on the list, and used');
    for (let h = 0; h < 54; h++) await hour(false);
    let without = 0;
    while (without < 24 * 7 && !(await hour(true))) without++;
    t.diagnostic(`${s()!.delivered} segments delivered in two days; then 54 hours without a viewer; after that nobody was on the list for ${without === 24 * 7 ? 'at least 7 days' : `${without} hours`}`);
    assert.ok(without <= 24, 'capacity for a stream lasts a day, so a day or two without viewers count as "nobody used it": out for 90 days');
  });

  it('does not keep a seeder on its list that never has the newest segments, which are what viewers ask for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean);
    const live = await onAir(c.root);
    const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
    clean.add(() => mirror.close());
    // The two newest: "not here". (The page plays two segments behind the newest, and loads each new one as soon as it is listed.) It shows the creator all tickets.
    const m = await hostile(live.video, {
      first: (req, res) => {
        const ticket = req.headers['x-ppk-ticket'];
        if (typeof ticket !== 'string' || !live.video.manifest.segments.slice(-2).some((x) => req.url === `/${x.cipherSha256}`)) return saysNothing(req, res);
        if (!m.got.includes(ticket)) m.got.push(ticket);
        return res.writeHead(404).end(), true;
      },
    });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, live.video, m.url, { expires: now() + 5 * DAY }));
    const agent = await c.agent({ liveSegments: 60, maxSegments: 500, testSegments: DEFAULT_POLICY.testSegments, budgetPerDay: 1000 }, { videos: () => ownStreams(c.root, [mirror.url]), sats: 800 });
    const s = () => agent.state(live.video.manifest.contentId)?.sellers[m.pubkey];
    const got = { wanted: 0, served: 0 };
    for (let i = 0; i < 60; i++) {
      later(4), await live.more(1);
      if (s()?.retained && i % 2) got.wanted++, got.served += Number((await use(c, m, live.video.manifest.segments.length - 1, live.video)) === 200);
      if (i % 3 === 0) await agent.tick();
    }
    t.diagnostic(`viewers asked it ${got.wanted} times for the newest segment and got ${got.served}. Tests: ${s()!.passed} of ${s()!.tests} passed. It is credited with ${s()!.delivered} segments delivered, was paid ${await m.purse.balance} sat, and is ${s()!.retained ? 'still on the list' : 'off the list'}`);
    assert.ok(got.wanted >= 5 && !got.served && s()!.tests >= 1, 'control: its viewers got nothing, and it was tested');
    assert.ok(!s()!.retained, 'tests of a stream leave out its two newest segments, so they never see what viewers see');
  });
});
