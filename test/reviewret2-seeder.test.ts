/**
 * REVIEWRET2.md, the seeder's side after the redesign: what an order may be
 * paid with, what a stranger's order does to the creator's, what it shows, and
 * where a live stream or an offer can send the seeder. Each test says what
 * should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { getEncodedToken } from '@cashu/cashu-ts';
import { canonicalJson } from '../src/lib/canonical.ts';
import { generateCreatorKeys, signEd25519 } from '../src/lib/crypto.ts';
import { authHeader } from '../src/lib/http-auth.ts';
import type { LiveEnd, LiveEntry, LiveStart, LiveWindow, Signed } from '../src/lib/live.ts';
import { OhttpClient, defaultGateway, fetchGatewayPins } from '../src/lib/ohttp.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { ownTicket, ticketHeader, ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { StateDb } from '../src/lib/state-db.ts';
import type { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { startCapacity, type CapacityOrder } from '../src/tube/capacity.ts';
import { pubkeyOf } from '../src/tube/nostr.ts';
import { MINT, Cleanup, buyCapacity, host, listen, makeVideo, newSk, noMint, now, offer, seeder, sellerAt, servedFor, setup, sha, sleep, until, wallet, type Video } from './reviewret-lib.ts';

const show = async (url: string, blob: string, sk: Uint8Array, by: string) => {
  const creator = pubkeyOf(by);
  const r = await fetch(`${url}/${blob}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(sk, { creator, seller: await sellerAt(url) }), ticketPublic(sk), creator) } });
  return { status: r.status, body: r.status === 200 ? undefined : await r.text() };
};
/** An order as it is, whatever it is paid with. */
const send = async (url: string, sk: string, order: CapacityOrder) => {
  const body = JSON.stringify(order);
  const res = await fetch(`${url}/capacity`, { method: 'POST', headers: { Authorization: authHeader('POST', `${url}/capacity`, sk, [['payload', sha(body)]]), 'Content-Type': 'application/json' }, body });
  return { status: res.status, text: await res.text() };
};
const orderFor = async (url: string, sk: string, v: Video, token: string, o: Partial<CapacityOrder> = {}): Promise<CapacityOrder> => ({
  id: randomBytes(16).toString('hex'), seller: await sellerAt(url), contentId: v.manifest.contentId, manifestSha256: v.manifestSha256, sources: [], ticketKey: ticketPublic(ticketSecret(sk, v.manifest.contentId)), segments: 1, price: 1, until: now() + 86_400, token, ...o,
});
/** An address that takes a request and never answers. */
const silent = () => listen(() => new Promise(() => undefined));

