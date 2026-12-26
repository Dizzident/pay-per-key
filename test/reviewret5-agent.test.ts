/**
 * REVIEWRET5.md, the creator's agent, left alone: outages that are none, and
 * outages that are not seen as such. Each test says what should hold.
 * Needs a test mint (PPK_MINT).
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
import { NO_CAPACITY } from '../src/tube/capacity.ts';
import { KIND } from '../src/tube/nostr.ts';
import { parseRetainerList } from '../src/tube/retainer-events.ts';
import { DEFAULT_POLICY, ownStreams } from '../src/tube/retainer.ts';
import { MINT, Cleanup, bodyOf, hostile, makeVideo, noMint, now, offer, setup, sha, type Video } from './reviewret-lib.ts';

type Ctx = Awaited<ReturnType<typeof setup>>;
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

describe('a seeder that fails', { skip: noMint, timeout: 300_000 }, () => {
  it('two of three viewers is found out, also if it lets its offer run out', async (t) => {
    const week = async (renews: boolean) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const later = clock(clean);
      const c = await setup(clean, { video: makeVideo({ price: 4 }) });
      let bad = false;
      // "502", as from a web server whose program is away, for two of three requests with a ticket. Its list of tickets can be read all the time.
      const m = await hostile(c.video, { first: (req, res) => (bad && typeof req.headers['x-ppk-ticket'] === 'string' && Math.random() < 2 / 3 ? (res.writeHead(502).end(), true) : saysNothing(req, res)) });
      clean.add(m.close);
      const hello = () => c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 300 }));
      await hello();
      const agent = await c.agent({ ...DEFAULT_POLICY, firstSegments: 400, budgetPerDay: 1000 }, { sats: 2500 });
      const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
      for (let i = 0; i < 40 && !s()?.retained; i++) later(600), await hello(), await agent.tick();
      assert.ok(s()?.retained, 'control: retained');
      // (With viewers, until it is tested as often as one that has some.)
      for (let i = 0; i < 15 * 24 * 6 && (i < 6 * 24 || s()!.recent.length < 6 || s()!.nextTest > now() + DAY); i++) {
        later(600), await hello(), await agent.tick();
        if (i % 6 === 0) assert.equal(await use(c, m, i), 200);
      }
      assert.ok(s()?.retained && s()!.recent.every((x) => x.ok), 'control: a day later too, and it passed every test');
      bad = true;
      const got = { on: 0, looks: 0, wanted: 0, served: 0 };
      for (let i = 0; i < 5 * 24 * 4; i++) {
        later(900);
        if (renews) await hello();
        await agent.tick();
        const on = (await listed(c)).includes(m.pubkey);
        got.looks++, (got.on += Number(on));
        if (on) got.wanted++, (got.served += Number((await use(c, m, i)) === 200));
      }
      const [failed, dropped] = [s()!.tests - s()!.passed, c.log.filter((x) => /dropped/.test(x)).length];
      const what = `${renews ? 'its offer renewed' : 'its offer run out'}: on the list in ${got.on} of ${got.looks} looks; ${got.wanted} viewers asked it, ${got.served} were served; tests by the agent’s count: ${s()!.passed} of ${s()!.tests} passed; dropped ${dropped} times`;
      await clean.run();
      return { ...got, failed, dropped, what };
    };
    const [renewed, silent] = [await week(true), await week(false)];
    t.diagnostic(`${renewed.what}. ${silent.what}`);
    assert.ok(renewed.dropped >= 1 && renewed.failed >= 2, 'control: while its offer is good, failed tests are counted, and it is dropped');
    assert.ok(silent.dropped >= 1 || (silent.wanted > 50 && silent.served < silent.wanted / 2), 'control: if it is not dropped, it is on the list for a good part of the time, and most of its viewers get nothing');
    assert.ok(silent.dropped >= 1 || silent.failed >= 2, 'a test that fails while its offer has run out counts for nothing, though it answers the agent all the time; the next one that passes puts it on the list again');
  });
});

describe('a seeder that keeps the tickets of its viewers and gives them nothing', { skip: noMint, timeout: 600_000 }, () => {
  it('is found out within a day, also if it is new and had no viewer in its first hours', async (t) => {
    /** `isNew`: it goes bad four hours after it was retained, and its first viewers come then. Otherwise viewers used it for days before, and it is tested every four hours. */
    const cheat = async (isNew: boolean) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const later = clock(clean);
      const c = await setup(clean, { video: makeVideo({ price: 4 }) });
      let bad = false;
      const m = await hostile(c.video, {
        first: (req, res) => {
          const ticket = req.headers['x-ppk-ticket'];
          if (!bad || typeof ticket !== 'string') return saysNothing(req, res);
          if (!m.got.includes(ticket)) m.got.push(ticket);
          return res.writeHead(502).end(), true;
        },
      });
      clean.add(m.close);
      const agent = await c.agent(DEFAULT_POLICY, { sats: 3000 });
      const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
      const round = async (sec: number) => (later(sec), await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 1900 })), await agent.tick());
      let [wanted, i] = [0, 0];
      /** Half an hour. (A request every quarter of an hour, 96 a day, while it is on the list: the budget of a day is enough for that, so it is not what decides here.) */
      const halfHour = async (used = true) => {
        for (let k = 0; k < 2; k++) {
          if (used && (s()?.retained?.left ?? 0) > 0) wanted++, assert.equal(await use(c, m, i++), bad ? 502 : 200);
          await round(900);
        }
      };
      for (let k = 0; k < 40 && !s()?.retained; k++) await round(600);
      assert.ok(s()?.retained, 'control: retained');
      if (isNew) for (let k = 0; k < 8; k++) await halfHour(false);
      else for (let k = 0; k < 30 * 48 && (s()!.recent.length < 6 || s()!.nextTest > now() + DAY); k++) await halfHour();
      assert.ok(s()?.retained && s()!.recent.every((x) => x.ok), 'control: retained still, and it passed every test');
      const [paid, delivered] = [await m.purse.balance, s()!.delivered];
      [bad, wanted] = [true, 0];
      for (let h = 0; h < 7 * 24 && s()?.retained; h += 0.5) await halfHour();
      const end = { hours: wanted / 4, never: !!s()?.retained, wanted, paid: (await m.purse.balance) - paid, credited: s()!.delivered - delivered };
      await clean.run();
      return end;
    };
    const all: Record<'known' | 'new', Awaited<ReturnType<typeof cheat>>[]> = { known: [], new: [] };
    // (When tests come is chance: so several of each.)
    for (let i = 0; i < 5; i++) all.known.push(await cheat(false)), all.new.push(await cheat(true));
    const usual = all.known.map((x) => x.hours).sort((a, b) => a - b)[2]!;
    const mean = all.new.reduce((n, x) => n + x.hours, 0) / 5;
    const say = (a: (typeof all)['new']) => `on the list for another ${a.map((x) => `${x.hours}${x.never ? ' (not dropped in seven days)' : ''}`).join(', ')} hours; its viewers asked for ${a.map((x) => x.wanted).join(', ')} segments and got none, ${a.map((x) => x.credited).join(', ')} are credited to it; it was paid ${a.map((x) => x.paid).join(', ')} sat meanwhile`;
    t.diagnostic(`used for days before: ${say(all.known)}. New: ${say(all.new)}`);
    assert.ok(usual < 36, 'control: one in use is tested every four hours, and dropped after the second or third failure');
    assert.ok(mean < 24, 'the next test of one that nobody uses is planned 24 times later than usual, and that is not changed when viewers come: for days it is paid more and more, and not tested');
  });
});

