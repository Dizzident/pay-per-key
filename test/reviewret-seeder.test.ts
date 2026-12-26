/**
 * Review of retainers (docs/RETAINERS.md): the seeder's side: what one cheap order for capacity (POST
 * /capacity, open to anyone with a Nostr key) can do to it, and whether a
 * ticket buys one segment. Each test says what should hold. Needs a test mint
 * (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { request } from 'node:http';
import { checkOwnTicket, ownTicket, ticketHeader, ticketPublic, ticketSecret, unpackTickets, type Ticket } from '../src/lib/tickets.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { startCapacity } from '../src/tube/capacity.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { KIND, RelayPool, pubkeyOf } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { readHistory } from '../src/tube/retainer-events.ts';
import { MINT, Cleanup, bodyOf, buyCapacity, host, listen, makeVideo, newSk, noMint, now, offer, seeder, sellerAt, servedFor, setup, sleep, until, wallet } from './reviewret-lib.ts';

/** Show a ticket of this ticket key and creator: a new one made out to the seeder there, or `t`. */
const withTicket = async (url: string, blob: string, sk: Uint8Array, creator: string, t?: Ticket) =>
  fetch(`${url}/${blob}`, { headers: { 'X-PPK-Ticket': ticketHeader(t ?? ownTicket(sk, { creator, seller: await sellerAt(url) }), ticketPublic(sk), creator) } }).then(async (r) => ({ status: r.status, body: r.status === 200 ? undefined : await r.text() }));

