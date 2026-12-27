/**
 * REVIEWRET3.md, the creator's agent, left alone for weeks: what it never buys
 * or pays, what it loses, who it keeps on the list without a look, and what
 * happens when a test and a round meet. Each test says what should hold.
 * Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { names } from '../src/tube/address.ts';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson } from '../src/lib/canonical.ts';
import { generateCreatorKeys, signEd25519 } from '../src/lib/crypto.ts';
import type { LiveEntry, LiveStart, LiveWindow, Signed } from '../src/lib/live.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { ownTicket, ticketHeader, ticketPublic, ticketSecret, type Ticket } from '../src/lib/tickets.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { NO_CAPACITY, type CapacityOrder } from '../src/tube/capacity.ts';
import { KIND, seedOfferEvent, type RelayPool } from '../src/tube/nostr.ts';
import { parseRecord, parseRetainerList, receiptEvent } from '../src/tube/retainer-events.ts';
import { DEFAULT_POLICY, ownStreams, startRetainerAgent } from '../src/tube/retainer.ts';
import type { SeederOptions } from '../src/tube/seeder.ts';
import { MINT, Cleanup, bodyOf, host, hostile, listen, makeVideo, newSk, noMint, now, offer, seeder, setup, sha, sleep, until, wallet, type Video } from './reviewret-lib.ts';

type Ctx = Awaited<ReturnType<typeof setup>>;
const DAY = 86_400;
/** An honest seeder that holds this video and offers it. */
async function honest(c: Ctx, clean: Cleanup, o: Partial<SeederOptions> = {}, v: Video = c.video) {
  const free = await host([v]);
  clean.add(free.close);
  const h = await seeder(c.root, c.pool, o);
  clean.add(() => h.close());
  await h.seed(v.manifestSha256, [free.url]);
  return h;
}
const listed = async (c: Ctx, v: Video = c.video) => {
  const { events } = await c.pool.query([{ kinds: [KIND.retainers], authors: [c.creator], '#d': [v.manifest.contentId] }]);
  return (events[0] ? (parseRetainerList(events[0])?.retained ?? []) : []).map((r) => r.seller);
};
/** A viewer's request, for a ticket. */
const use = async (c: Ctx, url: string, seller: string, blob: string, sk: Uint8Array = c.ticketSk, t: Ticket = ownTicket(sk, { creator: c.creator, seller })) => {
  const r = await fetch(`${url}/${blob}`, { headers: { 'X-PPK-Ticket': ticketHeader(t, ticketPublic(sk), c.creator) } });
  void r.body?.cancel();
  return r.status;
};
const blob = (v: Video, i: number) => v.manifest.segments[i % v.manifest.segments.length]!.cipherSha256;
/** Time goes on, for everyone here. */
const clock = (clean: Cleanup) => {
  const real = Date.now;
  let ahead = 0;
  Date.now = () => real() + ahead;
  clean.add(() => void (Date.now = real));
  return (sec: number) => void (ahead += sec * 1000);
};

/** The test mint behind a front that can go away: no request gets through. */
async function frontedMint(clean: Cleanup) {
  let away = false;
  const m = await listen(async (req, res) => {
    const body = await bodyOf(req);
    if (away) return res.destroy();
    const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body: new Uint8Array(body) }) });
    return res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(Buffer.from(await r.arrayBuffer()));
  });
  clean.add(m.close);
  return { url: m.url, away: (x: boolean) => void (away = x) };
}
/** A live stream in a creator's folder, as `npm run tube:live` leaves it, with twelve segments. */
async function onAir(root: string) {
  const keys = generateCreatorKeys();
  const streamId = randomBytes(16).toString('hex');
  const sign = <T>(body: T): Signed<T> => ({ body, signature: signEd25519(canonicalJson(body), keys.privateKeyPem) });
  const start = sign<LiveStart>({ version: 1, type: 'live-start', streamId, title: 'on air', creator: keys.publicKey, keyServer: 'http://127.0.0.1:1', unit: 'sat', mints: [MINT], startedAt: new Date().toISOString(), segmentSeconds: 4, price: 4 });
  const blobs = new Map<string, Buffer>();
  const entries = Array.from({ length: 12 }, (_, index) => {
    const b = randomBytes(1000);
    blobs.set(sha(b), b);
    return sign<LiveEntry>({ type: 'live-entry', streamId, index, duration: 4, iv: '00'.repeat(16), cipherSha256: sha(b), plainSha256: sha(randomBytes(8)), madeAt: now() });
  });
  const raw = Buffer.from(JSON.stringify(start));
  await mkdir(join(root, 'public', streamId), { recursive: true });
  await writeFile(join(root, 'public', streamId, 'start.json'), raw);
  await writeFile(join(root, 'public', streamId, 'live.json'), JSON.stringify({ start, entries } satisfies LiveWindow));
  return { manifest: { contentId: streamId, segments: entries.map((e) => e.body) }, manifestSha256: sha(raw), blobs, keys: [] } as unknown as Video;
}