describe('a seeder that serves whoever pays, and refuses tickets', { skip: noMint, timeout: 600_000 }, () => {
  it('is found out, also where viewers use up the budget of a day within minutes', async (t) => {
    /** Ten days; so many requests of viewers a minute, at any time of the day. (A page leaves a seeder after three failures in a row, so a viewer makes three.) */
    const cheat = async (perMinute: number) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const later = clock(clean);
      const c = await setup(clean, { video: makeVideo({ price: 4 }) });
      const m = await hostile(c.video, {
        first: (req, res) => {
          const ticket = req.headers['x-ppk-ticket'];
          if (typeof ticket !== 'string') return saysNothing(req, res);
          if (m.got.length >= m.orders.reduce((n, x) => n + x.segments, 0)) return res.writeHead(409).end(NO_CAPACITY), true; // (as an honest one that has nothing left)
          if (!m.got.includes(ticket)) m.got.push(ticket);
          return res.writeHead(502).end(), true;
        },
      });
      clean.add(m.close);
      const agent = await c.agent(DEFAULT_POLICY, { sats: 4000 });
      const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
      let [asked, onList] = [0, 0];
      for (let min = 0; min < 10 * 1440; ) {
        const left = s()?.retained?.left ?? 0;
        const on = left > 0 && (await listed(c)).includes(m.pubkey);
        // (A look every ten seconds while viewers use it: more than in reality. Else, to save time, every ten minutes.)
        const step = on && perMinute >= 1 ? 1 / 6 : 10;
        if (on) for (let n = Math.min(left, Math.round(perMinute * step)); n > 0; n--) asked++, assert.notEqual(await use(c, m, n), 200);
        if (on) onList += step;
        later(60 * step), (min += step);
        await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 700 }));
        await agent.tick();
      }
      const drops = c.log.filter((x) => /dropped/.test(x));
      const paid = await m.purse.balance;
      const tokens = m.log.filter((x) => x.what === 'token').length;
      const what = `${Math.round(perMinute * 1440)} requests a day, of ${Math.round(perMinute * 480)} viewers: in ten days it was on the list for ${(onList / 60).toFixed(1)} hours, was asked for ${asked} segments and served none; it was paid ${paid} sat and dropped ${drops.length} times${drops.length ? ` (first: ${drops[0]})` : ''}. ${tokens} tests were bought with a token`;
      await clean.run();
      return { paid, what };
    };
    const [few, many] = [await cheat(0.1), await cheat(12)];
    t.diagnostic(`${few.what}. ${many.what}`);
    assert.ok(few.paid < 900, 'control: where the budget is enough, it is found out, and is paid little');
    assert.ok(many.paid < 1000, 'while nothing is left of what it was paid for, a test would have to be bought with a token, and there is no budget left for that: tests that fall due then are left out, and never made up for. So it is not tested in the few minutes a day in which it has viewers, and is paid the whole budget every day');
  });
});

