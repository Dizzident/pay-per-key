/**
 * Adversarial review of 5938476..HEAD (MAXREVIEW.md): the creator's retainer agent (src/tube/retainer.ts): money that
 * is neither spent nor taken back, and a list that endorses what the agent itself dropped. Each test says what should
 * hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson } from '../src/lib/canonical.ts';
import { signEd25519 } from '../src/lib/crypto.ts';
import type { LiveEntry } from '../src/lib/live.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { ownTicket } from '../src/lib/tickets.ts';
import { startCapacity, type ServedTicket } from '../src/tube/capacity.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { KIND } from '../src/tube/nostr.ts';
import { ownStreams } from '../src/tube/retainer.ts';
import { parseRetainerList, readHistory } from '../src/tube/retainer-events.ts';
import { liveStart } from './maxreview-lib.ts';
import { Cleanup, hostile, makeVideo, newSk, noMint, now, offer, setup, sha, wallet, type Video } from './reviewret-lib.ts';

type Ctx = Awaited<ReturnType<typeof setup>>;
const listed = async (c: Ctx) =>
  ((await c.pool.query([{ kinds: [KIND.retainers], authors: [c.creator], '#d': [c.video.manifest.contentId] }])).events.map((e) => parseRetainerList(e))[0]?.retained ?? []).map((r) => r.seller);
/** The clock of this process, moved on by `sec`. */
const clock = (clean: Cleanup) => {
  const real = Date.now;
  let ahead = 0;
  Date.now = () => real() + ahead;
  clean.add(() => void (Date.now = real));
  return (sec: number) => void (ahead += sec * 1000);
};
const busy = (req: { url?: string; method?: string }) => req.url === '/capacity' && req.method === 'POST';