describe('an order for one segment', { skip: noMint, timeout: 240_000 }, () => {
  it('does not make the seeder spend more on buying the video from others than it was paid', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool } = await setup(clean);
    // The attacker's own video, sold by the attacker's own seeder at 2 a segment.
    const v = makeVideo({ segments: 20 });
    const free = await host([v]);
    clean.add(free.close);
    const attackers = await seeder(root, pool, { price: 2 });
    clean.add(() => attackers.close());
    await attackers.seed(v.manifestSha256, [free.url]);
    // The victim has 200 sat of its own to work with.
    const purse = await wallet(200);
    const victim = await seeder(root, pool, { wallet: purse, fetchTimeoutSec: 5 });
    clean.add(() => victim.close());

    const got = await buyCapacity(victim.url, newSk(), v, await wallet(10), { segments: 1, sources: [attackers.url] });
    assert.equal(got.status, 200, 'control: the order was taken');
    assert.ok(await until(() => victim.stats.fetched + victim.stats.dropped >= 1, 60_000), 'control: it tried to copy the video');
    t.diagnostic(`paid 1 sat, the victim paid the attacker's seeder ${victim.stats.spentUpstream} sat for ${victim.stats.segmentsBought} segments; its purse went from 201 to ${victim.balance} (some of it in channels)`);
    assert.ok(victim.stats.spentUpstream <= 1, `it was paid 1 sat and spent ${victim.stats.spentUpstream}`);
    assert.ok(victim.balance >= 200, `nor did it pay fees for channels: ${victim.balance} of 200 left`);
  });

  it('nor does it do so again at every housekeeping pass when the copy never completes', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool } = await setup(clean);
    const v = makeVideo({ segments: 6 });
    const last = v.manifest.segments.at(-1)!.cipherSha256;
    const free = await host([v]);
    clean.add(free.close);
    // The attacker's seeder, announced on a relay the victim does not read, behind a proxy that never has the last segment.
    const other = await startRelay({ name: 'other' });
    clean.add(() => other.close());
    const otherPool = new RelayPool([other.url]);
    clean.add(() => otherPool.close());
    const back = await seeder(root, otherPool, { price: 2 });
    clean.add(() => back.close());
    await back.seed(v.manifestSha256, [free.url]);
    const front = await listen(async (req, res) => {
      if (req.url!.startsWith(`/${last}`)) return res.writeHead(404).end();
      const to = new URL(req.url!, back.url);
      const body = req.method === 'GET' ? undefined : await bodyOf(req);
      const r = request(to, { method: req.method, headers: { ...req.headers, host: to.host } }, (x) => (res.writeHead(x.statusCode!, x.headers), x.pipe(res)));
      r.on('error', () => res.destroy());
      r.end(body);
    });
    clean.add(front.close);
    await pool.publish(offer(newSk(), v, front.url, { price: 2 }));
    const victim = await seeder(root, pool, { wallet: await wallet(400), fetchTimeoutSec: 3 });
    clean.add(() => victim.close());

    assert.equal((await buyCapacity(victim.url, newSk(), v, await wallet(10), { segments: 1, sources: [front.url] })).status, 200);
    const spent: number[] = [];
    // (The second try comes ten seconds after the first at the earliest.)
    for (let i = 0; i < 2; i++) {
      assert.ok(await until(async () => (await victim.tick(), victim.stats.dropped > i), 40_000), 'control: the copy failed and was dropped');
      spent.push(victim.stats.spentUpstream);
    }
    t.diagnostic(`spent upstream after each round: ${spent.join(', ')} sat, for one order of 1 sat`);
    assert.deepEqual(spent, [0, 0], 'it buys the same video again from scratch, at every pass, for as long as the order runs (up to 90 days)');
  });

  it('for another manifest that lists the same segments does not take over the copy others paid for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video, nostrSk, lockSk } = await setup(clean);
    const free = await host([video]);
    clean.add(free.close);
    const s = await seeder(root, pool);
    clean.add(() => s.close());
    const sk = ticketSecret(lockSk, video.manifest.contentId);
    const w = await wallet(60);
    assert.equal((await buyCapacity(s.url, nostrSk, video, w, { segments: 20, sources: [free.url], ticketKey: ticketPublic(sk) })).status, 200);
    assert.ok(await until(() => s.stats.fetched === 1));
    const blob = video.manifest.segments[0]!.cipherSha256;
    assert.equal((await withTicket(s.url, blob, sk, pubkeyOf(nostrSk))).status, 200, 'control: the creator’s tickets work');

    // A stranger's manifest: its own signature and title, the same encrypted segments (their hashes are public).
    const copy = makeVideo({ like: video, title: 'another' });
    const evil = await host([copy]);
    clean.add(evil.close);
    assert.equal((await buyCapacity(s.url, newSk(), copy, w, { segments: 1, sources: [evil.url] })).status, 200);
    assert.ok(await until(() => s.stats.fetched === 2));
    const after = await withTicket(s.url, blob, sk, pubkeyOf(nostrSk));
    assert.deepEqual([after.status, after.body], [200, undefined], 'the creator paid for 20 segments; its viewers’ tickets are refused (and used up: a 400 is not given back)');
  });

  it('…nor delete it when that order has run out', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video, nostrSk, lockSk } = await setup(clean);
    const free = await host([video]);
    clean.add(free.close);
    const s = await seeder(root, pool, { idleSec: 0 });
    clean.add(() => s.close());
    const sk = ticketSecret(lockSk, video.manifest.contentId);
    const w = await wallet(60);
    await buyCapacity(s.url, nostrSk, video, w, { segments: 20, sources: [free.url], ticketKey: ticketPublic(sk) });
    assert.ok(await until(() => s.stats.fetched === 1));
    const blob = video.manifest.segments[0]!.cipherSha256;
    const copy = makeVideo({ like: video, title: 'another' });
    const evil = await host([copy]);
    clean.add(evil.close);
    const evilSk = newSk();
    await buyCapacity(s.url, evilSk, copy, w, { segments: 1, sources: [evil.url] });
    assert.ok(await until(() => s.stats.fetched === 2));
    assert.equal((await withTicket(s.url, blob, ticketSecret(evilSk, copy.manifest.contentId), pubkeyOf(evilSk))).status, 200, 'control: the stranger’s one segment, now used');
    await sleep(20);
    await s.tick();
    await s.tick();
    assert.deepEqual(s.seeding().map((x) => x.title), ['a video'], 'control: the stranger’s is dropped, the creator’s is still held');
    await sleep(500);
    const after = await withTicket(s.url, blob, sk, pubkeyOf(nostrSk));
    assert.equal(after.status, 200, `the segments the creator paid for are gone for good (${after.body})`);
  });

  it('is refused when there is no room for the video, not paid and forgotten', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video, nostrSk } = await setup(clean);
    const theirs = [makeVideo(), makeVideo(), makeVideo()];
    const free = await host([video, ...theirs]);
    clean.add(free.close);
    const s = await seeder(root, pool, { maxVideos: 3 });
    clean.add(() => s.close());
    const w = await wallet(400);
    assert.equal((await buyCapacity(s.url, newSk(), theirs[0]!, w, { segments: 1, sources: [free.url], until: now() + 90 * 86_400 - 60 })).status, 400, 'three months for 1 sat');
    for (const v of theirs) assert.equal((await buyCapacity(s.url, newSk(), v, w, { segments: 90, sources: [free.url], until: now() + 90 * 86_400 - 60 })).status, 200);
    assert.ok(await until(() => s.stats.fetched === 3));
    const got = await buyCapacity(s.url, nostrSk, video, w, { segments: 20, sources: [free.url] });
    await sleep(1500);
    await s.tick();
    await sleep(1500);
    const held = s.seeding().some((x) => x.manifestSha256 === video.manifestSha256);
    t.diagnostic(`3 strangers paid for 90 days; the creator’s order for 20 segments: status ${got.status}, video held: ${held}`);
    assert.equal(got.status, 409);
    assert.ok(w.balance > 60, 'control: it kept the money of that order (refused before it was looked at)');
    assert.ok(!held, 'it took 20 sat and signed a receipt for a video it has no room for');
  });

  it('is not one of any number of copies made at once (from wanted notes it makes two)', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool } = await setup(clean);
    const videos = Array.from({ length: 12 }, () => makeVideo({ segments: 2 }));
    let open = 0;
    let most = 0;
    // The buyer's own host: sends the manifest, then a little of each segment, and goes on for as long as it is asked to wait.
    const slow = await listen((req, res) => {
      const id = req.url!.slice(1, 65);
      const v = videos.find((x) => x.blobs.has(id));
      if (!v) return res.writeHead(404).end();
      if (v.manifestSha256 === id) return res.writeHead(200).end(v.blobs.get(id));
      most = Math.max(most, ++open);
      res.on('close', () => open--);
      return res.writeHead(200).write(Buffer.alloc(100_000)); // (up to 64 MB each is kept in memory)
    });
    clean.add(slow.close);
    const s = await seeder(root, pool, { fetchTimeoutSec: 6 });
    clean.add(() => s.close());
    const w = await wallet(60);
    for (const v of videos) await buyCapacity(s.url, newSk(), v, w, { segments: 1, sources: [slow.url] });
    await sleep(1000);
    t.diagnostic(`12 orders of 1 sat: ${most} segments being received at once, each kept in memory, up to 64 MB each`);
    assert.ok(most <= 2, `${most} at once`);
  });

  it('does not make the seeder ask an address of the buyer’s choice again and again for as long as the order runs', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    let asked = 0;
    const third = await listen((_, res) => (asked++, res.writeHead(404).end())); // someone else's server
    clean.add(third.close);
    const s = await seeder(root, pool, { fetchTimeoutSec: 2 });
    clean.add(() => s.close());
    const sources = Array.from({ length: 8 }, (_, i) => `${third.url}/${i}`);
    assert.equal((await buyCapacity(s.url, newSk(), video, await wallet(120), { segments: 90, sources, until: now() + 90 * 86_400 - 60 })).status, 200);
    const passes: number[] = [];
    for (let i = 0; i < 3; i++) {
      const before = asked;
      await sleep(5000); // (one try: 2 s here, 60 s by default)
      passes.push(asked - before);
      await s.tick(); // (by itself every 5 seconds)
    }
    t.diagnostic(`requests to that address in each pass: ${passes.join(', ')}; the order runs for 90 days`);
    assert.ok(passes[2]! < passes[0]! / 2, 'it never gives up nor slows down');
  });

  it('for one segment does not push out a video that is selling', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    const theirs = [makeVideo(), makeVideo()];
    const free = await host([video, ...theirs]);
    clean.add(free.close);
    const s = await seeder(root, pool, { maxVideos: 2 });
    clean.add(() => s.close());
    const w = await wallet(60);
    await s.seed(video.manifestSha256, [free.url]);
    for (let i = 0; i < 5; i++) assert.equal((await fetch(`${s.url}/${video.manifest.segments[i]!.cipherSha256}`, { headers: { 'X-Cashu': (await w.pay(1)).token } })).status, 200);
    assert.deepEqual(s.seeding().map((x) => [x.title, x.sales]), [['a video', 5]], 'control: it sells');
    const got = [];
    for (const v of theirs) got.push((await buyCapacity(s.url, newSk(), v, w, { segments: 1, sources: [free.url] })).status);
    assert.deepEqual(got, [200, 409], 'room for one more, and then none');
    assert.ok(await until(() => s.stats.fetched === 2));
    assert.ok(s.seeding().some((x) => x.manifestSha256 === video.manifestSha256), `gone for two orders of 1 sat; held now: ${s.seeding().map((x) => `${x.sales} sales`).join(', ')}`);
  });

  it('does not slow down every other request', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root } = await setup(clean);
    const db = new StateDb(join(root, 'slow.db'));
    clean.add(() => db.close());
    // (The money is taken as given here: 300 orders of 1 sat through the mint would take a minute.)
    const cap = startCapacity({ db, sk: newSk(), unit: 'sat', url: () => s.url, price: () => 1, maxOwed: 100_000, hold: () => undefined, log: () => undefined, take: async () => undefined, took: async () => false });
    const s = await listen((req, res) => {
      const u = new URL(req.url!, 'http://x');
      return cap.route(req, u.pathname, u.searchParams, (st, b) => void res.writeHead(st).end(b));
    });
    clean.add(s.close);
    const long = `http://127.0.0.1:1/${'x'.repeat(270)}`;
    const longer = `http://127.0.0.1:1/${'x'.repeat(240_000)}`;
    const ms = () => {
      const t0 = performance.now();
      cap.owed(); // what the seeder asks for every paid request, before it looks at the payment
      return performance.now() - t0;
    };
    const w = { pay: async () => ({ token: 'x', cost: 1 }) } as unknown as ViewerWallet;
    const none = ms();
    assert.equal((await buyCapacity(s.url, newSk(), makeVideo({ segments: 1, bytes: 16 }), w, { segments: 1, sources: [longer] })).status, 400, 'no address is that long');
    for (let i = 0; i < 300; i++) assert.equal((await buyCapacity(s.url, newSk(), { ...makeVideo({ segments: 1, bytes: 16 }) }, w, { segments: 1, sources: [long] })).status, 200);
    const many = ms();
    t.diagnostic(`"is anything owed?", asked for every paid request: ${none.toFixed(1)} ms with no order, ${many.toFixed(0)} ms after 300 orders of 1 sat with long addresses`);
    assert.ok(many < 20, `${many.toFixed(0)} ms, all of it blocking, several times a request: every order ever taken is read and parsed`);
  });

  it('nor does a made-up ticket cost more to refuse because many bought a little of the same video', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    const free = await host([video]);
    clean.add(free.close);
    const s = await seeder(root, pool);
    clean.add(() => s.close());
    const w = await wallet(200);
    const junk = async () => {
      const ms: number[] = [];
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        assert.equal((await withTicket(s.url, video.manifest.segments[0]!.cipherSha256, ticketSecret(newSk(), 'cc'.repeat(16)), pubkeyOf(newSk()))).status, 400);
        ms.push(performance.now() - t0);
      }
      return ms.sort((a, b) => a - b)[1]!;
    };
    await buyCapacity(s.url, newSk(), video, w, { segments: 1, sources: [free.url] });
    assert.ok(await until(() => s.stats.fetched === 1));
    const one = await junk();
    for (let i = 0; i < 39; i++) await buyCapacity(s.url, newSk(), video, w, { segments: 1, sources: [free.url] });
    const forty = await junk();
    t.diagnostic(`refusing one made-up ticket: ${one.toFixed(0)} ms with one buyer, ${forty.toFixed(0)} ms with forty (39 sat), all of it blocking the seeder`);
    assert.ok(forty < 4 * one + 20, `${one.toFixed(0)} ms became ${forty.toFixed(0)} ms (the doc says 11)`);
  });
});