describe('an honest seeder', { skip: noMint, timeout: 300_000 }, () => {
  it('that was off for ten minutes keeps its place, also if it needs five more to look through its files', async (t) => {
    /** `minutes`: how long it says "not seeding this (yet)" after it is back. That is what the seeder here says until it has read and checked every file of a video again. */
    const reboot = async (minutes: number) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const later = clock(clean);
      const c = await setup(clean, { video: makeVideo({ price: 4 }) });
      let [away, checking] = [false, false];
      const m = await hostile(c.video, {
        first: (req, res) => {
          if (away) return res.destroy(), true;
          if (checking && /^\/[0-9a-f]{64}/.test(req.url ?? '')) return res.writeHead(404).end('not seeding this (yet)'), true;
          return saysNothing(req, res);
        },
      });
      clean.add(m.close);
      const hello = () => c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 300 }));
      await hello();
      const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 1000 }, { sats: 2500 });
      const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
      for (let h = 0; h < 7 * 24; h++) {
        later(HOUR);
        await hello();
        await agent.tick();
        if (s()?.retained) for (let i = 0; i < 3; i++) assert.equal(await use(c, m, i), 200);
      }
      await agent.tick();
      const [left, tests] = [s()!.retained!.left, s()!.recent.length];
      assert.deepEqual([await listed(c), s()!.recent.every((x) => x.ok), tests >= 3], [[m.pubkey], true, true], 'control: on the list, and it never failed a test');
      away = true;
      for (let min = 0; min < 10; min++) later(60), await agent.tick();
      [away, checking] = [false, true];
      for (let min = 0; min < minutes; min++) later(60), await agent.tick();
      checking = false;
      await hello();
      for (let i = 0; i < 5; i++) later(60), await agent.tick();
      const got = { on: (await listed(c)).includes(m.pubkey), left: s()!.retained?.left ?? 0, before: left };
      const what = `off for ten minutes, then ${minutes} to look through its files: five minutes later it was ${got.on ? 'on the list again' : 'not on the list'}, with ${got.left} of the ${left} segments paid for before (until then it had passed all of its last ${tests} tests)${c.log.filter((x) => /dropped/.test(x)).map((x) => ` (${x}; tested again in ${Math.round((s()!.restUntil - now()) / HOUR)} hours)`).join('')}`;
      await clean.run();
      return { ...got, what };
    };
    const [quick, slow] = [await reboot(0), await reboot(5)];
    t.diagnostic(`${quick.what}. ${slow.what}`);
    assert.ok(quick.on && quick.left >= quick.before - 30, 'control: with no files to look through');
    assert.ok(slow.on && slow.left >= slow.before - 30, 'RETAINERS.md: "It is back, with all it was paid for, as soon as it passes a test. After a day it is dropped." But while it is away it is tested in every round, and three "not here (yet)" drop it');
  });

  it('that cannot be reached for 20 hours is off the list at once, and back with all it was paid for, also if its offers go on', async (t) => {
    /** Used every day for a week; then nothing gets through to it for 20 hours: a tunnel or a port forward is gone, a certificate has run out. Its program runs. */
    const outage = async (offersGoOn: boolean) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const later = clock(clean);
      const c = await setup(clean, { video: makeVideo({ price: 4 }) });
      let away = false;
      const m = await hostile(c.video, { first: (req, res) => (away ? (res.destroy(), true) : saysNothing(req, res)) });
      clean.add(m.close);
      const hello = () => c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 300 }));
      await hello();
      const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 1000 }, { sats: 2500 });
      const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
      for (let h = 0; h < 7 * 24; h++) {
        later(HOUR);
        await hello();
        await agent.tick();
        if (s()?.retained) for (let i = 0; i < 3; i++) assert.equal(await use(c, m, i), 200);
      }
      await agent.tick();
      const left = s()!.retained!.left;
      assert.deepEqual([await listed(c), s()!.recent.every((x) => x.ok)], [[m.pubkey], true], 'control: on the list, and it never failed a test');
      away = true;
      const asked = m.log.filter((x) => x.what === 'collect').length;
      let on = 0;
      for (let min = 1; min <= 20 * 60; min += 5) {
        later(300);
        if (offersGoOn) await hello();
        await agent.tick();
        if ((await listed(c)).includes(m.pubkey)) on = min + 4;
      }
      const inVain = m.log.filter((x) => x.what === 'collect').length - asked;
      away = false;
      for (let i = 0; i < 5; i++) later(60), await hello(), await agent.tick();
      const got = { on, back: (await listed(c)).includes(m.pubkey), left: s()!.retained?.left ?? 0, before: left };
      const what = `${offersGoOn ? 'its offers went on' : 'no offers either'}: the agent asked for its tickets ${inVain} times in vain; it was on the list for ${on} minutes of the 20 hours; five minutes after them it was ${got.back ? 'on the list again' : 'not on the list'}, with ${got.left} of the ${left} segments paid for before${c.log.filter((x) => /dropped/.test(x)).map((x) => ` (${x})`).join('')}`;
      await clean.run();
      return { ...got, what };
    };
    const [silent, offering] = [await outage(false), await outage(true)];
    t.diagnostic(`${silent.what}. ${offering.what}`);
    assert.ok(silent.on <= 5 && silent.back && silent.left >= silent.before - 30, 'control: without offers it is off the list at once, and back with what it was paid for');
    assert.ok(offering.on <= 60, 'RETAINERS.md: "One that goes away is off the list at once". The agent finds every minute that it cannot be reached, and goes on sending viewers there');
    assert.ok(offering.back && offering.left >= offering.before - 30, 'RETAINERS.md: "An outage of … the seeder is waited for, not held against anyone"');
  });
});

