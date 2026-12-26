/**
 * REVIEWRET2.md, the creator's agent after the redesign: who can get an honest
 * seeder dropped, what a crash does, who gets the money and what is left of
 * it, and what holds a round up. Each test says what should hold. Needs a test
 * mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { names } from '../src/tube/address.ts';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { checkTicket, ownTicket, signBlinded, ticketHeader, ticketKeyId, ticketPublic, ticketSecret, type Ticket } from '../src/lib/tickets.ts';
import type { CapacityOrder, ServedTicket } from '../src/tube/capacity.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { KIND, RelayPool, pubkeyOf } from '../src/tube/nostr.ts';
import { parseRetainerList, readHistory, retainerListEvent } from '../src/tube/retainer-events.ts';
import { DEFAULT_POLICY, startRetainerAgent, type RetainedVideo } from '../src/tube/retainer.ts';
import type { SeederOptions } from '../src/tube/seeder.ts';
import { KeySession } from '../src/web/session.ts';
import { MINT, Cleanup, bodyOf, buyCapacity, challenge, host, hostile, listen, makeVideo, newSk, noMint, now, offer, seeder, setup, sleep, until, wallet, type Video } from './reviewret-lib.ts';

type Ctx = Awaited<ReturnType<typeof setup>>;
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
  return (parseRetainerList(events[0]!)?.retained ?? []).map((r) => r.seller);
};
const use = async (c: Ctx, url: string, seller: string, sk: Uint8Array, blob: string, t: Ticket = ownTicket(sk, { creator: c.creator, seller })) => {
  const r = await fetch(`${url}/${blob}`, { headers: { 'X-PPK-Ticket': ticketHeader(t, ticketPublic(sk), c.creator) } });
  void r.body?.cancel();
  return r.status;
};
const blob = (v: Video, i: number) => v.manifest.segments[i % v.manifest.segments.length]!.cipherSha256;
const asVideo = (v: Video, more: Partial<RetainedVideo> = {}): RetainedVideo => ({ manifest: v.manifest, manifestSha256: v.manifestSha256, sources: [], ...more });
/** Time goes on by so many seconds, for everyone here. */
const later = (clean: Cleanup, sec: number) => {
  const real = Date.now;
  Date.now = () => real() + sec * 1000;
  clean.add(() => void (Date.now = real));
};

/** What a viewer can do that picks its own number for a ticket: `sign` is the key server's answer to one key bought. */
function ticketWithNonce(nonce: string, creator: string, seller: string, sign: (blinded: string) => string): Ticket {
  const { Fr } = bls.fields;
  const r = Fr.fromBytes(bls.utils.randomSecretKey());
  const p = bls.shortSignatures.hash(Buffer.from(creator + seller + nonce, 'hex'), 'PPK-TICKET-V3_BLS12381G1_XMD:SHA-256_SSWU_RO_');
  return { nonce, sig: bls.G1.Point.fromHex(sign(p.multiply(r).toHex(true))).multiply(Fr.inv(r)).toHex(true) };
}