describe('tickets at the seeder', { skip: noMint, timeout: 180_000 }, () => {
  it('a ticket buys one segment: not one more at each other seeder, for anyone who reads the published record', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
    clean.add(() => mirror.close());
    const free = await host([c.video]);
    clean.add(free.close);
    const [a, b] = [await seeder(c.root, c.pool, { name: 'A' }), await seeder(c.root, c.pool, { name: 'B' })];
    for (const s of [a, b]) {
      clean.add(() => s.close());
      await s.seed(c.video.manifestSha256, [free.url]);
    }
    const agent = await c.agent({ firstSegments: 10, recordEverySec: 0 }, { sources: [mirror.url] });
    for (let i = 0; i < 4 && Object.values(agent.state(c.video.manifest.contentId)?.sellers ?? {}).filter((s) => s.retained).length < 2; i++) await agent.tick();
    // Four viewers use a ticket each, at A.
    const blob = (i: number) => c.video.manifest.segments[i]!.cipherSha256;
    for (let i = 0; i < 4; i++) assert.equal((await withTicket(a.url, blob(i), c.ticketSk, c.creator)).status, 200, 'control: used at A');
    await agent.tick();
    // A stranger reads the creator's record, and the file of tickets it names.
    const h = readHistory((await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [c.creator] }])).events, c.creator, c.video.manifestSha256);
    const files = h.records.flatMap((r) => r.record.sellers.flatMap((s) => s.tickets ?? []));
    const tickets = (await Promise.all(files.map(async (f) => unpackTickets(new Uint8Array(await (await fetch(`${mirror.url}/${f}`)).arrayBuffer()))!))).flat();
    assert.equal(tickets.length, 4, 'control: the four are published');
    const before = b.stats.prepaidServed;
    const got = await Promise.all(tickets.map((x, i) => withTicket(b.url, blob(i), c.ticketSk, c.creator, x)));
    t.diagnostic(`the four used tickets at B: ${got.map((x) => x.status).join(', ')}; the creator’s capacity there went down by ${b.stats.prepaidServed - before}`);
    assert.deepEqual(got.map((x) => x.status), [400, 400, 400, 400], 'each used ticket is good again at every other seeder the creator pays');
  });

  it('are recorded for the creator whose tickets they are, not for whoever paid 1 sat with its public ticket key', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video, nostrSk, lockSk, creator } = await setup(clean);
    const free = await host([video]);
    clean.add(free.close);
    const s = await seeder(root, pool);
    clean.add(() => s.close());
    const sk = ticketSecret(lockSk, video.manifest.contentId);
    const w = await wallet(60);
    await buyCapacity(s.url, nostrSk, video, w, { segments: 10, sources: [free.url], ticketKey: ticketPublic(sk) });
    assert.ok(await until(() => s.stats.fetched === 1));
    // The thief (say, another retained seeder) makes a Nostr key that sorts before the creator's: two tries on average.
    let thief = newSk();
    while (pubkeyOf(thief) > creator) thief = newSk();
    assert.equal((await buyCapacity(s.url, thief, video, w, { segments: 3, sources: [], ticketKey: ticketPublic(sk) })).status, 200);
    for (let i = 0; i < 3; i++) assert.equal((await withTicket(s.url, video.manifest.segments[i]!.cipherSha256, sk, creator)).status, 200);
    const [theirs, ours] = [await servedFor(s.url, thief, video.manifest.contentId), await servedFor(s.url, nostrSk, video.manifest.contentId)];
    t.diagnostic(`three viewers’ tickets used here: shown to the creator ${ours.tickets.length}, to the thief ${theirs.tickets.length}`);
    assert.equal(ours.tickets.length, 3, 'whoever paid for them');
    const me = await sellerAt(s.url);
    assert.ok(ours.tickets.every((x) => checkOwnTicket(x, sk, { creator, seller: me })), 'control: good tickets');
    assert.equal(theirs.tickets.length, 0);
    assert.ok(ours.tickets.every((x) => !checkOwnTicket(x, sk, { creator, seller: pubkeyOf(thief) })), 'nor would they be worth anything as a delivery of its own');
  });

  it('those that are not even well-formed do not use up what was paid for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video, nostrSk, lockSk } = await setup(clean);
    const free = await host([video]);
    clean.add(free.close);
    const s = await seeder(root, pool, { perSecond: 20 });
    clean.add(() => s.close());
    const sk = ticketSecret(lockSk, video.manifest.contentId);
    await buyCapacity(s.url, nostrSk, video, await wallet(60), { segments: 20, sources: [free.url], ticketKey: ticketPublic(sk) });
    assert.ok(await until(() => s.stats.fetched === 1));
    const blob = video.manifest.segments[0]!.cipherSha256;
    await sleep(1010 - (Date.now() % 1000)); // the start of a second
    const junk = await Promise.all(Array.from({ length: 20 }, () => fetch(`${s.url}/${blob}`, { headers: { 'X-PPK-Ticket': 'x' } }).then((r) => (void r.body?.cancel(), r.status))));
    assert.ok(junk.every((x) => x === 400), 'control: refused');
    assert.equal((await withTicket(s.url, blob, sk, pubkeyOf(nostrSk))).status, 200, 'twenty free requests a second keep everyone out, those with capacity paid ahead included');
  });

  it('an order is not paid twice, nor lost, if the seeder stops between taking the money and writing it down', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root } = await setup(clean);
    const file = join(root, 'capacity.db');
    const purse = await ViewerWallet.open(MINT);
    const v = makeVideo();
    const sk = newSk();
    const sellerSk = newSk();
    const run = async (stopAfterTaking: boolean) => {
      const db = new StateDb(file);
      const cap = startCapacity({
        db, sk: sellerSk, unit: 'sat', url: () => s.url, price: () => 1, maxOwed: 100, hold: () => undefined, log: () => undefined,
        take: async (token, _amount, begin) => {
          begin('mark');
          const bad = await purse.receive(token).then(() => undefined, (e: Error) => ({ error: `payment rejected: ${e.message}` }));
          return stopAfterTaking && !bad ? new Promise<undefined>(() => undefined) : bad; // (the process ends here)
        },
        took: async (mark) => mark === 'mark' && purse.balance > 0, // (the seeder asks the mint for its own swap's outputs)
      });
      const s = await listen((req, res) => {
        const u = new URL(req.url!, 'http://x');
        return cap.route(req, u.pathname, u.searchParams, (st, b) => void res.writeHead(st).end(b));
      });
      return { url: s.url, stop: () => (s.close(), db.close()) };
    };
    const w = await wallet(20);
    const one = await run(true);
    const { token } = await w.pay(5);
    const id = randomBytes(16).toString('hex');
    await Promise.race([buyCapacity(one.url, sk, v, w, { segments: 5, id, token }).catch(() => undefined), sleep(1500)]);
    one.stop();
    assert.equal(purse.balance, 5, 'control: the seeder has the money');
    const two = await run(false);
    clean.add(two.stop);
    const again = await buyCapacity(two.url, sk, v, w, { segments: 5, id, token });
    assert.equal(again.status, 200, `the same order again: ${again.body.error}`);
  });
});