describe('left alone for weeks, the agent', { skip: noMint, timeout: 300_000 }, () => {
  it('goes on buying from the seeder that viewers use most', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4 }) });
    const sk = newSk();
    const h = await honest(c, clean, { nostrSk: sk });
    // 60 a day, and viewers who want 30 segments a day: twice what is needed.
    const agent = await c.agent({ budgetPerDay: 60, firstSegments: 10, maxSegments: 2000, minDelivered: 3, testEverySec: 1e6 }, { sats: 3000 });
    const st = () => agent.state(c.video.manifest.contentId)?.sellers[h.pubkey];
    const days: string[] = [];
    let got = 0;
    for (let day = 1; day <= 12; day++) {
      await c.pool.publish(offer(sk, c.video, h.url, { expires: now() + 2 * DAY }));
      let served = 0;
      for (let round = 0; round < 6; round++) {
        await agent.tick();
        for (let i = 0; i < 5; i++) if ((await use(c, h.url, h.pubkey, blob(c.video, i))) === 200) served++;
      }
      days.push(String(served));
      got = served;
      later(DAY + 60);
    }
    const s = st()!;
    t.diagnostic(`segments served to viewers, day by day: ${days.join(', ')}. The last order was for ${s.retained?.bought}; spent in the last 24 hours: ${agent.spentToday()} of 60; in the wallet: ${agent.wallet.balance}`);
    // (No test for tickets on the first day: until it has passed one it shares half of the budget with all that are new.)
    assert.ok(Number(days[0]) >= 20, 'control: it was used on the first day');
    assert.ok(got > 0, `an order is twice the one before; once that is more than a day's budget it is never placed, and no smaller one is`);
  });

  it('pays the bonus it promises, also one larger than a day’s budget', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4 }) });
    const sk = newSk();
    const h = await honest(c, clean, { nostrSk: sk });
    // (Three sat for each segment, so that few are enough. With the defaults, 10 % over 30 days is three days' budget.)
    const agent = await c.agent({ budgetPerDay: 40, firstSegments: 20, maxSegments: 20, testEverySec: 1e6, bonusPct: 300, bonusDays: 1 }, { sats: 1000 });
    const st = () => agent.state(c.video.manifest.contentId)?.sellers[h.pubkey];
    for (let i = 0; i < 2; i++) await agent.tick();
    assert.ok(st()?.retained, 'control: retained');
    for (let i = 0; i < 14; i++) assert.equal(await use(c, h.url, h.pubkey, blob(c.video, i)), 200);
    await agent.tick();
    assert.equal(st()!.loyal!.earned, 42_000, 'control: 42 earned');
    for (let day = 0; day < 5; day++) {
      later(DAY + 60);
      await c.pool.publish(offer(sk, c.video, h.url, { expires: now() + 2 * DAY }));
      await agent.tick();
    }
    const s = st()!;
    t.diagnostic(`five days later: ${s.bonusPaid ?? 0} paid of ${s.loyal!.earned / 1000}; spent in the last 24 hours: ${agent.spentToday()} of 40; in the wallet: ${agent.wallet.balance}`);
    assert.ok((s.bonusPaid ?? 0) > 0, 'its list promises the bonus after so many days; it waits for a day on which the whole sum fits the budget');
  });

  it('takes back the money of an order to a seeder that moved and never came back', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean);
    // It is away when the order comes (the money is not taken), and its next offer names an address where nobody is.
    const m = await hostile(c.video, { first: async (req, res) => (req.method === 'POST' ? (res.destroy(), true) : false) });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const agent = await c.agent({ firstSegments: 16 }, { sats: 100 });
    const st = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
    await agent.tick();
    assert.ok(st()?.order, 'control: an order on its way');
    const cost = st()!.order!.cost;
    later(5);
    await c.pool.publish(offer(m.sk, c.video, 'http://127.0.0.1:9', { expires: now() + 300 }));
    for (let i = 0; i < 6; i++) await agent.tick();
    for (let day = 0; day < 10; day++) {
      later(DAY + 60);
      for (let i = 0; i < 2; i++) await agent.tick();
    }
    t.diagnostic(`ten days later: ${st()?.order ? `the order is still open, after ${st()!.order!.tries} try` : 'no order open'}; in the wallet ${agent.wallet.balance}, on its way ${cost}`);
    assert.ok(!st()?.order, 'RETAINERS.md: "a payment that came to nothing is asked back until the mint says it is back or spent"');
    assert.ok(agent.wallet.balance > 85, 'and it is back');
  });
  it('buys from an honest seeder soon after the mint is back', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean);
    const mint = await frontedMint(clean);
    const sk = newSk();
    const h = await honest(c, clean, { mintUrl: mint.url, nostrSk: sk });
    const w = await ViewerWallet.open(mint.url);
    await w.topUp(200);
    // The mint goes away right after the agent has made the token for the order, and stays away for six rounds.
    const pay = w.pay.bind(w);
    w.pay = async (n) => {
      const r = await pay(n);
      if (n >= 16) mint.away(true);
      return r;
    };
    // (It renews its offer all the time, as seeders do.)
    const offered = () => c.pool.publish(seedOfferEvent({ name: 'Honest', manifestSha256: c.video.manifestSha256, url: h.url, price: 1, unit: 'sat', mint: mint.url, expires: now() + 3600 }, sk, []));
    const agent = await c.agent({ firstSegments: 16 }, { wallet: w });
    const st = () => agent.state(c.video.manifest.contentId)?.sellers[h.pubkey];
    for (let i = 0; i < 6; i++) {
      later(60);
      await offered();
      await agent.tick();
    }
    assert.ok(!st()?.retained && w.balance < 185, 'control: an order was begun, and not carried out');
    mint.away(false);
    w.pay = pay;
    let minutes = 0;
    for (; minutes < 180 && !st()?.retained; minutes += 15) {
      later(900);
      await offered();
      await agent.tick();
    }
    t.diagnostic(`the seeder said "the mint does not answer: send it again" for six minutes; ${st()?.retained ? `retained ${minutes} minutes after the mint was back` : `three hours after the mint was back it is not retained, and left alone for another ${Math.round((st()!.restUntil - now()) / 60)} minutes`}. Log: ${c.log.slice(-4).join('; ')}`);
    assert.ok(st()?.retained, 'after five rounds an outage of the mint is held against the seeder: a day’s rest');
  });

  for (const [off, name] of [[600, 'ten minutes'], [2 * 3600, 'two hours']] as const)
    it(`settles a stream that ended while it was not running, for ${name}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const later = clock(clean);
      const c = await setup(clean);
      const live = await onAir(c.root);
      const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
      clean.add(() => mirror.close());
      let bonus = 0;
      const m = await hostile(live, { first: async (req, res) => (req.url === '/capacity/bonus' ? ((bonus += (JSON.parse((await bodyOf(req)).toString()) as { amount: number }).amount), res.writeHead(200).end('{}'), true) : false) });
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, live, m.url, { expires: now() + 86_400 }));
      const more = { dbFile: join(c.root, 'agent.db'), videos: () => ownStreams(c.root, [mirror.url]) };
      const policy = { liveSegments: 16, bonusPct: 100, minDelivered: 3 };
      const agent = await c.agent(policy, { ...more, sats: 200 });
      for (let i = 0; i < 2; i++) await agent.tick();
      assert.ok(agent.state(live.manifest.contentId)?.sellers[m.pubkey]?.retained, 'control: retained for the stream');
      const sk = ticketSecret(c.lockSk, live.manifest.contentId);
      for (let i = 0; i < 5; i++) assert.equal(await use(c, m.url, m.pubkey, blob(live, i), sk), 200);
      await agent.tick();
      assert.equal(agent.state(live.manifest.contentId)!.sellers[m.pubkey]!.delivered, 5, 'control: five segments delivered');
      // The creator ends the stream and switches the computer off.
      await agent.close();
      later(off);
      const again = await c.agent(policy, { ...more, wallet: agent.wallet });
      for (let i = 0; i < 3; i++) await again.tick();
      const { events } = await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [c.creator] }]);
      const recorded = events.flatMap((ev) => parseRecord(ev)?.sellers ?? []).reduce((n, x) => n + x.delivered, 0);
      t.diagnostic(`on the record: ${recorded} of 5 segments; bonus paid: ${bonus} of 5; still on the list: ${(await listed(c, live)).includes(m.pubkey)}`);
      assert.deepEqual([recorded, bonus], [5, 5], 'RETAINERS.md: "the count goes on the record as soon as the stream is over, and the bonus is paid then"');
    });

  it('does not take the bonus from a seeder because the Nostr relay was away for ten minutes', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean, { video: makeVideo({ price: 4 }) });
    const m = await hostile(c.video, { first: (req, res) => req.url === '/capacity' && req.method === 'GET' && (res.writeHead(200).end('{}'), true) });
    clean.add(m.close);
    const hello = () => c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 300 })); // (as the seeder here does, every minute or so)
    await hello();
    const agent = await c.agent({ firstSegments: 16, budgetPerDay: 1000, bonusPct: 50, bonusDays: 30, testEverySec: 0.001 }, { sats: 600 });
    const s = () => agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
    for (let i = 0; i < 4 && !(await listed(c)).length; i++) await agent.tick();
    assert.ok(s().loyal, 'control: retained, and its run has begun');
    // Three weeks in which viewers use it.
    let paid = 0;
    for (let day = 0; day < 21; day++) {
      for (let i = 0; i < 6; i++) if ((await use(c, m.url, m.pubkey, blob(c.video, i))) === 200) paid++;
      later(DAY);
      await hello();
      await agent.tick();
    }
    const before = { ...s().loyal! };
    // The relay goes away for ten minutes: no offer is renewed. Viewers use what is left meanwhile, and the agent looks.
    const real = c.pool.query.bind(c.pool);
    c.pool.query = async () => ({ events: [], seenOn: new Map(), errors: new Map([[c.relay.url, 'unreachable']]) });
    later(600);
    for (let i = 0; s().retained && s().retained!.left > 0 && i < 200; i++) {
      await use(c, m.url, m.pubkey, blob(c.video, i));
      if (i % 10 === 9) await agent.tick();
    }
    await agent.tick();
    c.pool.query = real;
    await hello();
    for (let i = 0; i < 4 && !s().retained; i++) await agent.tick();
    const days = (x: number) => ((now() - x) / DAY).toFixed(1);
    t.diagnostic(`its run before: ${days(before.since)} days, ${before.earned / 1000} sat earned; after: ${s().loyal ? `${days(s().loyal!.since)} days, ${s().loyal!.earned / 1000} sat` : 'none'}. Tests passed in all that time: every one`);
    assert.ok(before.earned >= 10_000, 'control: it had earned a bonus');
    assert.ok(s().retained, 'control: retained again as soon as the relay is back');
    assert.equal(s().loyal!.since, before.since, 'RETAINERS.md: the bonus is lost "if the seeder is dropped or goes away". It did neither');
  });

  it('says so in its log when its wallet is empty', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const h = await honest(c, clean);
    const agent = await c.agent({ firstSegments: 64 }, { sats: 10 }); // (it buys less if it has less, but no crumbs)
    let passed = 0;
    for (let i = 0; i < 12; i++) {
      await agent.tick();
      passed = Math.max(passed, agent.state(c.video.manifest.contentId)!.sellers[h.pubkey]?.passed ?? 0);
    }
    t.diagnostic(`${agent.wallet.balance} sat left, 18 needed; ${passed} tests passed; its whole log: ${c.log.join('; ') || 'empty'}`);
    assert.ok(passed >= 1 && !(await listed(c)).length, 'control: it would buy, and cannot');
    assert.ok(c.log.some((x) => /wallet|balance|money|budget/i.test(x)), 'nothing fills this wallet by itself, and nobody is told that buying has stopped');
  });

  it('says so in its log when no mirror takes the files behind its records', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean);
    let refused = 0;
    const mirror = await listen((req, res) => {
      if (req.method === 'PUT') refused++;
      res.writeHead(req.method === 'PUT' ? 507 : 404).end(); // (its disk is full)
    });
    clean.add(mirror.close);
    const m = await hostile(c.video, { first: (req, res) => req.url === '/capacity' && req.method === 'GET' && (res.writeHead(200).end('{}'), true) });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 30 * DAY }));
    const agent = await c.agent({ firstSegments: 16, recordEverySec: DAY, budgetPerDay: 1000 }, { sources: [mirror.url], sats: 400 });
    for (let i = 0; i < 4 && !(await listed(c)).length; i++) await agent.tick();
    for (let i = 0; i < 3; i++) await use(c, m.url, m.pubkey, blob(c.video, i));
    for (let day = 0; day < 5; day++) await (later(DAY), agent.tick());
    const { events } = await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [c.creator] }]);
    t.diagnostic(`five days: the file refused ${refused} times, ${events.length} records; its whole log: ${c.log.join('; ')}`);
    assert.ok(refused >= 4 && agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!.delivered === 3, 'control: it tried, day after day');
    assert.equal(events.length, 0, 'control: no record without its file, as promised');
    assert.ok(c.log.some((x) => /record|ticket|mirror|file/i.test(x)), 'no records are published any more, and nobody is told');
  });

  it('takes a seeder that has gone away off the list within a day', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean);
    const ms = await Promise.all(Array.from({ length: 8 }, () => hostile(c.video, { first: (req, res) => req.url === '/capacity' && req.method === 'GET' && (res.writeHead(200).end('{}'), true) })));
    for (const m of ms) {
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 300 }));
    }
    // The defaults, but for one test before the first purchase, and eight places.
    const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 1000, maxSeeders: 8, minTests: 1 }, { sats: 400 });
    for (let i = 0; i < 2; i++) await agent.tick();
    const on = async () => {
      const l = await listed(c);
      return ms.filter((m) => l.includes(m.pubkey)).length;
    };
    const began = await on();
    // All of them switch off for good: no address answers, and no offer is renewed.
    for (const m of ms) m.close();
    const hours: string[] = [];
    let day = began;
    for (let h = 1; h <= 96; h++) {
      later(3600);
      await agent.tick();
      if (h === 24) day = await on();
      if (h % 24 === 0) hours.push(`${await on()} after ${h} h`);
    }
    t.diagnostic(`${began} on the list when they went; still on it: ${hours.join(', ')}. (The agent asked each of them for its tickets at every one of these rounds, and got no connection.)`);
    assert.equal(began, 8, 'control: all eight were retained');
    assert.ok(day <= 1, 'while no viewer has used one, its next test is four days away in the mean');
  });

  it('looks after all of its ticket files, also when the mirrors of a few are gone', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const later = clock(clean);
    const c = await setup(clean);
    const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
    clean.add(() => mirror.close());
    // Twelve files went to a mirror that no longer exists; one, to a mirror that has lost it. (Sorted by hash, it comes last.)
    const all = Array.from({ length: 13 }, () => Buffer.from(randomBytes(80))).map((data) => ({ hash: sha(data), data })).sort((a, b) => (a.hash < b.hash ? -1 : 1));
    const file = join(c.root, 'agent.db');
    const db = new StateDb(file);
    for (const [i, x] of all.entries()) {
      db.table('retainer-files').put(x.hash, { data: x.data.toString('base64'), sources: [i < 12 ? 'http://127.0.0.1:9' : mirror.url] }, now() + 90 * DAY);
      db.table('retainer-files-due').put(x.hash, now() - 1, now() + 90 * DAY);
    }
    db.close();
    const agent = await c.agent({}, { dbFile: file, videos: async () => [] });
    const there = async () => (await fetch(`${mirror.url}/${all[12]!.hash}`)).status === 200;
    // Rounds a minute apart, for five hours.
    let minutes = 0;
    for (; minutes < 300 && !(await there()); minutes++) {
      await agent.tick();
      later(60);
    }
    t.diagnostic(`${minutes < 300 ? `sent again after ${minutes} rounds` : 'never sent again in 300 rounds'}`);
    assert.ok(minutes < 300, 'each round takes the first that is due, by hash; those that fail are due again after ten minutes, so ten of them take every turn');
  });
});

describe('one bad seeder', { skip: noMint, timeout: 240_000 }, () => {
  it('cannot stop a video’s list and its records for good, by the form in which it shows a ticket', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
    clean.add(() => mirror.close());
    let odd = true;
    // It shows the one ticket it got, a good one, with its number in a list: ["ab…"] and not "ab…".
    const bad = await hostile(c.video, { tickets: (after) => bad.got.slice(after).map((x, i) => ({ nonce: (odd ? [x.split('.')[0]!] : x.split('.')[0]!) as string, sig: x.split('.')[1]!, n: after + i + 1 })), first: (req, res) => req.url === '/capacity' && req.method === 'GET' && (res.writeHead(200).end('{}'), true) });
    clean.add(bad.close);
    await c.pool.publish(offer(bad.sk, c.video, bad.url, { expires: now() + 86_400 }));
    const w = await wallet(400);
    const start = () => c.agent({ firstSegments: 16, recordEverySec: 1, budgetPerDay: 1000 }, { sources: [mirror.url], wallet: w, dbFile: join(c.root, 'agent.db') });
    let agent = await start();
    for (let i = 0; i < 4 && !(await listed(c)).length; i++) await (await sleep(1100), agent.tick());
    assert.deepEqual(await listed(c), [bad.pubkey], 'control: retained');
    const count = async () => (await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [c.creator] }])).events.length;
    const before = await count();
    await use(c, bad.url, bad.pubkey, blob(c.video, 0));
    await (await sleep(1100), agent.tick());
    // From now on it is honest, another honest seeder comes, and the agent is started again.
    odd = false;
    const h = await honest(c, clean);
    for (let i = 0; i < 3; i++) await (await sleep(1100), agent.tick());
    await agent.close();
    agent = await start();
    for (let i = 0; i < 3; i++) await (await sleep(1100), agent.tick());
    const said = c.log.filter((x) => /retainers for/.test(x));
    t.diagnostic(`the other one is ${agent.state(c.video.manifest.contentId)!.sellers[h.pubkey]?.retained ? 'retained and paid' : 'not retained'}, and on the published list: ${(await listed(c)).includes(h.pubkey)}; ${(await count()) - before} new records in 7 rounds, before and after a restart. ${said.length} times in the log: ${said[0]}`);
    assert.ok(agent.state(c.video.manifest.contentId)!.sellers[h.pubkey]?.retained, 'control: the other one was paid');
    assert.ok((await count()) > before && (await listed(c)).includes(h.pubkey), 'the odd ticket is kept as it came; writing the file of tickets fails on it at every round, before the record and before the list');
  });

  it('cannot keep a video’s list from being published, with a receipt of 300 KB', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const purse = await wallet(0);
    const bad = await hostile(c.video, {
      first: async (req, res) => {
        if (req.url !== '/capacity') return false;
        if (req.method === 'GET') return res.writeHead(200).end('{}'), true;
        const x = JSON.parse((await bodyOf(req)).toString()) as CapacityOrder;
        await purse.receive(x.token);
        const receipt = { id: x.id, contentId: x.contentId, manifestSha256: x.manifestSha256, creator: c.creator, segments: x.segments, price: x.price, unit: 'sat', until: x.until, note: 'x'.repeat(300_000) };
        return res.writeHead(200).end(JSON.stringify(receiptEvent(receipt, bad.sk))), true;
      },
    });
    clean.add(bad.close);
    const h = await honest(c, clean);
    await c.pool.publish(offer(bad.sk, c.video, bad.url, { expires: now() + 86_400 }));
    const agent = await c.agent({ firstSegments: 16, budgetPerDay: 1000 }, { sats: 400 });
    for (let i = 0; i < 6; i++) await (await sleep(1100), agent.tick());
    const on = Object.entries(agent.state(c.video.manifest.contentId)!.sellers).filter(([, s]) => s.retained).map(([id]) => id);
    t.diagnostic(`retained and paid: ${on.length}; on the published list: ${(await listed(c)).length}. In the log: ${c.log.join('; ')}`);
    // (A receipt like that is none: it is not retained for it.)
    assert.ok(on.includes(h.pubkey) && purse.balance > 0, 'control: both were paid');
    assert.ok((await listed(c)).includes(h.pubkey), 'no relay takes an event of that size: while the bad one is retained, viewers get no tickets for anyone, and what the others were paid runs out unused');
  });
});

describe('a proven seeder', { skip: noMint, timeout: 240_000 }, () => {
  it('is asked to hold a new video, also while strangers offer the old one under names that nobody answers for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const [old, one, two] = ['old', 'new', 'newer'].map((title) => makeVideo({ title, price: 4 })) as [Video, Video, Video];
    const c = await setup(clean, { video: old });
    // A relay with a public name, so that names in offers are looked up; it is the one here.
    const relay = 'wss://relay.example';
    const pool = { urls: [relay], query: (...a: Parameters<RelayPool['query']>) => c.pool.query(...a), publish: async (...a: Parameters<RelayPool['publish']>) => new Map([[relay, [...(await c.pool.publish(...a)).values()][0]!]]) } as unknown as RelayPool;
    const h = await hostile({ ...old, blobs: new Map([old, one, two].flatMap((v) => [...v.blobs])) }, { first: (req, res) => req.url === '/capacity' && req.method === 'GET' && (res.writeHead(200).end('{}'), true) });
    clean.add(h.close);
    // Its name is good, and leads here. A look-up of the others ends after ten seconds, as it does when a name server is silent.
    const [lookup, send] = [names.lookup, globalThis.fetch];
    names.lookup = (async (name: string) => {
      if (name === 'good.example') return ['203.0.113.7'];
      await sleep(10_000);
      throw Object.assign(new Error('timed out'), { code: 'EAI_AGAIN' });
    });
    globalThis.fetch = ((x: string, init?: RequestInit) => send(typeof x === 'string' ? x.replace('http://good.example', h.url) : x, init)) as typeof fetch;
    clean.add(() => ((names.lookup = lookup), (globalThis.fetch = send)));
    await c.pool.publish(offer(h.sk, old, 'http://good.example', { expires: now() + 86_400 }));
    const videos = [old];
    const agent = await c.agent({ budgetPerDay: 1000 }, { relays: pool, videos: async () => videos.map((v) => ({ manifest: v.manifest, manifestSha256: v.manifestSha256, sources: [] })), sats: 400 });
    for (let i = 0; i < 2; i++) await agent.tick();
    for (let i = 0; i < 4; i++) await use(c, h.url, h.pubkey, blob(old, i));
    await agent.tick();
    const ordered = (v: Video) => h.orders.some((x) => x.contentId === v.manifest.contentId);
    videos.push(one);
    await agent.tick();
    assert.ok(ordered(one), 'control: a new video is ordered from it in the first round');
    for (let i = 0; i < 40; i++) await c.pool.publish(offer(newSk(), old, `http://s${i}.slow.example`));
    videos.push(two);
    let rounds = 0;
    for (; rounds < 8 && !ordered(two); rounds++) await (await sleep(3000), agent.tick());
    t.diagnostic(ordered(two) ? `ordered after ${rounds} rounds` : `not ordered in ${rounds} rounds`);
    await sleep(8000); // (until the last look-ups have ended)
    assert.ok(ordered(two), 'the strangers’ names are looked up first in every round, two at once in the whole program: its own name never gets a turn');
  });
});