describe('viewers of a creator whose budget is just enough', { skip: noMint, timeout: 600_000 }, () => {
  it('do not go without seeders for days when the bonuses of a month are due', async (t) => {
    const run = async (bonusPct: number) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const later = clock(clean);
      const c = await setup(clean, { video: makeVideo({ price: 4 }) });
      let bonus = 0;
      const make = async () => {
        const m = await hostile(c.video, {
          first: async (req, res) => (req.url === '/capacity/bonus' ? ((bonus += (JSON.parse((await bodyOf(req)).toString()) as { amount: number }).amount), res.writeHead(200).end('{}'), true) : saysNothing(req, res)),
        });
        clean.add(m.close);
        await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 200 * DAY }));
        return m;
      };
      const ms = [await make(), await make(), await make()];
      const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 60, bonusPct }, { sats: 4000 });
      const st = () => agent.state(c.video.manifest.contentId)?.sellers ?? {};
      /** Served on each day. Viewers use whatever there is, four times a day. */
      const served: number[] = [];
      let n = 0;
      for (let day = 1; day <= 42; day++) {
        served.push(0);
        for (let part = 0; part < 4; part++) {
          later(6 * HOUR);
          await agent.tick();
          const on = await listed(c);
          for (const m of ms) if (on.includes(m.pubkey)) for (let i = Math.min(30, st()[m.pubkey]?.retained?.left ?? 0); i > 0; i--) served[day - 1]! += Number((await use(c, m, n++)) === 200);
        }
      }
      const last = served.slice(26);
      const what = `${bonusPct}% bonus: segments served on each of the days 27 to 42: ${last.join(' ')}; bonuses paid: ${bonus} sat, with 60 sat a day to spend; wallet: ${agent.wallet.balance}`;
      const got = { without: last.filter((x) => x === 0).length, usual: served.slice(10, 26).reduce((a, b) => a + b, 0) / 16, bonus, balance: agent.wallet.balance, what };
      await clean.run();
      return got;
    };
    const [none, ten] = [await run(0), await run(DEFAULT_POLICY.bonusPct)];
    t.diagnostic(`${none.what}. ${ten.what}`);
    assert.ok(none.without === 0 && none.usual > 30 && ten.usual > 30 && ten.balance > 200, 'control: every day has viewers and seeders, if there is no bonus; and there is money');
    assert.ok(ten.bonus > 100, 'control: the bonuses are paid');
    assert.ok(ten.without <= 1, 'a month’s bonus of 10% is worth three days of deliveries, falls due at once, and is paid before anything is bought: for that time nothing is');
  });
});

