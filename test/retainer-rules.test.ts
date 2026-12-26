/**
 * Rules of the retainers agent (docs/RETAINERS.md) that keep it from being
 * told stories: which addresses it asks, what a seeder may say about its
 * tickets, and what the record says when only a part of it is found. The
 * parts with a seeder need a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { ownTicket, ticketHeader, ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { mayAsk, plainAddress, saysPrivate } from '../src/tube/address.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { NO_CAPACITY, type ServedTicket } from '../src/tube/capacity.ts';
import { KIND, pubkeyOf, type NostrEvent } from '../src/tube/nostr.ts';
import { startRetainerAgent } from '../src/tube/retainer.ts';
import { addUp, readHistory, recordEvent, type StatRecord, type Sums } from '../src/tube/retainer-events.ts';
import { Cleanup, host, hostile, newSk, noMint, offer, seeder, setup, wallet } from './reviewret-lib.ts';

describe('addresses strangers chose', () => {
  it('on a private network are not asked, unless this is a test network on one machine', async () => {
    const inside = ['http://127.0.0.1:80', 'http://[::1]:80', 'http://10.1.2.3', 'http://192.168.1.1', 'http://172.20.0.1', 'http://169.254.169.254', 'http://[fd00::1]', 'http://[::ffff:10.0.0.1]', 'http://localhost:1', 'http://router.local', 'http://2130706433', 'http://0x7f.1'];
    for (const u of inside) assert.deepEqual([u, saysPrivate(u), await mayAsk(u, false), await mayAsk(u, true)], [u, true, false, true]);
    for (const u of ['http://1.1.1.1', 'https://[2606:4700::1111]:8443/base']) assert.deepEqual([u, saysPrivate(u), await mayAsk(u, false)], [u, false, true]);
  });
  it('name no query, fragment or password, on any network', () => {
    for (const u of ['http://a.example/x?y=', 'http://a.example/#', 'http://me:pw@a.example', 'ftp://a.example', 'nonsense', `http://a.example/${'x'.repeat(300)}`]) assert.equal(plainAddress(u), false, u);
    assert.equal(plainAddress('https://a.example/base'), true);
  });
});

describe('a record found in part', () => {
  const sk = newSk();
  const seller = 'ef'.repeat(32);
  const chain = (n: number, lie?: (r: StatRecord) => void) => {
    const out: NostrEvent[] = [];
    let sums: Sums[] = [];
    for (let i = 0; i < n; i++) {
      const r: StatRecord = { v: 1, contentId: 'aa'.repeat(16), manifestSha256: 'cd'.repeat(32), ticketKey: 'ab'.repeat(96), seq: i, ...(i && { prev: out[i - 1]!.id }), from: 100 * i, to: 100 * (i + 1), sellers: [{ seller, delivered: 3, tickets: 'ab'.repeat(32), tests: 2, passed: 1, bought: 10 }], before: sums };
      sums = addUp(sums, r.sellers);
      lie?.(r);
      out.push(recordEvent(r, sk));
    }
    return out;
  };
  const read = (evs: NostrEvent[]) => readHistory(evs, pubkeyOf(sk), 'cd'.repeat(32));
  it('still has the sums of the whole, and says where it begins', () => {
    const all = read(chain(6));
    const part = read(chain(6).slice(4));
    assert.deepEqual([all.complete, all.first, part.complete, part.first], [true, 0, true, 4]);
    assert.deepEqual([part.sellers.get(seller)!.delivered, part.sellers.get(seller)!.tests], [all.sellers.get(seller)!.delivered, all.sellers.get(seller)!.tests]);
    assert.equal(part.sellers.get(seller)!.delivered, 18);
  });
  it('with a hole in it, or sums that are not those of the records before, does not add up', () => {
    const c = chain(6);
    assert.match(read([c[2]!, c[3]!, c[5]!]).problems.join(), /record 4 is missing/);
    assert.match(read(chain(6, (r) => void (r.seq === 4 && r.before && (r.before = r.before.map((x) => ({ ...x, delivered: 999 }))))).slice(2)).problems.join(), /sums in record 4/);
  });
});

describe('what a seeder says of its tickets', { skip: noMint, timeout: 180_000 }, () => {
  it('"no capacity left" while its tickets do not show it is a failed test; from one that is used up it is not', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    // One serves nobody for a ticket and says that all is used. The other is honest, and its capacity was used by viewers since the last look.
    const liar = await hostile(c.video, { first: (req, res) => (req.headers['x-ppk-ticket'] ? (res.writeHead(409).end(NO_CAPACITY), true) : false) });
    clean.add(liar.close);
    const free = await host([c.video]);
    clean.add(free.close);
    const h = await seeder(c.root, c.pool);
    clean.add(() => h.close());
    await h.seed(c.video.manifestSha256, [free.url]);
    await c.pool.publish(offer(liar.sk, c.video, liar.url, { name: 'Liar' }));
    const agent = await c.agent({ firstSegments: 8, maxSegments: 8 }, { sats: 200 });
    const st = () => agent.state(c.video.manifest.contentId)?.sellers ?? {};
    for (let i = 0; i < 20 && !(st()[liar.pubkey]?.known && st()[h.pubkey]?.retained); i++) await agent.tick();
    let refused = 0;
    for (let round = 0; round < 6; round++) {
      // Viewers use all that is left at the honest one.
      for (let i = 0; i < 12; i++) {
        const r = await fetch(`${h.url}/${c.video.manifest.segments[i % 6]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(c.ticketSk, { creator: c.creator, seller: h.pubkey }), ticketPublic(c.ticketSk), c.creator) } });
        void r.body?.cancel();
        if (r.status === 409) refused++;
      }
      await agent.tick();
    }
    assert.ok(refused > 0, 'control: it ran out');
    assert.ok(c.log.some((x) => /^Liar dropped/.test(x)), c.log.join('; '));
    const s = st()[h.pubkey]!;
    assert.deepEqual([s.recent.filter((x) => !x.ok).length, s.restUntil], [0, 0], 'the honest one failed nothing');
    assert.ok(s.delivered >= 8);
  });

  it('a ticket shown twice ends it, and counts once', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const real: ServedTicket[] = [];
    const m = await hostile(c.video, { tickets: (after) => real.slice(after) });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const agent = await c.agent({ firstSegments: 10, testEverySec: 1e6, minTests: 1 });
    await agent.tick();
    const s = () => agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
    assert.ok(s().retained, 'control: retained');
    const one = ownTicket(c.ticketSk, { creator: c.creator, seller: m.pubkey });
    real.push({ ...one, n: 1 });
    await agent.tick();
    assert.deepEqual([s().delivered, !!s().retained], [1, true], 'control: counted');
    real.push({ ...one, n: 2 });
    await agent.tick();
    assert.deepEqual([s().delivered, !!s().retained], [1, false]);
  });
});

describe('the record of a creator', { skip: noMint, timeout: 180_000 }, () => {
  it('names the one before it when the creator changes its keys; a file a mirror has lost is sent again', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const dir = join(c.root, 'mirror');
    const mirror = await startBlossom({ name: 'M', dir, ohttp: false });
    clean.add(() => mirror.close());
    const free = await host([c.video]);
    clean.add(free.close);
    const h = await seeder(c.root, c.pool);
    clean.add(() => h.close());
    await h.seed(c.video.manifestSha256, [free.url]);
    const dbFile = join(c.root, 'retainers.db');
    const w = await wallet(200);
    const history = async (by: string) => readHistory((await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [by] }])).events, by, c.video.manifestSha256);
    const first = await c.agent({ recordEverySec: 0, firstSegments: 10 }, { sources: [mirror.url], dbFile, wallet: w });
    for (let i = 0; i < 3; i++) await first.tick();
    assert.equal((await fetch(`${h.url}/${c.video.manifest.segments[0]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(c.ticketSk, { creator: c.creator, seller: h.pubkey }), ticketPublic(c.ticketSk), c.creator) } })).status, 200);
    await first.tick();
    const old = await history(c.creator);
    const file = old.records.flatMap((r) => r.record.sellers.flatMap((x) => x.tickets ?? []))[0]!;
    const there = async () => (await fetch(`${mirror.url}/${file}`)).status;
    assert.equal(await there(), 200, 'control: on the mirror');
    await rm(join(dir, file));
    assert.equal(await there(), 404, 'control: lost');
    const real = Date.now;
    Date.now = () => real() + 25 * 3_600_000;
    try {
      await first.tick();
    } finally {
      Date.now = real;
    }
    assert.equal(await there(), 200, 'there again, a day later');
    const last = (await history(c.creator)).head;
    await first.close();

    const [nostrSk, ticketSk] = [newSk(), newSk()];
    const second = await startRetainerAgent({ nostrSk, ticketSk, dbFile, relays: c.pool, wallet: w, checkMs: 0, videos: async () => [{ manifest: c.video.manifest, manifestSha256: c.video.manifestSha256, sources: [mirror.url] }], policy: { budgetPerDay: 200, firstSegments: 10, minTests: 1, testEverySec: 0.001, recordEverySec: 0 } });
    clean.add(() => second.close());
    await second.tick();
    await second.tick();
    const next = await history(second.pubkey);
    assert.ok(next.complete && next.records.length > 0, next.problems.join());
    assert.deepEqual(next.records[0]!.record.after, { creator: c.creator, head: last });
    assert.equal(next.records[0]!.record.ticketKey, ticketPublic(ticketSecret(ticketSk, c.video.manifest.contentId)));
  });
});