describe('an honest seeder', { skip: noMint, timeout: 300_000 }, () => {
  it('is not dropped because a viewer used the number of an earlier ticket again, at another seeder', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const mirror = await host([]);
    clean.add(mirror.close);
    const [a, b] = [await honest(c, clean, { name: 'A' }), await honest(c, clean, { name: 'B' })];
    const agent = await c.agent({ firstSegments: 8, testEverySec: 1e6, minTests: 0 }, {});
    for (let i = 0; i < 6 && (await listed(c)).length < 2; i++) await (await sleep(1100), agent.tick());
    assert.deepEqual((await listed(c)).sort(), [a.pubkey, b.pubkey].sort(), 'control: both retained');
    // An ordinary viewer at A; the agent counts it (and will publish the ticket).
    const one = ownTicket(c.ticketSk, { creator: c.creator, seller: a.pubkey });
    assert.equal(await use(c, a.url, a.pubkey, c.ticketSk, blob(c.video, 0), one), 200);
    await agent.tick();
    // Anyone, for the price of one key: a ticket for B with that same number.
    const two = ticketWithNonce(one.nonce, c.creator, b.pubkey, (x) => signBlinded(x, c.ticketSk));
    assert.ok(checkTicket(two, ticketPublic(c.ticketSk), { creator: c.creator, seller: b.pubkey }), 'control: a good ticket');
    assert.equal(await use(c, b.url, b.pubkey, c.ticketSk, blob(c.video, 1), two), 200, 'control: B serves it, as it must');
    await sleep(1100);
    await agent.tick();
    const st = agent.state(c.video.manifest.contentId)!.sellers;
    t.diagnostic(`B: ${st[b.pubkey]!.delivered} delivered, left alone for ${Math.round((st[b.pubkey]!.restUntil - now()) / 3600)} h; ${c.log.filter((x) => /dropped/.test(x)).join('; ')}`);
    assert.deepEqual((await listed(c)).sort(), [a.pubkey, b.pubkey].sort(), 'for the price of one key anyone drops any seeder: what was paid ahead and its bonus are lost, and it is left alone for a day');
  });

  it('is not dropped because the agent’s process ended in the middle of a round', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const h = await honest(c, clean);
    let hold: Promise<void> | undefined;
    let go = () => undefined as void;
    let holding = 0;
    const slow = await hostile(c.video, { tickets: async () => (hold && holding++, await hold, []) });
    clean.add(slow.close);
    await c.pool.publish(offer(slow.sk, c.video, slow.url, { name: 'Slow' }));
    const dbFile = join(c.root, 'agent.db');
    const w = await wallet(200);
    const agent = await c.agent({ firstSegments: 8, minTests: 1, testEverySec: 1e6 }, { wallet: w, dbFile });
    for (let i = 0; i < 6 && (await listed(c).catch(() => [])).length < 2; i++) await (await sleep(1100), agent.tick());
    assert.equal((await listed(c)).length, 2, 'control: both retained');
    for (let i = 0; i < 3; i++) assert.equal(await use(c, h.url, h.pubkey, c.ticketSk, blob(c.video, i)), 200);

    // One seeder is slow to show its tickets (it has 20 seconds). Meanwhile the honest one's are counted; and the process is killed.
    hold = new Promise<void>((r) => (go = r));
    const round = agent.tick();
    assert.ok(await until(() => holding > 0));
    await sleep(700);
    const copy = join(c.root, 'after-the-crash.db');
    for (const x of ['', '-wal']) if (existsSync(dbFile + x)) await copyFile(dbFile + x, copy + x);
    go();
    await round;
    assert.equal(agent.state(c.video.manifest.contentId)!.sellers[h.pubkey]!.delivered, 3, 'control: without the crash all is well');
    await agent.close();

    const n = c.log.length;
    const again = await c.agent({ firstSegments: 8, minTests: 1, testEverySec: 1e6 }, { wallet: w, dbFile: copy });
    await again.tick();
    const s = again.state(c.video.manifest.contentId)!.sellers[h.pubkey]!;
    t.diagnostic(`started again: ${c.log.slice(n).join('; ')}`);
    assert.ok(s.retained, 'the tickets it shows were counted before the crash, its place in the list was not: "it showed a ticket that is not one, or not for the first time"');
  });
});

/** A seeder that behaves (it serves these videos, sells capacity, shows its tickets), made by hand. */
const standIn = (clean: Cleanup, vs: Video[], o: Parameters<typeof hostile>[1] = {}) =>
  hostile({ ...vs[0]!, blobs: new Map(vs.flatMap((v) => [...v.blobs])) }, o).then((m) => (clean.add(m.close), m));
const sellers = (agent: Awaited<ReturnType<Ctx['agent']>>, v: Video) => agent.state(v.manifest.contentId)?.sellers ?? {};