describe('an agent whose own line is down', { skip: noMint, timeout: 120_000 }, () => {
  it('holds that against no seeder, also when its tests go without an OHTTP relay', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const ms = await Promise.all([0, 1, 2].map(() => hostile(c.video, { first: (req, res) => req.url === '/capacity' && req.method === 'GET' && (res.writeHead(200).end('{}'), true) })));
    for (const m of ms) {
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 86_400 }));
    }
    const agent = await c.agent({ firstSegments: 16, minPass: 0.9 });
    const on = () => ms.filter((m) => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey]?.retained).length;
    for (let i = 0; i < 3; i++) await agent.tick();
    assert.equal(on(), 3, 'control: three honest seeders retained');
    // Nothing gets out for a while.
    const real = globalThis.fetch;
    globalThis.fetch = () => Promise.reject(new TypeError('fetch failed'));
    clean.add(() => void (globalThis.fetch = real));
    for (let i = 0; i < 40 && on(); i++) await agent.tick(), await sleep(20);
    globalThis.fetch = real;
    const left = on();
    for (let i = 0; i < 5; i++) await agent.tick();
    t.diagnostic(`after the outage ${left} of 3 are on the list; five rounds later ${on()}. ${c.log.filter((x) => /dropped/.test(x)).join('; ')}`);
    assert.equal(left, 3, 'without a relay nothing checks whether the way to the seeders works at all');
  });
});