/** A live stream made by hand: its start record, its window (`/live/<id>`), and a mirror with its segments. */
async function stream(clean: Cleanup, o: { keyServer?: string; entries?: number; segmentSeconds?: number; end?: number; answer?: 'redirect'; to?: string } = {}) {
  const keys = generateCreatorKeys();
  const streamId = randomBytes(16).toString('hex');
  const blobs = new Map<string, Buffer>();
  const sign = <T>(body: T): Signed<T> => ({ body, signature: signEd25519(canonicalJson(body), keys.privateKeyPem) });
  const asked: string[] = [];
  const entries: Signed<LiveEntry>[] = [];
  let down = false;
  const ks = await listen((req, res) => {
    if (down) return res.destroy();
    asked.push(req.url ?? '');
    if (o.answer === 'redirect') return res.writeHead(302, { Location: o.to }).end();
    const w: LiveWindow = { start, entries: entries.slice(-10), ...(o.end && { end: sign<LiveEnd>({ type: 'live-end', streamId, segments: o.end, endedAt: new Date().toISOString() }) }) };
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(w));
  });
  clean.add(ks.close);
  const start = sign<LiveStart>({ version: 1, type: 'live-start', streamId, title: 'live', creator: keys.publicKey, keyServer: o.keyServer ?? ks.url, unit: 'sat', mints: [MINT], startedAt: new Date().toISOString(), segmentSeconds: o.segmentSeconds ?? 1, price: 1 });
  const add = () => {
    const b = randomBytes(1000);
    blobs.set(sha(b), b);
    entries.push(sign<LiveEntry>({ type: 'live-entry', streamId, index: entries.length, duration: 1, iv: '00'.repeat(16), cipherSha256: sha(b), plainSha256: sha(randomBytes(8)), madeAt: now() }));
    return sha(b);
  };
  for (let i = 0; i < (o.entries ?? 6); i++) add();
  const raw = Buffer.from(JSON.stringify(start));
  const manifestSha256 = sha(raw);
  /** A mirror that has the start record, and the segments if `all`. */
  const mirror = async (all: boolean) => {
    const m = await listen((req, res) => {
      const id = /^\/([0-9a-f]{64})/.exec(req.url ?? '')?.[1] ?? '';
      const b = id === manifestSha256 ? raw : all ? blobs.get(id) : undefined;
      return b ? res.writeHead(200).end(b) : res.writeHead(404).end();
    });
    clean.add(m.close);
    return m.url;
  };
  return { streamId, entries, add, asked, mirror, down: (x: boolean) => void (down = x), manifestSha256, video: { manifest: { contentId: streamId }, manifestSha256 } as unknown as Video };
}