describe('money set aside for a seeder', { skip: noMint, timeout: 120_000 }, () => {
  it('comes back when the seeder names a new address before it has answered, and then goes away', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    // Restarting when the order comes: 503, and nothing taken.
    const m = await hostile(c.video, { first: (req, res) => (busy(req) ? (res.writeHead(503).end('starting'), true) : false) });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const agent = await c.agent({ firstSegments: 40, maxSegments: 100 }, { sats: 200 });
    await agent.tick();
    const s = () => agent.state(c.video.manifest.contentId)?.sellers[m.pubkey];
    assert.ok(s()?.order, 'control: an order is on its way');
    assert.ok(agent.wallet.balance <= 160, 'control: and its money out of the wallet');
    // It comes up again at another address (a new port, a new lease), and is switched off for good a minute later.
    const go = clock(clean);
    go(60);
    await c.pool.publish(offer(m.sk, c.video, 'http://127.0.0.1:9'));
    m.close();
    await agent.tick();
    assert.ok(s()!.moved, 'control: the agent has seen the new address');
    for (let i = 0; i < 8; i++) {
      go(3 * 86_400);
      await agent.tick();
    }
    t.diagnostic(`24 days later: wallet ${agent.wallet.balance} of 200, the order ${s()?.order ? `still "on its way" (${s()!.order!.tries} tries)` : 'gone'}; ${c.log.join('; ')}`);
    assert.ok(agent.wallet.balance >= 190, `${200 - agent.wallet.balance} sat are in a token nobody spent and nobody asks back`);
  });

  it('comes back when the video is taken down before the seeder has answered', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const m = await hostile(c.video, { first: (req, res) => (busy(req) ? (res.writeHead(503).end('starting'), true) : false) });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url));
    let up = true;
    const agent = await c.agent({ firstSegments: 40, maxSegments: 100 }, { sats: 200, videos: async () => (up ? [{ manifest: c.video.manifest, manifestSha256: c.video.manifestSha256, sources: [] }] : []) });
    await agent.tick();
    assert.ok(agent.state(c.video.manifest.contentId)?.sellers[m.pubkey]?.order, 'control: an order is on its way');
    up = false; // (a stream is no longer among the videos an hour after its last segment, so a creator who switches the computer off after it is enough)
    const go = clock(clean);
    for (let i = 0; i < 8; i++) {
      go(3 * 86_400);
      await agent.tick();
    }
    t.diagnostic(`24 days later: wallet ${agent.wallet.balance} of 200`);
    assert.ok(agent.wallet.balance >= 190, `${200 - agent.wallet.balance} sat are in a token nobody spent and nobody asks back`);
  });

  it('is not given up for lost while the seeder, which took it, would still give the receipt', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    // An honest seeder's own code for orders (src/tube/capacity.ts). Its line fails just after it took the money, for ten minutes.
    const sk = newSk();
    const purse = await wallet(0);
    const db = new StateDb(join(c.root, 'capacity.db'));
    clean.add(() => db.close());
    let [took, down] = [false, false];
    const cap = startCapacity({
      db, sk, unit: 'sat', url: () => m.url, price: () => 1, maxOwed: 1000, hold: () => undefined, log: () => undefined,
      take: (token, _amount, begin) => (begin('mark'), purse.receive(token).then(() => undefined, (e: Error) => ({ error: `payment rejected: ${e.message}` }))),
      took: async () => took,
    });
    const m = await hostile(c.video, {
      sk,
      first: async (req, res) => {
        if (down) return res.destroy(), true;
        const u = new URL(req.url!, 'http://x');
        if (!u.pathname.startsWith('/capacity')) return false;
        await cap.route(req, u.pathname, u.searchParams, (status, body, h) => {
          if (busy(req) && !took) return (took = down = true), void res.destroy();
          res.writeHead(status, h).end(body);
        });
        return true;
      },
    });
    clean.add(m.close);
    await c.pool.publish(offer(sk, c.video, m.url, { expires: Math.floor(Date.now() / 1000) + 30 * 86_400 }));
    const agent = await c.agent({ firstSegments: 40, maxSegments: 100, testEverySec: 1e9 }, { sats: 200 });
    const go = clock(clean);
    await agent.tick();
    assert.ok(took && purse.balance >= 40, 'control: it has the money of the order');
    const order = agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!.order!;
    for (let i = 0; i < 9; i++) {
      go(60);
      await agent.tick();
    }
    down = false; // up again, ten minutes later
    for (let i = 0; i < 6; i++) {
      go(6 * 3600);
      await agent.tick();
    }
    const s = agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
    t.diagnostic(`order ${order.id.slice(0, 8)} for ${order.cost} sat: ${c.log.join('; ')}; retained now: ${!!s.retained}; still owed by the seeder: ${cap.owed()} segments`);
    assert.ok(!c.log.some((x) => /lost$/.test(x)), 'given up after five tries in five minutes, though the seeder would give the receipt for the same order for a week');
  });
});

describe('the list', { skip: noMint, timeout: 120_000 }, () => {
  it('does not name again a seeder that the agent has just dropped', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean, { video: makeVideo({ price: 4 }) });
    let [orders, broken, hold] = [0, false, true];
    const served: ServedTicket[] = [];
    const m = await hostile(c.video, {
      tickets: (after) => served.slice(after),
      first: (req, res) => {
        // From its second order on it answers 503 for a while; and it serves junk.
        if (busy(req)) return ++orders > 1 && hold ? (res.writeHead(503).end('busy'), true) : false;
        if (broken && (req.headers['x-ppk-ticket'] || req.headers['x-cashu'])) return res.writeHead(200).end('junk'), true;
        return false;
      },
    });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const agent = await c.agent({ firstSegments: 20, maxSegments: 100, minTests: 1, minDelivered: 3, testEverySec: 0.001, maxSeeders: 1 }, { sats: 400 });
    const s = () => agent.state(c.video.manifest.contentId)!.sellers[m.pubkey]!;
    await agent.tick();
    assert.deepEqual(await listed(c), [m.pubkey], 'control: retained and listed');
    // Viewers use 16 of the 20: time to buy more, and that order gets no answer yet.
    for (let i = 0; i < 16; i++) served.push({ ...ownTicket(c.ticketSk, { creator: c.creator, seller: m.pubkey }), n: i + 1 });
    await agent.tick();
    assert.ok(s().order, 'control: the second order is on its way');
    broken = true;
    for (let i = 0; i < 12 && s().retained; i++) await agent.tick();
    assert.ok(!s().retained && s().restUntil > Date.now() / 1000, `control: it failed its tests and was dropped (${c.log.join('; ')})`);
    const dropped = await listed(c);
    hold = false; // now it takes the order
    await agent.tick();
    await agent.tick();
    t.diagnostic(`${c.log.join('; ')}; listed after it was dropped: ${dropped.length}, and two looks later: ${(await listed(c)).length}; still serving junk`);
    assert.deepEqual(await listed(c), [], 'dropped "at once and whatever is left of its capacity", then endorsed again, though it is still failing and set aside for a while');
  });
});