describe('the agent’s choice of seeders', { skip: noMint, timeout: 300_000 }, () => {
  it('pays a seeder that proved itself for a new stream, though newcomers had a purchase each that day', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const [old, live] = [makeVideo({ price: 2, title: 'old' }), makeVideo({ price: 2, title: 'on air' })];
    const c = await setup(clean, { video: old });
    const videos: RetainedVideo[] = [asVideo(old)];
    const h = await standIn(clean, [old, live]);
    await c.pool.publish(offer(h.sk, old, h.url, { name: 'Proven', expires: now() + 30 * 86_400 }));
    // The default policy, but one test instead of three.
    const agent = await c.agent({ ...DEFAULT_POLICY, minTests: 1, testEverySec: 1e6, minDelivered: 3 }, { sats: 400, videos: async () => videos });
    await agent.tick();
    for (let i = 0; i < 5; i++) await use(c, h.url, h.pubkey, ticketSecret(c.lockSk, old.manifest.contentId), blob(old, i));
    await agent.tick();
    assert.ok(sellers(agent, old)[h.pubkey]!.delivered >= 5, 'control: it has served this creator’s viewers');
    // The next day: two new names, each of which passes its test and gets a first purchase, as the rules say.
    later(clean, 90_000);
    const news = [await standIn(clean, [old], { price: 2 }), await standIn(clean, [old], { price: 2 })];
    for (const [i, m] of news.entries()) await c.pool.publish(offer(m.sk, old, m.url, { name: `New ${i}`, price: 2, expires: now() + 86_400 }));
    for (let i = 0; i < 3; i++) await agent.tick();
    assert.deepEqual(news.map((m) => m.orders.length), [1, 1], 'control: both paid');
    const spent = agent.spentToday();
    videos.push(asVideo({ ...live, manifest: { ...live.manifest, createdAt: new Date().toISOString() } }, { live: { ended: false, price: 2 } }));
    for (let i = 0; i < 4; i++) await agent.tick();
    t.diagnostic(`spent today: ${spent} of 200, on two newcomers; the stream needs 60 × 1; orders for it: ${h.orders.filter((x) => x.contentId === live.manifest.contentId).length}`);
    assert.ok(h.orders.some((x) => x.contentId === live.manifest.contentId), 'it counts as one "that has delivered nothing yet", and shares half of the budget with whoever makes a name today');
  });

  it('does not stop at three that have no room: the next best is paid', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean, { video: makeVideo({ price: 2 }) });
    for (let i = 0; i < 3; i++) {
      const sk = newSk();
      const full = await standIn(clean, [c.video], { sk, first: (req, res) => (req.method === 'GET' && req.url === '/capacity' ? (res.writeHead(200).end(JSON.stringify({ seller: pubkeyOf(sk), price: 1, unit: 'sat', room: 0 })), true) : false) });
      await c.pool.publish(offer(sk, c.video, full.url, { name: `Full ${i}` }));
    }
    const h = await honest(c, clean, { price: 2 });
    const agent = await c.agent({ testEverySec: 1e6 });
    for (let i = 0; i < 12; i++) await agent.tick();
    const st = sellers(agent, c.video);
    t.diagnostic(`after 12 looks: ${Object.values(st).map((s) => `${s.name} (${s.price} sat): ${s.passed} of ${s.tests} tests passed, ${s.retained ? 'retained' : 'not retained'}`).join('; ')}`);
    assert.ok(st[h.pubkey]?.retained, 'the best three are looked at again at every round, and nobody else ever');
  });

  it('gains no seeder more than about a first purchase by using its own tickets, also when it changes its price', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean, { video: makeVideo({ price: 2 }) }); // a key costs 2 sat
    let price = 2;
    const shown: { nonce: string; sig: string }[] = [];
    let keys = 0; // each stands for a key it bought from the creator, for 2 sat
    const sk = newSk();
    const m = await standIn(clean, [c.video], {
      sk,
      tickets: (after) => {
        for (const x of m.got) if (!shown.some((y) => y.nonce === x.split('.')[0])) shown.push({ nonce: x.split('.')[0]!, sig: x.split('.')[1]! });
        return shown.slice(after).map((x, i) => ({ ...x, n: after + i + 1 }));
      },
      first: (req, res) => (!req.headers['x-ppk-ticket'] && !req.headers['x-cashu'] && /^\/[0-9a-f]{64}$/.test(req.url ?? '') ? (res.writeHead(402, { 'X-Cashu': challenge(price) }).end(), true) : false),
    });
    const put = () => c.pool.publish(offer(sk, c.video, m.url, { price }));
    await put();
    // (Tested all the time: larger purchases need a test for tickets since the last. What the tests use is no gain.)
    const agent = await c.agent({ ...DEFAULT_POLICY, budgetPerDay: 2000, testEverySec: 0.001, minTests: 1 }, { sats: 2000 });
    const earned = () => m.orders.reduce((x, o) => x + o.segments * o.price, 0);
    const sold = () => m.orders.reduce((x, o) => x + o.segments, 0);
    const useMost = () => {
      // Three quarters used: more is bought.
      while (m.orders.length && shown.length < sold() - Math.floor((m.orders.at(-1)!.segments - 1) / 4)) shown.push(ownTicket(c.ticketSk, { creator: c.creator, seller: m.pubkey })), keys++;
    };
    for (let i = 0; i < 12; i++) await agent.tick(), useMost();
    const [k1, e1] = [keys, earned()];
    const t1 = new Set(m.got).size;
    price = 1;
    await sleep(1100);
    await put();
    await agent.tick();
    // It goes on until one purchase is large enough, and then leaves.
    for (let i = 0; i < 8 && m.orders.at(-1)!.segments < 200; i++) useMost(), await agent.tick();
    const gain = earned() - 2 * keys - (t1 + new Set(m.got).size); // (a test's segment was worth 2 sat before, 1 since)
    t.diagnostic(`at 2 sat: ${k1} keys bought for ${2 * k1}, ${e1} earned; then at 1 sat: orders of ${m.orders.filter((o) => o.price === 1).map((o) => o.segments).join(', ')} segments; in all ${earned()} sat earned for ${2 * keys} paid`);
    assert.ok(m.orders.at(-1)!.segments >= 200, 'control: it got that far');
    assert.ok(gain <= 40 + 10, `it leaves with ${gain} sat (a first purchase is 40): each of its own deliveries at 2 sat left the creator nothing, and is reckoned at today’s price as if it had left 1`);
  });

  it('is not made again for each new video a seeder takes the money for and never serves', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const old = makeVideo({ price: 2, title: 'old' });
    const c = await setup(clean, { video: old });
    const videos: RetainedVideo[] = [asVideo(old)];
    const cheat = await standIn(clean, [old], { price: 1 }); // it serves the old one well, and nothing else (404)
    const offers = () => c.pool.publish(offer(cheat.sk, old, cheat.url, { name: 'Cheat', expires: now() + 86_400 }));
    await offers();
    const agent = await c.agent({ ...DEFAULT_POLICY, minTests: 1, testEverySec: 0.001, minDelivered: 3 }, { sats: 600, videos: async () => videos });
    await agent.tick();
    for (let i = 0; i < 5; i++) await use(c, cheat.url, cheat.pubkey, ticketSecret(c.lockSk, old.manifest.contentId), blob(old, i));
    await agent.tick();
    const taken: string[] = [];
    for (let day = 1; day <= 4; day++) {
      later(clean, 26 * 3600);
      await offers();
      const v = makeVideo({ price: 2, title: `day ${day}` });
      videos.push(asVideo(v));
      for (let i = 0; i < 2; i++) await agent.tick();
      later(clean, 200); // (404 in the first two minutes may mean that it is still copying)
      for (let i = 0; i < 3; i++) await agent.tick();
      const mine = cheat.orders.filter((x) => x.contentId === v.manifest.contentId);
      if (mine.length) taken.push(`${v.manifest.title}: ${mine.reduce((x, o) => x + o.segments * o.price, 0)} sat, ${sellers(agent, v)[cheat.pubkey]?.retained ? 'still retained' : 'dropped'}`);
    }
    t.diagnostic(taken.join('; '));
    assert.ok(taken.length <= 1, 'dropped for each, and a day later "proven" again by the old video: paid for every new one, without a test');
  });
});