/** A live stream in a creator's folder, as `npm run tube:live` leaves it: twelve segments, and `more()` of them later. */
async function onAir(root: string, segmentSeconds: number) {
  const keys = generateCreatorKeys();
  const streamId = randomBytes(16).toString('hex');
  const sign = <T>(body: T): Signed<T> => ({ body, signature: signEd25519(canonicalJson(body), keys.privateKeyPem) });
  const start = sign<LiveStart>({ version: 1, type: 'live-start', streamId, title: 'on air', creator: keys.publicKey, keyServer: 'http://127.0.0.1:1', unit: 'sat', mints: [MINT], startedAt: new Date().toISOString(), segmentSeconds, price: 4 });
  const blobs = new Map<string, Buffer>();
  const entries: Signed<LiveEntry>[] = [];
  const dir = join(root, 'public', streamId);
  const more = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const b = randomBytes(1000);
      blobs.set(sha(b), b);
      entries.push(sign<LiveEntry>({ type: 'live-entry', streamId, index: entries.length, duration: segmentSeconds, iv: '00'.repeat(16), cipherSha256: sha(b), plainSha256: sha(randomBytes(8)), madeAt: now() }));
    }
    await writeFile(join(dir, 'live.json'), JSON.stringify({ start, entries: entries.slice(-30) } satisfies LiveWindow));
    // (Written just now, by the clock of the test.)
    await utimes(join(dir, 'live.json'), Date.now() / 1000, Date.now() / 1000);
  };
  const raw = Buffer.from(JSON.stringify(start));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'start.json'), raw);
  await more(12);
  const video = { manifest: { contentId: streamId, get segments() { return entries.map((e) => e.body); } }, manifestSha256: sha(raw), blobs, keys: [] } as unknown as Video;
  return { video, more };
}

describe('a live stream of ten-second segments', { skip: noMint, timeout: 120_000 }, () => {
  it('keeps a seeder that has each segment five seconds after it is listed, fifteen before a viewer plays it', async (t) => {
    /** `late`: how often it says "not here (yet)" of each segment, when asked every half second. */
    const stream = async (late: number) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const later = clock(clean);
      const c = await setup(clean);
      const live = await onAir(c.root, 10);
      const asked = new Map<string, number>();
      const m = await hostile(live.video, {
        first: (req, res) => {
          if (typeof req.headers['x-ppk-ticket'] !== 'string') return saysNothing(req, res);
          const n = (asked.get(req.url!) ?? 0) + 1;
          asked.set(req.url!, n);
          return n <= late && (res.writeHead(404).end(), true);
        },
      });
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, live.video, m.url, { expires: now() + 5 * DAY }));
      const agent = await c.agent({ ...DEFAULT_POLICY, minTests: 1, testEverySec: 300, liveSegments: 200, budgetPerDay: 1000 }, { videos: () => ownStreams(c.root, []), sats: 1000 });
      const s = () => agent.state(live.video.manifest.contentId)?.sellers[m.pubkey];
      for (let i = 0; i < 10 && !s()?.retained; i++) later(120), await live.more(2), await agent.tick();
      assert.ok(s()?.retained, 'control: retained');
      let [tests, passed] = [0, 0];
      for (let i = 0; i < 6 * 6 && s()?.retained; i++) {
        later(600), await live.more(2);
        await agent.tick();
        if (s()?.recent.length) (tests = s()!.recent.length), (passed = s()!.recent.filter((x) => x.ok).length);
      }
      const what = `it has each segment ${late / 2} s after it is listed: ${s()?.retained ? `still on the list after six hours, ${passed} of its last ${tests} tests passed` : c.log.filter((x) => /dropped/.test(x)).join('; ')}`;
      const got = { on: !!s()?.retained, tests, what };
      await clean.run();
      return got;
    };
    const [quick, half] = [await stream(4), await stream(9)];
    t.diagnostic(`${quick.what}. ${half.what}`);
    assert.ok(quick.on && quick.tests >= 4, 'control: two seconds after');
    assert.ok(half.on, 'how long a test asks again does not depend on how long the segments are. A seeder looks for new ones every quarter of a segment (seedLive), here every 2.5 s, and has to copy them first');
  });
});