describe('a video whose capacity ran out before anyone watched it', { skip: noMint, timeout: 120_000 }, () => {
  it('can have a retained seeder again, another one if need be', async (t) => {
    const month = async (maxSeeders: number) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const c = await setup(clean);
      const later = now() + 100 * 86_400;
      const first = await hostile(c.video, {}); // (honest: it serves what it is paid for)
      clean.add(first.close);
      await c.pool.publish(offer(first.sk, c.video, first.url, { expires: later }));
      const agent = await c.agent({ firstSegments: 20, maxSegments: 100, maxSeeders, days: 7, testEverySec: 3600 }, { sats: 200 });
      await agent.tick();
      assert.deepEqual(await listed(c), [first.pubkey], 'control: retained');
      const go = clock(clean);
      for (let i = 0; i < 8; i++) go(86_400), await agent.tick();
      assert.deepEqual(await listed(c), [], 'control: a week later it has run out, unused');
      // Now viewers find the video. Another good seeder offers it too, and the budget is there every day.
      const second = await hostile(c.video, {});
      clean.add(second.close);
      await c.pool.publish(offer(second.sk, c.video, second.url, { expires: later }));
      let retained = 0;
      for (let i = 0; i < 20 && !retained; i++) go(36 * 3600), await agent.tick(), (retained = (await listed(c)).length);
      const what = `places ${maxSeeders}: a month later ${retained} retained; the second seeder passed ${agent.state(c.video.manifest.contentId)!.sellers[second.pubkey]!.recent.filter((x) => x.ok).length} tests; wallet ${agent.wallet.balance}`;
      await clean.run();
      return { retained, what };
    };
    const [two, one] = [await month(2), await month(1)];
    t.diagnostic(`${two.what}; ${one.what}`);
    assert.equal(two.retained, 1, 'control: with a place free, the second seeder is retained');
    assert.equal(one.retained, 1, 'the one that ran out unused keeps the only place, and is passed over for as long as it offers the video');
  });
});

describe('a video that nobody watches', { skip: noMint, timeout: 120_000 }, () => {
  it('costs one purchase for each seeder at most, as docs/RETAINERS.md says', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const later = now() + 100 * 86_400;
    // Four honest seeders offer it, at 1 sat a segment. The policy is the default one.
    for (let i = 0; i < 4; i++) {
      const m = await hostile(c.video, { price: 1 });
      clean.add(m.close);
      await c.pool.publish(offer(m.sk, c.video, m.url, { price: 1, expires: later }));
    }
    const { DEFAULT_POLICY } = await import('../src/tube/retainer.ts');
    const agent = await c.agent({ ...DEFAULT_POLICY }, { sats: 2000 });
    const go = clock(clean);
    const days = async (n: number) => {
      const before = agent.wallet.balance;
      for (let i = 0; i < n * 3; i++) go(8 * 3600), await agent.tick(); // (every eight hours: the agent itself looks once a minute, so this is on the low side)
      return before - agent.wallet.balance;
    };
    const first = await days(9);
    const bought = c.log.filter((x) => /^retained:/.test(x)).length;
    assert.ok(bought >= 3, `control: three were paid ahead (${c.log.join('; ')})`);
    const quiet = await days(12);
    t.diagnostic(`the first nine days: ${first} sat (${bought} purchases of 20 segments, and tests); the next twelve days, with nothing retained and nobody watching: ${quiet} sat`);
    assert.ok(quiet <= 5, `it goes on costing ${(quiet / 12).toFixed(1)} sat a day for as long as anyone offers it: tests are bought with tokens once the capacity has run out`);
  });
});