describe('what the agent paid', { skip: noMint, timeout: 300_000 }, () => {
  it('for a quiet video is one purchase a seeder at most, also when its offer lapses and comes back', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const m = await standIn(clean, [c.video]);
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const agent = await c.agent({ firstSegments: 20, testEverySec: 1e6 }, { sats: 200 });
    for (let i = 0; i < 2; i++) await agent.tick();
    assert.equal(m.orders.length, 1, 'control: paid once');
    for (let week = 0; week < 3; week++) {
      later(clean, 8 * 86_400); // what was bought has run out (7 days), and nobody watched; the offer has lapsed
      await agent.tick();
      await c.pool.publish(offer(m.sk, c.video, m.url));
      for (let i = 0; i < 2; i++) await agent.tick();
    }
    t.diagnostic(`${m.orders.length} purchases of ${m.orders.map((o) => o.segments).join(', ')} segments in four weeks without one viewer`);
    assert.equal(m.orders.length, 1, 'RETAINERS.md: "a quiet video costs one purchase for each seeder at most"');
  });

  it('comes back when an order was never taken and its video has left the folder', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const m = await standIn(clean, [c.video], { first: (req, res) => (req.method === 'POST' ? (res.writeHead(500).end(), true) : false) });
    await c.pool.publish(offer(m.sk, c.video, m.url));
    let videos = [asVideo(c.video)];
    const w = await wallet(200);
    const agent = await c.agent({ firstSegments: 50, testEverySec: 1e6 }, { wallet: w, videos: async () => videos });
    await agent.tick();
    assert.ok(sellers(agent, c.video)[m.pubkey]?.order, 'control: an order without an answer yet');
    videos = [];
    for (let i = 0; i < 3; i++) await agent.tick();
    later(clean, 2 * 86_400);
    for (let i = 0; i < 6; i++) await agent.tick();
    t.diagnostic(`two days later the wallet has ${w.balance} of 200; the order: ${sellers(agent, c.video)[m.pubkey]?.order ? 'still waiting' : 'given up'}`);
    assert.ok(w.balance > 190, 'the seeder never took it, and nobody asks for it again');
  });
});

describe('the creator’s record', { skip: noMint, timeout: 300_000 }, () => {
  const history = async (c: Ctx) => readHistory((await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [c.creator] }])).events, c.creator, c.video.manifestSha256);

  it('stays whole when its only relay refuses one record for a while (as one does that asks for proof of work under load)', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    await honest(c, clean);
    let refusing = false;
    let refused = 0;
    const pool = {
      urls: c.pool.urls,
      query: (...a: Parameters<RelayPool['query']>) => c.pool.query(...a),
      publish: async (...a: Parameters<RelayPool['publish']>) => {
        if (!refusing || a[0].kind !== KIND.deliveryRecord) return c.pool.publish(...a);
        refused++;
        return new Map(c.pool.urls.map((u) => [u, { ok: false, message: 'pow: 8 bits needed right now' }]));
      },
    } as unknown as RelayPool;
    const agent = await c.agent({ recordEverySec: 0 }, { relays: pool });
    for (let i = 0; i < 6 && (await history(c)).records.length < 2; i++) await (await sleep(1100), agent.tick());
    assert.deepEqual((await history(c)).problems, [], 'control: whole so far');
    refusing = true;
    for (let i = 0; i < 6 && !refused; i++) await (await sleep(1100), agent.tick());
    assert.equal(refused, 1, 'control: one was refused');
    refusing = false;
    for (let i = 0; i < 4; i++) await (await sleep(1100), agent.tick());
    const h = await history(c);
    t.diagnostic(`${agent.state(c.video.manifest.contentId)!.seq} records signed, ${h.records.length} on the relay: ${h.problems.join('; ') || 'whole'}`);
    assert.ok(h.records.length > 2, 'control: later ones are there');
    assert.deepEqual(h.problems, [], 'a refusal by all relays counts as sent: the record is thrown away, and every viewer is told that the creator’s history does not add up, for good');
  });

  it('does not tell two stories when the creator puts back yesterday’s copy of its folder', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    await honest(c, clean);
    const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
    clean.add(() => mirror.close());
    const w = await wallet(200);
    const dbFile = join(c.root, 'agent.db');
    const run = async (file: string, ticks: number) => {
      const a = await c.agent({ recordEverySec: 0, firstSegments: 40 }, { wallet: w, dbFile: file, sources: [mirror.url] });
      for (let i = 0; i < ticks; i++) await (await sleep(1100), a.tick());
      await a.close();
    };
    await run(dbFile, 3);
    const copy = join(c.root, 'backup.db');
    for (const x of ['', '-wal']) if (existsSync(dbFile + x)) await copyFile(dbFile + x, copy + x);
    const before = (await history(c)).records.length;
    assert.ok(before > 0, 'control: records are there');
    await run(dbFile, 3);
    assert.ok((await history(c)).records.length > before && (await history(c)).complete, 'control: more of them, and whole');
    await run(copy, 3); // the disk failed, the backup is put back
    const h = await history(c);
    t.diagnostic(`${h.problems.join('; ')}; segments "delivered to viewers", of whom there were none: ${[...h.sellers.values()].map((x) => x.delivered).join(', ')}`);
    assert.deepEqual(h.problems, [], 'it goes on from the number in the old copy, though its own newer records are on the relay: "the creator’s own signed proof that it told two stories"');
  });
});