describe('a seeder on the list', { skip: noMint, timeout: 300_000 }, () => {
  for (const [how, answer] of [['refuses the next order', 400], ['takes the money of the next order and signs nothing', 200]] as const)
    it(`is tested, also after it ${how}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const c = await setup(clean);
      // It serves until it is asked for a second order. From then on it serves nobody.
      let serves = true;
      let refused = 0;
      const m = await hostile(c.video, {
        first: async (req, res) => {
          if (req.url === '/capacity' && req.method === 'GET') return res.writeHead(200).end('{}'), true;
          if (req.url === '/capacity' && m.orders.length) {
            const x = JSON.parse((await bodyOf(req)).toString()) as CapacityOrder;
            if (answer === 200) await m.purse.receive(x.token).catch(() => 0);
            serves = false;
            return res.writeHead(answer).end('{}'), true;
          }
          if (serves || !/^\/[0-9a-f]{64}$/.test(req.url ?? '')) return false;
          if (typeof req.headers['x-ppk-ticket'] === 'string') refused++, m.got.push(req.headers['x-ppk-ticket']);
          return res.writeHead(500).end(), true;
        },
      });
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 86_400 }));
      const agent = await c.agent({ firstSegments: 16, maxSegments: 64, minDelivered: 3, minPass: 0.9, budgetPerDay: 400 }, { sats: 400 });
      const st = () => agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
      for (let i = 0; i < 2; i++) await agent.tick();
      assert.ok(st().retained, 'control: retained');
      for (let i = 0; i < 40 && serves; i++) {
        if (st().retained!.left > 5) await use(c, m.url, m.pubkey, blob(c.video, i));
        await agent.tick();
      }
      // (Whoever kept the money is dropped at once.)
      assert.ok(!serves && (st().retained || (answer === 200 && m.purse.balance > 0)), 'control: it had a second order, and is still retained');
      const tests = st().tests;
      const viewers = [];
      for (let i = 0; i < 8; i++) {
        await agent.tick();
        if (i < 3) viewers.push(await use(c, m.url, m.pubkey, blob(c.video, i)));
      }
      const on = (await listed(c)).includes(m.pubkey);
      t.diagnostic(`eight rounds after it began to refuse everyone: ${st().tests - tests} tests; ${on ? 'on the list' : 'not on the list'}; no test for another ${Math.round((st().restUntil - now()) / 60)} minutes; viewers got ${viewers.join(', ')}; it kept ${m.purse.balance} sat`);
      assert.ok(st().tests > tests || !on, 'the rest after a refused order also keeps the tests away, and it stays on the list');
    });

  for (const testSegments of [1, DEFAULT_POLICY.testSegments])
    it(`stays there if it serves 24 of 25 requests, with tests of up to ${testSegments}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const c = await setup(clean, { video: makeVideo({ segments: 50, bytes: 64 }) });
      // An honest seeder near its limit: every 25th request finds it busy, and is served two seconds later.
      let n = 0;
      const m = await hostile(c.video, { first: (req, res) => typeof req.headers['x-ppk-ticket'] === 'string' && ++n % 25 === 0 && (res.writeHead(503).end(), true) });
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 86_400 }));
      const agent = await c.agent({ firstSegments: 900, maxSegments: 900, budgetPerDay: 2000, minTests: 3, testSegments, minPass: DEFAULT_POLICY.minPass }, { sats: 1100 });
      const st = () => agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
      await agent.tick();
      for (const end = Date.now() + 60_000; Date.now() < end && st().tests < 100 && !(n > 0 && !st().retained); ) await agent.tick();
      t.diagnostic(`${n} requests in ${st().tests} tests, ${Math.floor(n / 25)} of them "busy"; it is ${st().retained ? 'still on the list' : `off the list (${c.log.filter((x) => /dropped/.test(x)).join('; ')})`}`);
      assert.ok(n >= 25, 'control: it was busy at least once');
      assert.ok(st().retained, 'one "busy" fails a whole test of two to five segments; viewers ask again, and leave after three in a row');
    });

  it('is not held to be at fault because its list of tickets could not be read', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    // An honest seeder: all that was paid for is used, by viewers, and it says so. Its lists do not get through twice.
    let lost = 0;
    const m = await hostile(c.video, {
      first: (req, res) => {
        if (req.url === '/capacity' && req.method === 'GET') return res.writeHead(200).end(JSON.stringify({ room: m.orders.length ? 0 : 100 })), true;
        const used = m.orders.length > 0 && m.got.length >= m.orders[0]!.segments;
        if (used && req.url?.startsWith('/capacity/tickets/') && lost < 2) return lost++, res.destroy(), true;
        return used && /^\/[0-9a-f]{64}$/.test(req.url ?? '') && typeof req.headers['x-ppk-ticket'] === 'string' && (res.writeHead(409).end(NO_CAPACITY), true);
      },
    });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 86_400 }));
    const agent = await c.agent({ firstSegments: 16 });
    const st = () => agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
    await agent.tick();
    assert.ok(st().retained, 'control: retained');
    for (let i = 0; m.got.length < 16; i++) await use(c, m.url, m.pubkey, blob(c.video, i));
    for (let i = 0; i < 30 && lost < 2; i++) await agent.tick();
    for (let i = 0; i < 3; i++) await agent.tick();
    t.diagnostic(`all 16 used, its list lost ${lost} times on the way: ${st().retained ? 'on the list' : `off it (${c.log.filter((x) => /dropped/.test(x)).join('; ')})`}, ${st().delivered} deliveries counted`);
    assert.equal(lost, 2, 'control: two lists were lost');
    assert.ok(st().retained, 'RETAINERS.md: "no capacity left" is nobody’s failure if the tickets show that it is true. They were not read');
  });

  it('is on record from the moment it is paid, whatever its tests say meanwhile', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    // It passes its first test. When the agent asks whether it has room, it lets that wait, and says "busy" to the tests.
    let asked = false;
    let busy = 0;
    const m = await hostile(c.video, {
      first: async (req, res) => {
        if (req.url === '/capacity' && req.method === 'GET') {
          asked = true;
          await until(() => busy >= 6, 4000, 20);
          return res.writeHead(200).end('{}'), true;
        }
        if (!asked || m.orders.length || !/^\/[0-9a-f]{64}$/.test(req.url ?? '')) return false;
        busy++;
        return res.writeHead(503).end(), true;
      },
    });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 86_400 }));
    const w = await wallet(200);
    // Both clocks run: rounds 1.5 s apart in the mean, tests as they come due.
    const agent = await startRetainerAgent({
      nostrSk: c.nostrSk, ticketSk: c.lockSk, dbFile: join(c.root, 'timed.db'), relays: c.pool, wallet: w, checkMs: 1500, pace: 0, log: (x) => void c.log.push(x),
      videos: async () => [{ manifest: c.video.manifest, manifestSha256: c.video.manifestSha256, sources: [] }],
      policy: { budgetPerDay: 200, firstSegments: 16, minTests: 1, testEverySec: 0.1, recordEverySec: 1e6 },
    });
    clean.add(() => agent.close());
    assert.ok(await until(() => m.orders.length > 0, 30_000), 'control: it was paid');
    await sleep(3000);
    const s = agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
    t.diagnostic(`paid: ${m.orders[0]!.segments} segments, receipt signed; ${busy} tests found it busy meanwhile. In the agent's state: ${s ? `${s.retained ? 'retained' : 'not retained'}, bought ${s.bought}` : 'nothing'}; on the list: ${(await listed(c)).includes(m.pubkey)}`);
    assert.ok(s?.known, 'a seeder that is "busy" five times is forgotten, also while it is being paid: neither the receipt nor the money is on record');
  });

  it('finds every test in the records, also one that ended while a record was being made', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    // The creator's mirror takes half a second to store a file.
    const real = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
    clean.add(() => real.close());
    const mirror = await listen(async (req, res) => {
      const body = await bodyOf(req);
      if (req.method === 'PUT') await sleep(500);
      const r = await fetch(real.url + req.url, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => /^(authorization|content-type|x-)/.test(k))) as Record<string, string>, ...(body.length && { body: new Uint8Array(body) }) });
      res.writeHead(r.status).end(Buffer.from(await r.arrayBuffer()));
    });
    clean.add(mirror.close);
    const ms = await Promise.all([0, 1].map(() => hostile(c.video, { first: (req, res) => req.url === '/capacity' && req.method === 'GET' && (res.writeHead(200).end('{}'), true) })));
    for (const m of ms) {
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 86_400 }));
    }
    const id = c.video.manifest.contentId;
    // One segment for each test, so that each test is one ticket; rounds and tests on their own clocks.
    const agent = await startRetainerAgent({
      nostrSk: c.nostrSk, ticketSk: c.lockSk, dbFile: join(c.root, 'timed.db'), relays: c.pool, wallet: await wallet(900), checkMs: 800, pace: 0,
      videos: async () => [{ manifest: c.video.manifest, manifestSha256: c.video.manifestSha256, sources: [mirror.url] }],
      policy: { budgetPerDay: 2000, firstSegments: 300, maxSegments: 300, minTests: 1, testEverySec: 0.05, testSegments: 1, recordEverySec: 1 },
    });
    clean.add(() => agent.close());
    const of = (m: (typeof ms)[number]) => agent.state(id)?.sellers[m.pubkey];
    assert.ok(await until(() => ms.every((m) => of(m)?.retained), 30_000), 'control: both retained');
    // Viewers all the time, so that each record has a file for each of the two.
    const viewers = new Set<string>();
    for (const end = Date.now() + 25_000; Date.now() < end; await sleep(150))
      for (const m of ms) {
        const x = ownTicket(c.ticketSk, { creator: c.creator, seller: m.pubkey });
        viewers.add(x.nonce);
        await use(c, m.url, m.pubkey, blob(c.video, 0), c.ticketSk, x);
      }
    await sleep(500);
    const states = ms.map((m) => of(m)!);
    await agent.close();
    const { events } = await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [c.creator] }]);
    const rows = events.flatMap((ev) => parseRecord(ev)?.sellers ?? []);
    const said = ms.map((m, i) => rows.filter((r) => r.seller === m.pubkey).reduce((n, r) => n + r.tests, 0) + states[i]!.tests);
    // (What it was asked for with a ticket or a token, less the viewers'.)
    const made = ms.map((m) => m.log.filter((x) => x.what === 'ticket' || x.what === 'token').length - m.got.filter((h) => viewers.has(h.split('.')[0]!)).length);
    t.diagnostic(`${events.length} records. Tests made: ${made.join(' and ')}; in the records, or waiting for the next: ${said.join(' and ')}`);
    assert.ok(events.length >= 3 && made[0]! > 20, 'control: several records, and many tests');
    assert.ok(made.every((n, i) => n - said[i]! <= 1), 'what came in between writing a seeder’s line and signing the record is taken off, and is in none');
  });

  it('is there because it passed: not one dropped while its order was on its way', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    // It passes one test, says "send it again" to the order, fails every test after that, and then takes the order.
    let serves = true;
    let tries = 0;
    const m = await hostile(c.video, {
      first: async (req, res) => {
        if (req.url === '/capacity' && req.method === 'GET') return res.writeHead(200).end('{}'), true;
        if (req.url === '/capacity') {
          serves = false;
          return ++tries < 4 && (res.writeHead(503).end(), true);
        }
        return !serves && /^\/[0-9a-f]{64}$/.test(req.url ?? '') && (res.writeHead(500).end(), true);
      },
    });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 86_400 }));
    const agent = await c.agent({ firstSegments: 16 });
    const st = () => agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
    await agent.tick();
    const failed: string[] = [];
    for (let i = 0; i < 4; i++) {
      await agent.tick();
      failed.push(`${st().tests - st().passed}`);
    }
    const tests = st().tests;
    for (let i = 0; i < 6; i++) await agent.tick();
    const on = (await listed(c)).includes(m.pubkey);
    t.diagnostic(`failed tests, round by round: ${failed.join(', ')}; then the order was taken; six rounds later: ${st().tests - tests} more tests, ${on ? 'on the list' : 'not on the list'}, left alone for another ${Math.round((st().restUntil - now()) / 60)} minutes`);
    // (Dropped, it is not asked again: the money comes back.)
    assert.ok(m.orders.length === 1 || (tries >= 1 && agent.wallet.balance > 185), 'control: it took the order in the end, or the money is back');
    assert.ok(st().tests - st().passed >= 2, 'control: it failed twice, and was to be left alone');
    assert.ok(!on || st().tests > tests, 'it is on the list, and nobody looks at it for a day');
  });
});