describe('an order for capacity', { skip: noMint, timeout: 240_000 }, () => {
  it('is not taken for a token that was spent long ago', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    const free = await host([video]);
    clean.add(free.close);
    const s = await seeder(root, pool);
    clean.add(() => s.close());
    const me = newSk();
    const w = await wallet(60);
    // A token the buyer has spent itself: the money is still its own.
    const { token: spent } = await w.pay(40);
    await w.receive(spent);
    const plain = await send(s.url, me, await orderFor(s.url, me, video, spent, { segments: 40 }));
    assert.equal(plain.status, 400, 'control: by itself it is refused');
    assert.match(plain.text, /spent/i);

    // The same, each after an order with the same id whose token names a keyset the mint does not have.
    const real = w.wallet.decodeToken((await w.pay(1)).token);
    const odd = getEncodedToken({ mint: MINT, unit: 'sat', proofs: real.proofs.map((p) => ({ ...p, id: '00ffffffffffffff' })) });
    const before = s.balance;
    const got: number[][] = [];
    for (let i = 0; i < 3; i++) {
      const id = randomBytes(16).toString('hex');
      const first = await send(s.url, me, await orderFor(s.url, me, video, odd, { id }));
      const again = await send(s.url, me, await orderFor(s.url, me, video, spent, { id, segments: 40, sources: [free.url] }));
      got.push([first.status, again.status]);
    }
    await until(() => s.stats.fetched === 1, 5_000);
    const served = await show(s.url, video.manifest.segments[0]!.cipherSha256, ticketSecret(me, video.manifest.contentId), me);
    const { left } = await servedFor(s.url, me, video.manifest.contentId);
    t.diagnostic(`answers: ${got.map((x) => x.join(' then ')).join('; ')}; the seeder got ${s.balance - before} sat and owes ${left} segments; one for a ticket: ${served.status}`);
    assert.deepEqual(got.map((x) => x[1]), [400, 400, 400], 'one spent token of 40 sat pays any number of orders: it signs the receipts, holds the video and serves it, for nothing');
  });

  it('of a stranger does not keep the seeder from copying the video for the creator that pays it', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, nostrSk, video } = await setup(clean);
    const sk = ticketSecret(nostrSk, video.manifest.contentId);
    const free = await host([video]);
    const quiet = await silent();
    clean.add(free.close);
    clean.add(quiet.close);
    const w = await wallet(60);
    const paid = async (strangerFirst: boolean) => {
      const s = await seeder(root, pool, { fetchTimeoutSec: 2 });
      clean.add(() => s.close());
      if (strangerFirst) assert.equal((await buyCapacity(s.url, newSk(), video, w, { segments: 1, sources: [quiet.url] })).status, 200);
      assert.equal((await buyCapacity(s.url, nostrSk, video, w, { segments: 20, sources: [free.url] })).status, 200);
      const t0 = Date.now();
      const held = await until(async () => (await s.tick(), s.stats.fetched === 1), 20_000, 500);
      const { status } = await show(s.url, video.manifest.segments[0]!.cipherSha256, sk, nostrSk);
      t.diagnostic(`${strangerFirst ? 'after a stranger’s order of 1 sat with a source that never answers' : 'without it'}: ${held ? `held after ${Date.now() - t0} ms` : 'not held after 20 s'}; a viewer’s ticket: ${status}`);
      return status;
    };
    assert.equal(await paid(false), 200, 'control: the creator’s source is good');
    assert.equal(await paid(true), 200, 'its source is asked first, at every try, and has the whole time to itself');
  });

  it('…nor from following the creator’s live stream', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, nostrSk, lockSk } = await setup(clean);
    const w = await wallet(60);
    const paid = async (strangerFirst: boolean) => {
      const live = await stream(clean);
      const sk = ticketSecret(lockSk, live.streamId);
      const s = await seeder(root, pool);
      clean.add(() => s.close());
      if (strangerFirst) assert.equal((await buyCapacity(s.url, newSk(), live.video, w, { segments: 1, sources: [await live.mirror(false)] })).status, 200);
      assert.equal((await buyCapacity(s.url, nostrSk, live.video, w, { segments: 20, sources: [await live.mirror(true)], ticketKey: ticketPublic(sk) })).status, 200);
      const more = setInterval(() => live.add(), 1000);
      clean.add(() => clearInterval(more));
      const served = await until(async () => (await show(s.url, live.entries.at(-2)!.body.cipherSha256, sk, nostrSk)).status === 200, 15_000, 500);
      clearInterval(more);
      t.diagnostic(`${strangerFirst ? 'after a stranger’s order of 1 sat with a mirror that has no segments' : 'without it'}: ${served ? 'served' : 'nothing served in 15 s'}`);
      return served;
    };
    assert.ok(await paid(false), 'control: the creator’s mirror is good');
    assert.ok(await paid(true), 'the sources of whoever ordered first are the only ones asked, for the whole stream');
  });

  it('is not taken when there is no room, also when two come at once', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool } = await setup(clean);
    const videos = [makeVideo({ title: 'one' }), makeVideo({ title: 'two' }), makeVideo({ title: 'three' })];
    const free = await host(videos);
    clean.add(free.close);
    const s = await seeder(root, pool, { maxVideos: 1 });
    clean.add(() => s.close());
    const ws = await Promise.all(videos.map(() => wallet(30)));
    const got = await Promise.all(videos.map((v, i) => buyCapacity(s.url, newSk(), v, ws[i]!, { segments: 20, sources: [free.url] })));
    await sleep(1500);
    await s.tick();
    t.diagnostic(`room for one video; three orders at once: ${got.map((x) => x.status).join(', ')}; held: ${s.seeding().length}`);
    assert.equal(got.filter((x) => x.status === 200).length, 1, 'the others are paid for, with a receipt, and never held');
  });

  it('is filled though the copy takes longer than a seeder’s patience with copies nobody paid for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, nostrSk } = await setup(clean);
    const video = makeVideo({ segments: 6 });
    // A mirror that gives a segment every 700 ms; the seeder's limit for the whole video is 3 s (by default 60 s).
    const asked = new Map<string, number>();
    const slow = await listen(async (req, res) => {
      const id = /^\/([0-9a-f]{64})/.exec(req.url ?? '')?.[1] ?? '';
      if (id !== video.manifestSha256) asked.set(id, (asked.get(id) ?? 0) + 1), await sleep(700);
      return video.blobs.has(id) ? res.writeHead(200).end(video.blobs.get(id)) : res.writeHead(404).end();
    });
    clean.add(slow.close);
    const s = await seeder(root, pool, { fetchTimeoutSec: 3 });
    clean.add(() => s.close());
    assert.equal((await buyCapacity(s.url, nostrSk, video, await wallet(30), { segments: 20, sources: [slow.url] })).status, 200);
    const whole = await until(async () => (await s.tick(), s.stats.fetched === 1), 25_000, 500);
    t.diagnostic(`${s.stats.dropped} unfinished copies thrown away; times each segment was fetched: ${video.manifest.segments.map((x) => asked.get(x.cipherSha256) ?? 0).join(', ')}`);
    assert.ok(whole, 'each try begins again from nothing and stops at the same place: it is paid for a video it can never hold');
  });
});