describe('the agent’s rounds', { skip: noMint, timeout: 300_000 }, () => {
  it('drop nobody when the OHTTP relay is there and its server is not (502 to everything)', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const hs = [await honest(c, clean, { ohttp: true, name: 'H1' }), await honest(c, clean, { ohttp: true, name: 'H2' })];
    const relay = await startOhttpRelay({});
    clean.add(() => relay.close());
    // As relays are run: behind a web server, which says 502 while the relay itself is down.
    let down = false;
    const front = await listen(async (req, res) => {
      if (down) return res.writeHead(502, { 'Content-Type': 'text/html' }).end('<h1>502 Bad Gateway</h1>');
      const body = await bodyOf(req);
      const r = await fetch(relay.url + req.url, { method: req.method, headers: { 'Content-Type': req.headers['content-type'] ?? '' }, ...(body.length && { body: new Uint8Array(body) }) });
      return res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => /^(content-type|ohttp|cache-control)/i.test(k)))).end(Buffer.from(await r.arrayBuffer()));
    });
    clean.add(front.close);
    const agent = await c.agent({ firstSegments: 40, minTests: 2 }, { testVia: new OhttpClient({ relay: front.url }) });
    for (let i = 0; i < 6 && (await listed(c).catch(() => [])).length < 2; i++) await (await sleep(1100), agent.tick());
    assert.equal((await listed(c)).length, 2, 'control: both retained, tested through it');
    down = true;
    for (let i = 0; i < 4; i++) await (await sleep(1100), agent.tick());
    t.diagnostic(c.log.filter((x) => /dropped/.test(x)).join('; '));
    assert.deepEqual((await listed(c)).sort(), hs.map((h) => h.pubkey).sort(), 'RETAINERS.md: "An outage of the OHTTP relay is nobody’s failure"');
  });

  it('wait for one slow seeder once, not once for each video', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const vs = Array.from({ length: 5 }, (_, i) => makeVideo({ title: `video ${i}` }));
    const c = await setup(clean, { video: vs[0]! });
    const slow = await standIn(clean, vs, { first: async (req) => (/^\/[0-9a-f]{64}$/.test(req.url ?? '') && (await sleep(1000)), false) }); // (it has 30 seconds for each of the two answers)
    for (const v of vs) await c.pool.publish(offer(slow.sk, v, slow.url));
    const took = async (n: number) => {
      const agent = await c.agent({ budgetPerDay: 60, firstSegments: 1 }, { videos: async () => vs.slice(0, n).map((v) => asVideo(v)) });
      const t0 = performance.now();
      await agent.tick();
      await agent.close();
      return performance.now() - t0;
    };
    const [one, five] = [await took(1), await took(5)];
    t.diagnostic(`a round with one video: ${(one / 1000).toFixed(1)} s; with five: ${(five / 1000).toFixed(1)} s. At 60 s a video, 50 videos take 50 minutes, and a stream that begins has no seeder until then`);
    assert.ok(five < 2.5 * one, 'videos are tested one after another');
  });

  it('are not held up by names that nobody answers for, looked up again each time', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    // A relay with a public name, so that names in offers are looked up; it is the one here.
    const url = 'wss://relay.example';
    const pool = { urls: [url], query: (...a: Parameters<RelayPool['query']>) => c.pool.query(...a), publish: async (...a: Parameters<RelayPool['publish']>) => new Map([[url, [...(await c.pool.publish(...a)).values()][0]!]]) } as unknown as RelayPool;
    // The name server of slow.example takes the question and does not answer: the system gives up after 10 seconds or so. Here: 200 ms.
    const real = names.lookup;
    const asked: string[] = [];
    names.lookup = (async (host: string) => {
      asked.push(host);
      await sleep(200);
      throw Object.assign(new Error('timed out'), { code: 'EAI_AGAIN' });
    });
    clean.add(() => void (names.lookup = real));
    for (let i = 0; i < 40; i++) await c.pool.publish(offer(newSk(), c.video, `http://s${i}.slow.example`));
    const agent = await c.agent({}, { relays: pool });
    const ms: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      await agent.tick();
      ms.push(performance.now() - t0);
    }
    t.diagnostic(`40 free offers: ${asked.length} names looked up in three rounds, which took ${ms.map((x) => (x / 1000).toFixed(1)).join(', ')} s. With 500 offers and 10 s a name: 83 minutes a round, for each video`);
    assert.ok(asked.length > 0, 'control: names are looked up');
    assert.ok(ms[2]! < 2000, 'one after another, without a limit, and all of them again at the next round');
  });
});