describe('a live stream', { skip: noMint, timeout: 120_000 }, () => {
  it('that ended while the agent was off still gets its count on the record', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    // The creator's folder, as src/tube/live.ts writes it.
    const start = liveStart({ keyServer: 'http://127.0.0.1:9', segmentSeconds: 2 });
    const blobs = new Map<string, Buffer>([[start.sha256, start.raw]]);
    const entries = Array.from({ length: 12 }, (_, index) => {
      const bytes = randomBytes(1000);
      blobs.set(sha(bytes), bytes);
      const body = { type: 'live-entry', streamId: start.body.streamId, index, duration: 2, iv: randomBytes(16).toString('hex'), cipherSha256: sha(bytes), plainSha256: sha(randomBytes(8)), madeAt: now() } as LiveEntry;
      return { body, signature: signEd25519(canonicalJson(body), start.creator.privateKeyPem) };
    });
    const c = await setup(clean, { video: { manifestSha256: start.sha256, manifest: { contentId: start.body.streamId }, blobs } as unknown as Video });
    const dir = join(c.root, 'creator', 'public', start.body.streamId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'start.json'), start.raw);
    await writeFile(join(dir, 'live.json'), JSON.stringify({ start: { body: start.body, signature: (JSON.parse(start.raw.toString()) as { signature: string }).signature }, entries }));
    const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror') });
    clean.add(() => mirror.close());
    const videos = () => ownStreams(join(c.root, 'creator'), [mirror.url]);
    assert.equal((await videos()).length, 1, 'control: a stream on air');
    const served: ServedTicket[] = [];
    const m = await hostile(c.video, { tickets: (after) => served.slice(after) });
    clean.add(m.close);
    await c.pool.publish(offer(m.sk, c.video, m.url));
    const dbFile = join(c.root, 'agent.db');
    const policy = { liveSegments: 20, maxSegments: 100, testEverySec: 1e9 };
    const agent = await c.agent({ ...policy, testEverySec: 0.001 }, { videos, dbFile });
    await agent.tick();
    await agent.tick();
    assert.ok(agent.state(start.body.streamId)?.sellers[m.pubkey]?.retained, `control: paid ahead for it (${c.log.join('; ')})`);
    for (let i = 0; i < 6; i++) served.push({ ...ownTicket(c.ticketSk, { creator: c.creator, seller: m.pubkey }), n: i + 1 });
    await agent.tick();
    assert.equal(agent.state(start.body.streamId)!.sellers[m.pubkey]!.delivered, 6, 'control: six segments delivered to viewers, counted');
    // The creator ends the stream and switches the computer off for the night.
    await agent.close();
    const ago = (sec: number) => utimes(join(dir, 'live.json'), Date.now() / 1000 - sec, Date.now() / 1000 - sec);
    const records = async () => readHistory((await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [c.creator] }])).events, c.creator, start.sha256).records.length;
    await ago(9 * 3600);
    const again = await c.agent(policy, { videos, dbFile });
    for (let i = 0; i < 3; i++) await again.tick();
    const night = await records();
    await ago(600);
    for (let i = 0; i < 3; i++) await again.tick();
    t.diagnostic(`records the morning after: ${night}; had it been off for ten minutes: ${await records()}`);
    assert.equal(await records(), 1, 'control: off for ten minutes only, the count is published');
    assert.equal(night, 1, 'the count never goes on the record, however long the agent runs afterwards');
  });
});