describe('an order that is refused', { timeout: 60_000 }, () => {
  it('costs the seeder no slow name look-ups first', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const db = new StateDb(':memory:');
    clean.add(() => db.close());
    const sk = newSk();
    // As a seeder with a public address has it.
    const capacity = startCapacity({ db, sk, unit: 'sat', url: () => 'https://seeder.example', price: () => 1, maxOwed: 1000, take: async () => ({ error: 'token already spent' }), took: async () => false, hold: () => undefined, log: () => undefined });
    const at = await listen((req, res) => capacity.route(req, '/capacity', new URLSearchParams(), (status, body) => void res.writeHead(status).end(body)));
    clean.add(at.close);
    // The buyer's own name server is in no hurry. (Here 200 ms a name; a system waits 5 to 30 s.)
    const real = dns.lookup;
    const asked: string[] = [];
    dns.lookup = (async (name: string) => (asked.push(name), await sleep(200), [{ address: '8.8.8.8', family: 4 }])) as unknown as typeof dns.lookup;
    syncBuiltinESMExports();
    clean.add(() => ((dns.lookup = real), syncBuiltinESMExports()));
    const body = JSON.stringify({ id: randomBytes(16).toString('hex'), seller: pubkeyOf(sk), contentId: 'aa'.repeat(16), manifestSha256: 'cd'.repeat(32), sources: Array.from({ length: 8 }, (_, i) => `https://m${i}.slow.example`), ticketKey: 'ab'.repeat(96), segments: 1, price: 0, until: now() + 86_400, token: 'none' });
    const t0 = performance.now();
    const res = await fetch(at.url, { method: 'POST', headers: { Authorization: authHeader('POST', 'https://seeder.example/capacity', newSk(), [['payload', sha(body)]]) }, body });
    t.diagnostic(`refused after ${((performance.now() - t0) / 1000).toFixed(1)} s and ${asked.length} look-ups: ${res.status} ${await res.text()}`);
    assert.equal(res.status, 409, 'control: refused for its price');
    assert.equal(asked.length, 0, 'anyone can send these, for nothing; there is no time limit, and the seeder’s own look-ups (its mint, its relays) wait in the same short queue');
  });
});