describe('a seeder that cheats', { skip: noMint, timeout: 300_000 }, () => {
  it('cannot send the agent’s tests to another address (when they go without an OHTTP relay)', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const asked: string[] = [];
    const inside = await listen((req, res) => (asked.push(`${req.method} ${req.url}`), res.writeHead(200).end()));
    clean.add(inside.close);
    const m = await standIn(clean, [c.video], { first: (req, res) => (/^\/[0-9a-f]{64}$/.test(req.url ?? '') ? (res.writeHead(302, { Location: `${inside.url}/admin/reset?now=1` }).end(), true) : false) });
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const agent = await c.agent({});
    for (let i = 0; i < 2; i++) await agent.tick();
    assert.ok(m.log.length > 0, 'control: it was tested');
    assert.deepEqual(asked, [], 'what is signed is sent with redirects refused; the tests follow them, to any host and path');
  });

  it('cannot tell a test from a viewer by what is asked for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    // A creator's key server, and the page's own code as the viewer.
    let to = '';
    const front = await listen(async (req, res) => {
      const r = await fetch(to + req.url!, { headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => /^x-/.test(k))) as Record<string, string> });
      res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => /^x-/.test(k)))).end(Buffer.from(await r.arrayBuffer()));
    });
    clean.add(front.close);
    const v = makeVideo({ segments: 2000, bytes: 64, keyServer: front.url });
    const c = await setup(clean, { video: v });
    const id = v.manifest.contentId;
    for (const d of ['public', 'private']) await mkdir(join(c.root, d, id), { recursive: true });
    await writeFile(join(c.root, 'public', id, 'manifest.json'), v.blobs.get(v.manifestSha256)!);
    await writeFile(join(c.root, 'private', id, 'keys.json'), JSON.stringify({ keys: v.keys.map((k) => k.toString('hex')) }));
    const ks = await startKeyServer({ outDir: c.root, mintUrl: MINT, port: 0, ticketSk: c.lockSk, ohttp: false });
    clean.add(() => ks.close());
    to = ks.url;
    const free = await host([v]);
    clean.add(free.close);
    let ahead = 0;
    const real = Date.now;
    Date.now = () => real() + ahead;
    clean.add(() => void (Date.now = real));

    // A viewer asks for one segment after another; a test, for one at random. So it serves whoever begins, says "busy" to
    // whoever goes on from a segment that was just asked for, and shows the creator all their tickets.
    const place = new Map(v.manifest.segments.map((x, i) => [`/${x.cipherSha256}`, i]));
    const asked: { i: number; at: number }[] = [];
    const m = await standIn(clean, [v], {
      first: (req, res) => {
        const [i, ticket] = [place.get(req.url ?? ''), req.headers['x-ppk-ticket']];
        if (i === undefined || typeof ticket !== 'string') return false;
        const goesOn = asked.some((x) => x.i < i && x.i >= i - 8 && Date.now() - x.at < 40_000);
        asked.push({ i, at: Date.now() });
        if (goesOn && !m.got.includes(ticket)) m.got.push(ticket);
        return goesOn && (res.writeHead(503).end(), true);
      },
    });
    await c.pool.publish(offer(m.sk, v, m.url, { expires: now() + 86_400 }));
    const agent = await c.agent({ firstSegments: 200, maxSegments: 200, minTests: 3, testSegments: DEFAULT_POLICY.testSegments, budgetPerDay: 1000 }, { sats: 600 });
    const st = () => sellers(agent, v)[m.pubkey]!;
    for (let i = 0; i < 5 && !st()?.retained; i++) await agent.tick();
    assert.ok(st()?.retained, 'control: retained');

    let [wanted, gave, busy] = [0, 0, 0];
    for (let viewer = 0; viewer < 8; viewer++) {
      let mirrors = true;
      const page = new KeySession(v.manifest, `${free.url}/${v.manifestSha256}.json`, await wallet(80), {
        budget: 70, mode: 'online', patienceMs: 0, sources: (i) => [`${mirrors ? free.url : 'http://127.0.0.1:1'}/${v.manifest.segments[i]!.cipherSha256}`],
        retained: { creator: c.creator, ticketKey: ticketPublic(c.ticketSk), sellers: [{ seller: m.pubkey, url: m.url }] },
        onEvent: (e) => void (e.type === 'mirror' && e.how === 'ticket' && (wanted++, e.ok ? gave++ : e.busy && busy++)),
      });
      const from = Math.floor(Math.random() * 1900);
      await page.buyKey(from);
      for (let k = 1; k < 8; k++) {
        ahead += 4000; // a segment lasts four seconds
        mirrors = false; // the free ones are busy
        await page.fetchCipher(from + k).catch(() => undefined);
        mirrors = true;
        await page.buyKey(from + k);
      }
      ahead += 60_000;
      await agent.tick();
    }
    const failed = st().tests - st().passed;
    t.diagnostic(`eight viewers wanted ${wanted} segments from it: ${gave} served, ${busy} times "busy"; credited with ${st().delivered} deliveries; tests failed: ${failed} of ${st().tests}; ${st().retained ? 'still retained' : 'dropped'}`);
    assert.ok(wanted >= 24 && gave <= wanted / 4, 'control: its viewers got little');
    assert.ok(!st().retained, 'RETAINERS.md: "buy a random segment … as a viewer does"; no viewer asks for one segment only');
  });

  it('never knows that no test can come now', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    // It serves rubbish right after each request that the creator signed, and well at all other times.
    let signed = 0;
    let [junk, well] = [0, 0];
    const m = await standIn(clean, [c.video], {
      first: (req, res) => {
        if (/^\/capacity/.test(req.url ?? '')) signed = performance.now();
        else if (typeof req.headers['x-ppk-ticket'] === 'string') {
          if (performance.now() - signed < 170) return junk++, m.got.push(req.headers['x-ppk-ticket']), res.writeHead(200).end('rubbish'), true;
          well++;
        }
        return false;
      },
    });
    await c.pool.publish(offer(m.sk, c.video, m.url, { expires: now() + 3600 }));
    // Rounds by themselves, at random moments, 1 s apart in the mean (by default 60 s; the shortest gap is a fifth of it).
    const agent = await startRetainerAgent({
      nostrSk: c.nostrSk, ticketSk: c.lockSk, dbFile: join(c.root, 'timed.db'), relays: c.pool, wallet: await wallet(1500), checkMs: 1000, pace: 0, videos: async () => [asVideo(c.video)],
      policy: { budgetPerDay: 1500, firstSegments: 600, maxSegments: 600, minTests: 1, minPass: 0.99, testEverySec: 0.001, recordEverySec: 1e6 },
    });
    clean.add(() => agent.close());
    const st = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
    assert.ok(await until(() => !!st()?.retained, 20_000), 'control: retained');
    const [tests0, passed0] = [st()!.tests, st()!.passed];
    let viewers = 0;
    for (const end = Date.now() + 40_000; Date.now() < end && st()!.retained; viewers++) {
      await sleep(80 + Math.random() * 80);
      void use(c, m.url, m.pubkey, c.ticketSk, blob(c.video, viewers)).catch(() => undefined);
    }
    const [tests, passed] = [st()!.tests - tests0, st()!.passed - passed0];
    t.diagnostic(`${viewers} viewers: ${junk} got rubbish (${Math.round((100 * junk) / viewers)}%); ${passed} of ${tests} tests passed; still ${st()!.retained ? 'retained' : 'not retained'}`);
    assert.ok(!st()!.retained || (tests >= 20 && junk >= 20), 'control: many of both, or found out before');
    assert.ok(passed < tests, 'after a signed request no test comes for a fifth of the mean time between rounds (12 s by default)');
  });

  it('is not paid twice for one ticket when the creator’s folder was lost', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
    clean.add(() => mirror.close());
    const m = await standIn(clean, [c.video]); // it shows all tickets it ever got, and does not say how many it had before
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const w = await wallet(200);
    const count = async () => readHistory((await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [c.creator] }])).events, c.creator, c.video.manifestSha256).sellers.get(m.pubkey)?.delivered ?? 0;
    const first = await c.agent({ recordEverySec: 0, testEverySec: 1e6, firstSegments: 20 }, { wallet: w, sources: [mirror.url] });
    await first.tick();
    for (let i = 0; i < 5; i++) await use(c, m.url, m.pubkey, c.ticketSk, blob(c.video, i));
    await first.tick();
    assert.equal(await count(), 5, 'control: five viewers, five in the record');
    await first.close();
    await sleep(1100);
    const next = await c.agent({ recordEverySec: 0, testEverySec: 1e6, firstSegments: 20 }, { wallet: w, sources: [mirror.url] }); // the same keys, an empty folder
    for (let i = 0; i < 3; i++) await next.tick();
    t.diagnostic(`the record goes on, and says ${await count()} for the same five`);
    assert.equal(await count(), 5, 'the old tickets are published in the creator’s own files, and are not looked at');
  });
});