describe('a live stream’s start record, which anyone can sign,', { skip: noMint, timeout: 120_000 }, () => {
  const strangerOrders = async (clean: Cleanup, live: Awaited<ReturnType<typeof stream>>) => {
    const { root, pool } = await setup(clean);
    const s = await seeder(root, pool);
    clean.add(() => s.close());
    assert.equal((await buyCapacity(s.url, newSk(), live.video, await wallet(10), { segments: 1, sources: [await live.mirror(true)] })).status, 200);
    return s;
  };

  it('does not send the seeder to a path of a stranger’s choosing (a query, which an order’s sources may not have)', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const asked: string[] = [];
    const inside = await listen((req, res) => (asked.push(`${req.method} ${req.url}`), res.writeHead(200).end('{}')));
    clean.add(inside.close);
    await strangerOrders(clean, await stream(clean, { keyServer: `${inside.url}/api/v0/shutdown?x=` }));
    await sleep(3000);
    t.diagnostic(`in 3 s a service beside the seeder got ${asked.length} requests: ${asked[0] ?? '-'}`);
    assert.deepEqual(asked, []);
  });

  it('…nor by a redirect', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const asked: string[] = [];
    const inside = await listen((req, res) => (asked.push(`${req.method} ${req.url}`), res.writeHead(200).end('{}')));
    clean.add(inside.close);
    const live = await stream(clean, { answer: 'redirect', to: `${inside.url}/api/v0/shutdown` });
    await strangerOrders(clean, live);
    await sleep(3000);
    assert.ok(live.asked.length > 0, 'control: its key server is asked');
    assert.deepEqual(asked, [], 'an order’s sources are asked with redirects refused; this is not');
  });

  it('does not make it ask without a pause', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    // Over after 1000 segments, it says, and shows the same old ones each time.
    const live = await stream(clean, { segmentSeconds: 60, end: 1000 });
    const s = await strangerOrders(clean, live);
    assert.ok(await until(() => live.asked.length > 0, 10_000), 'control: it follows');
    const [n, t0] = [live.asked.length, performance.now()];
    const waits: number[] = [];
    while (performance.now() - t0 < 3000) {
      const t1 = performance.now();
      await fetch(`${s.url}/`).then((r) => r.text());
      waits.push(performance.now() - t1);
      await sleep(50);
    }
    const perSecond = (live.asked.length - n) / ((performance.now() - t0) / 1000);
    t.diagnostic(`${perSecond.toFixed(0)} requests a second, each checked for its signatures, for 18 minutes (3 × 6 × 60 s); others wait ${waits.sort((a, b) => a - b)[waits.length >> 1]!.toFixed(0)} ms for any answer`);
    assert.ok(perSecond < 5, 'an honest stream of such long segments is looked at once in 15 s');
  });
});

describe('a live stream paid for ahead', { skip: noMint, timeout: 120_000 }, () => {
  it('is followed again when the creator’s line was down for a minute', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, nostrSk, lockSk } = await setup(clean);
    const live = await stream(clean);
    const sk = ticketSecret(lockSk, live.streamId);
    const s = await seeder(root, pool);
    clean.add(() => s.close());
    const order = { segments: 60, sources: [await live.mirror(true)], ticketKey: ticketPublic(sk), until: now() + 20 * 3600 };
    assert.equal((await buyCapacity(s.url, nostrSk, live.video, await wallet(80), order)).status, 200);
    const newest = async () => (await show(s.url, live.entries.at(-1)!.body.cipherSha256, sk, nostrSk)).status === 200;
    assert.ok(await until(newest, 10_000, 300), 'control: followed');
    live.down(true);
    await sleep(1500);
    const real = Date.now;
    Date.now = () => real() + 61_000; // a minute goes by
    clean.add(() => void (Date.now = real));
    await sleep(1500);
    live.down(false);
    live.add();
    const again = await until(async () => (await s.tick(), newest()), 10_000, 500);
    const { left } = await servedFor(s.url, nostrSk, live.streamId);
    t.diagnostic(`after the outage: ${again ? 'followed again' : 'not followed any more'}; ${left} of 60 segments paid for are left`);
    assert.ok(again, 'it takes the stream for dead, and never looks again; what was paid is lost, and the agent’s next tests fail');
  });
});

describe('the list of used tickets', { skip: noMint, timeout: 120_000 }, () => {
  it('of a creator cannot be emptied by an order under its ticket key for another manifest', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, nostrSk, video } = await setup(clean);
    const sk = ticketSecret(nostrSk, video.manifest.contentId);
    // A stranger's own manifest that lists the same encrypted segments, paid for under the creator's (public) ticket key.
    const copy = makeVideo({ like: video, title: 'another' });
    const [free, evil] = [await host([video]), await host([copy])];
    clean.add(free.close);
    clean.add(evil.close);
    const s = await seeder(root, pool);
    clean.add(() => s.close());
    const w = await wallet(60);
    assert.equal((await buyCapacity(s.url, newSk(), copy, w, { segments: 5, sources: [evil.url], ticketKey: ticketPublic(sk) })).status, 200);
    assert.ok(await until(() => s.stats.fetched === 1));
    assert.equal((await buyCapacity(s.url, nostrSk, video, w, { segments: 20, sources: [free.url] })).status, 200);
    assert.ok(await until(() => s.stats.fetched === 2));
    assert.equal((await show(s.url, video.manifest.segments[5]!.cipherSha256, ticketSecret(nostrSk, 'ab'.repeat(16)), nostrSk)).status, 400, 'control: another key is refused');
    for (let i = 0; i < 5; i++) assert.equal((await show(s.url, video.manifest.segments[i]!.cipherSha256, sk, nostrSk)).status, 200, 'control: five viewers served');
    const mine = await servedFor(s.url, nostrSk, video.manifest.contentId);
    assert.equal((await servedFor(s.url, nostrSk, copy.manifest.contentId)).tickets.length, 0, 'control: nor under the other');
    t.diagnostic(`five viewers’ tickets used here; the creator is shown ${mine.tickets.length}, and ${mine.left} of 20 left`);
    assert.equal(mine.tickets.length, 5, 'capacity.ts:249: "it can only add to what the creator paid for, not hide or take a delivery"');
  });

  it('does not tell a stranger which video the person behind an address is watching', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool } = await setup(clean);
    // One seeder that holds two videos of two creators, segments all of one size.
    const creators = [newSk(), newSk()];
    const videos = [makeVideo({ title: 'one' }), makeVideo({ title: 'two' })];
    const free = await host(videos);
    clean.add(free.close);
    const s = await seeder(root, pool, { ohttp: true });
    clean.add(() => s.close());
    const w = await wallet(80);
    const sks = videos.map((v, i) => ticketSecret(creators[i]!, v.manifest.contentId));
    for (const [i, v] of videos.entries()) assert.equal((await buyCapacity(s.url, creators[i]!, v, w, { segments: 20, sources: [free.url] })).status, 200);
    assert.ok(await until(() => s.stats.fetched === 2));

    // Whoever runs the OHTTP relay sees an address, a gateway, a size and a time (TUBE.md, "What each party still learns"). It has
    // bought one segment of each video, under the ticket keys the creators publish: 2 sat.
    const operator = newSk();
    for (const [i, v] of videos.entries()) assert.equal((await buyCapacity(s.url, operator, v, w, { segments: 1, ticketKey: ticketPublic(sks[i]!) })).status, 200);
    const relay = await startOhttpRelay({});
    clean.add(() => relay.close());
    const client = new OhttpClient({ relay: relay.url, keys: { [defaultGateway(s.url)]: await fetchGatewayPins(defaultGateway(s.url)) } });
    const counts = async () => Promise.all(videos.map(async (v) => (await servedFor(s.url, operator, v.manifest.contentId)).tickets.length));
    let named = 0;
    let before = await counts();
    const watched: number[] = [];
    for (let i = 0; i < 8; i++) {
      const which = randomBytes(1)[0]! % 2;
      watched.push(which);
      const r = await client.fetch(`${s.url}/${videos[which]!.manifest.segments[i % 6]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(sks[which]!, { creator: pubkeyOf(creators[which]!), seller: s.pubkey }), ticketPublic(sks[which]!), pubkeyOf(creators[which]!)) } });
      assert.equal(r.status, 200, 'control: served through the relay');
      const after = await counts(); // (the operator, right after it passed a request on)
      const grew = after.findIndex((n, k) => n > before[k]!);
      if (grew === which) named++;
      before = after;
    }
    t.diagnostic(`eight requests relayed, for videos ${watched.join(', ')}: the operator named the video of ${named}`);
    assert.equal(named, 0, 'the relay is to see "which gateway", not what is watched; this tells it, exactly and at the first segment, for 1 sat a video');
  });
});