describe('the agent and a stream', { skip: noMint, timeout: 120_000 }, () => {
  it('promises no bonus that can never be paid', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const [old, live] = [makeVideo({ price: 2, title: 'old' }), makeVideo({ price: 2, title: 'on air' })];
    const c = await setup(clean, { video: old });
    const videos: RetainedVideo[] = [asVideo(old)];
    // It keeps the tickets of each video apart, as an honest one does, and takes a bonus.
    const h = await standIn(clean, [old, live], {
      first: (req, res) => (req.url === '/capacity/bonus' ? (res.writeHead(200).end('{}'), true) : false),
      tickets: (after, req) => {
        const key = ticketKeyId(ticketPublic(ticketSecret(c.lockSk, /tickets\/([0-9a-f]{32})/.exec(req.url!)![1]!)), c.creator);
        return h.got.map((x) => x.split('.')).filter((x) => x[2] === key).slice(after).map(([nonce, sig], i) => ({ nonce: nonce!, sig: sig!, n: after + i + 1 }));
      },
    });
    await c.pool.publish(offer(h.sk, old, h.url, { expires: now() + 86_400 }));
    const agent = await c.agent({ ...DEFAULT_POLICY, minTests: 1, testEverySec: 1e6, minDelivered: 3, bonusPct: 100, budgetPerDay: 1000 }, { sats: 600, videos: async () => videos });
    await agent.tick();
    for (let i = 0; i < 5; i++) await use(c, h.url, h.pubkey, ticketSecret(c.lockSk, old.manifest.contentId), blob(old, i));
    await agent.tick();
    const onAir = { ended: false, price: 2 };
    videos.push(asVideo({ ...live, manifest: { ...live.manifest, createdAt: new Date().toISOString() } }, { live: onAir }));
    await agent.tick();
    assert.ok(sellers(agent, live)[h.pubkey]?.retained, 'control: retained for the stream');
    const { events } = await c.pool.query([{ kinds: [KIND.retainers], authors: [c.creator], '#d': [live.manifest.contentId] }]);
    const promised = parseRetainerList(events[0]!)?.bonus;
    for (let i = 0; i < 40; i++) await use(c, h.url, h.pubkey, ticketSecret(c.lockSk, live.manifest.contentId), blob(live, i));
    await agent.tick();
    const earned = sellers(agent, live)[h.pubkey]!.loyal?.earned ?? 0;
    assert.ok(earned >= 40_000, 'control: forty segments delivered, a bonus of one sat each');
    onAir.ended = true;
    for (let i = 0; i < 2; i++) await agent.tick();
    const paid = c.log.filter((x) => /loyalty bonus/.test(x)).length;
    t.diagnostic(`the stream’s list promises ${promised ? `${promised.pct}% after ${promised.days} days in a row` : 'nothing'}; the seeder earned ${earned / 1000} sat of it; the stream is over, and it was paid ${paid} times`);
    assert.ok(!promised || paid > 0, 'no stream lasts for thirty days');
  });

  it('or a new video: does not fail a seeder it asked on a trusted creator’s word before it knows the seeder’s OHTTP keys', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const h = await honest(c, clean, { ohttp: true, fetchTimeoutSec: 30 }, makeVideo({ title: 'another creator’s' }));
    const relay = await startOhttpRelay({});
    clean.add(() => relay.close());
    const other = newSk();
    const theirs = { contentId: 'aa'.repeat(16), manifestSha256: 'cd'.repeat(32) };
    const bought = await buyCapacity(h.url, other, { manifest: { contentId: theirs.contentId }, manifestSha256: theirs.manifestSha256 } as unknown as Video, await wallet(20), { segments: 5 });
    assert.equal(bought.status, 200, 'control: a trusted creator retains it');
    await c.pool.publish(retainerListEvent({ contentId: theirs.contentId, manifestSha256: theirs.manifestSha256, ticketKey: 'ab'.repeat(96), retained: [{ seller: h.pubkey, url: h.url, since: now(), receipt: bought.body }] }, other));
    // This creator's mirror takes two seconds a file: the seeder has no segment yet, and so no offer, at the agent's next look.
    const slow = await listen(async (req, res) => {
      await sleep(2000);
      const b = c.video.blobs.get(/^\/([0-9a-f]{64})/.exec(req.url ?? '')?.[1] ?? '');
      return b ? res.writeHead(200).end(b) : res.writeHead(404).end();
    });
    clean.add(slow.close);
    const agent = await c.agent({ trust: [pubkeyOf(other)], firstSegments: 40 }, { sources: [slow.url], testVia: new OhttpClient({ relay: relay.url }) });
    await agent.tick();
    assert.ok(sellers(agent, c.video)[h.pubkey]?.retained, 'control: asked, and paid');
    await agent.tick();
    const s = sellers(agent, c.video)[h.pubkey]!;
    t.diagnostic(`tests: ${s.tests}, passed: ${s.passed}; its offer for this video is not there yet`);
    assert.equal(s.tests - s.passed, 0, 'without its keys nothing was sent to it at all, and that is counted as its failure, in the public record too');
  });
});
