/**
 * REVIEWRET4.md, the seeder's side: what its refusals tell a stranger, places
 * that were paid for, copies that wait for their turn, and a mint that goes
 * down in the middle of a payment. Each test says what should hold. Needs a
 * test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { authHeader } from '../src/lib/http-auth.ts';
import { ownTicket, ticketHeader, ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import type { CapacityOrder } from '../src/tube/capacity.ts';
import { pubkeyOf } from '../src/tube/nostr.ts';
import { MINT, Cleanup, bodyOf, buyCapacity, host, listen, makeVideo, newSk, noMint, now, seeder, sellerAt, setup, sha, sleep, until, wallet, type Video } from './reviewret-lib.ts';

/** An order as it is, whatever it is paid with. */
const send = async (url: string, sk: string, order: CapacityOrder) => {
  const body = JSON.stringify(order);
  const res = await fetch(`${url}/capacity`, { method: 'POST', headers: { Authorization: authHeader('POST', `${url}/capacity`, sk, [['payload', sha(body)]]), 'Content-Type': 'application/json' }, body });
  return { status: res.status, text: await res.text() };
};
const orderFor = (seller: string, sk: string, v: Video, token: string, o: Partial<CapacityOrder> = {}): CapacityOrder => ({
  id: randomBytes(16).toString('hex'), seller, contentId: v.manifest.contentId, manifestSha256: v.manifestSha256, sources: [], ticketKey: ticketPublic(ticketSecret(sk, v.manifest.contentId)), segments: 1, price: 1, until: now() + 86_400, token, ...o,
});
/** A viewer of this creator, with a ticket. */
const use = async (url: string, seller: string, creatorSk: string, v: Video, i: number) => {
  const sk = ticketSecret(creatorSk, v.manifest.contentId);
  const creator = pubkeyOf(creatorSk);
  const r = await fetch(`${url}/${v.manifest.segments[i % v.manifest.segments.length]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(sk, { creator, seller }), ticketPublic(sk), creator) } });
  await r.arrayBuffer();
  return r.status;
};

describe('a viewer', { skip: noMint, timeout: 120_000 }, () => {
  it('is not given away by which orders a seeder has room for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video, nostrSk } = await setup(clean);
    const mirror = await host([video]);
    clean.add(mirror.close);
    const s = await seeder(root, pool, { maxPrepaid: 1000 });
    clean.add(() => s.close());
    const seller = await sellerAt(s.url);
    assert.equal((await buyCapacity(s.url, nostrSk, video, await wallet(400), { segments: 300, sources: [mirror.url] })).status, 200);
    assert.ok(await until(() => s.seeding().some((x) => x.manifestSha256 === video.manifestSha256)), 'control: it is here');
    await sleep(300);
    const shown = async () => ((await (await fetch(`${s.url}/capacity`)).json()) as { room: number }).room;
    // A stranger, without a sat: orders of so many segments, with no token at all. "No room" or "no token": that is the answer.
    const stranger = newSk();
    let orders = 0;
    const room = async () => {
      let [fits, not] = [0, 1001];
      while (not - fits > 1) {
        const n = (fits + not) >> 1;
        orders++;
        if ((await send(s.url, stranger, orderFor(seller, stranger, video, 'none', { segments: n }))).status === 409) not = n;
        else fits = n;
      }
      return fits;
    };
    const seen: string[] = [];
    let right = 0;
    for (const viewers of [0, 3, 0, 1, 2]) {
      const [before, publicBefore] = [await room(), await shown()];
      for (let i = 0; i < viewers; i++) assert.equal(await use(s.url, seller, nostrSk, video, i), 200, 'control: served');
      const [after, publicAfter] = [await room(), await shown()];
      seen.push(`${viewers} served: ${before} → ${after} (shown to everyone: ${publicBefore} → ${publicAfter})`);
      if (after - before === viewers) right++;
    }
    t.diagnostic(`${seen.join('; ')}. ${orders} orders, none paid`);
    assert.ok(right < 5, 'RETAINERS.md: "What a seeder shows to everyone (/stats, the room it has) is without exact counts, which read once a second would say when somebody watches"');
  });
});

describe('a creator that has paid', { skip: noMint, timeout: 180_000 }, () => {
  it('keeps its place when its mirror is away for a moment', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const [first, second] = [makeVideo({ title: 'the first' }), makeVideo({ title: 'the second' })];
    const { root, pool, nostrSk } = await setup(clean, { video: first });
    let up = false;
    const mirror = await listen((req, res) => {
      const b = up ? first.blobs.get((req.url ?? '').slice(1, 65)) : undefined;
      return b ? res.writeHead(200).end(b) : res.writeHead(up ? 404 : 503).end();
    });
    clean.add(mirror.close);
    const other = await host([second]);
    clean.add(other.close);
    const s = await seeder(root, pool, { maxVideos: 1, checkMs: 1000 });
    clean.add(() => s.close());
    const w = await wallet(120);
    assert.equal((await buyCapacity(s.url, nostrSk, first, w, { segments: 40, sources: [mirror.url] })).status, 200, 'control: paid');
    await sleep(2000); // the mirror starts again
    const next = await buyCapacity(s.url, newSk(), second, w, { segments: 20, sources: [other.url] });
    up = true;
    const has = (v: Video) => s.seeding().some((x) => x.manifestSha256 === v.manifestSha256);
    await until(() => has(first), 75_000, 500);
    t.diagnostic(`room for one video. The first was paid for, 40 sat; two seconds later the second: ${next.status} ${next.body.error ?? '(paid, 20 sat)'}. 75 seconds after the mirror was back it holds: ${[first, second].filter(has).map((v) => v.manifest.title).join(', ') || 'nothing'}`);
    assert.ok(has(first), 'one failed look, and the place is sold again; the first order is never served, for as long as the second is good');
  });

  it('is not kept waiting, nor the seeder’s memory filled, by copies that wait for their turn', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool } = await setup(clean);
    const mine = makeVideo({ title: 'honest' });
    const free = await host([mine]);
    clean.add(free.close);
    // Forty videos of one stranger. Each is a proper manifest, of a million bytes (eight are allowed), and its segments never come.
    const many = Array.from({ length: 40 }, (_, i) => makeVideo({ title: `${i} ${'x'.repeat(1_000_000)}`, segments: 2 }));
    const of = new Map(many.flatMap((v) => [...v.blobs.keys()].map((k) => [k, v] as const)));
    let open = false;
    const [sent, began] = [new Set<Video>(), new Set<Video>()];
    const slow = await listen((req, res) => {
      const id = (req.url ?? '').slice(1, 65);
      const v = of.get(id);
      if (!v || !open) return res.writeHead(404).end();
      if (id !== v.manifestSha256) return void began.add(v); // (no answer)
      sent.add(v);
      return res.writeHead(200).end(v.blobs.get(id));
    });
    clean.add(slow.close);
    const s = await seeder(root, pool, { fetchTimeoutSec: 2, checkMs: 500 });
    clean.add(() => s.close());
    const w = await wallet(400);
    const seller = await sellerAt(s.url);
    // At first no source has them. (Twenty videos may be held at once; one that no source had holds no place.)
    let taken = 0;
    for (const v of many) {
      const sk = newSk();
      const order = orderFor(seller, sk, v, (await w.pay(1)).token, { sources: [slow.url] });
      for (let i = 0; i < 8; i++) {
        if ((await send(s.url, sk, order)).status === 200) {
          taken++;
          break;
        }
        await sleep(250);
      }
    }
    assert.ok(taken >= 16, 'control: orders are taken');
    const mem = () => Math.round(process.memoryUsage().arrayBuffers / 1e6);
    const before = mem();
    open = true;
    let [most, high] = [0, before];
    const look = () => {
      most = Math.max(most, [...sent].filter((v) => !began.has(v)).length);
      high = Math.max(high, mem());
    };
    for (let i = 0; i < 100 && most <= 12; i++) await sleep(250), look();
    // An honest creator orders now; its mirror is quick.
    const t0 = Date.now();
    const status = (await buyCapacity(s.url, newSk(), mine, w, { segments: 40, sources: [free.url] })).status;
    const held = status === 200 && await until(() => (look(), s.seeding().some((x) => x.manifestSha256 === mine.manifestSha256)), 60_000, 250);
    t.diagnostic(`${taken} orders of 1 sat, of ${many.length}, were taken; copies that have their manifest (1 MB) and wait: up to ${most}; memory for bytes: ${before} MB before, ${high} MB at most. An honest order after them (${status}): ${held ? `here after ${((Date.now() - t0) / 1000).toFixed(0)} s` : 'not here'}, where a turn lasts 2 s, not 60 as usual`);
    assert.ok(sent.size > 8, 'control: they were looked for');
    assert.ok(most <= 8, 'eight are looked for at once; those that found their manifest are not counted any more, and each keeps it in memory while it waits');
  });

  it('gets what it paid for, also if the mint goes down just after the swap', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    let crash = false;
    const done = new Set<string>();
    const said: string[] = [];
    const front = await listen(async (req, res) => {
      const body = (await bodyOf(req)).toString();
      const swap = req.url === '/v1/swap';
      if (swap && done.has(sha(body))) {
        // It is up again. What it had answered is gone with it (NUT-19 says how long it keeps that, not that it survives), so
        // it checks the same request anew. This is its answer to inputs that are spent.
        said.push('400, 11001');
        return res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ detail: 'Token already spent.', code: 11001 }));
      }
      const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body }) });
      const answer = Buffer.from(await r.arrayBuffer());
      if (swap && crash && r.status === 200) {
        // The swap is done and written down; the process ends before the answer is out.
        crash = false;
        done.add(sha(body));
        said.push('no answer');
        return res.destroy();
      }
      return res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(answer);
    });
    clean.add(front.close);
    const own = await ViewerWallet.open(front.url);
    const o = { mintUrl: front.url, wallet: own, checkMs: 300, dir: join(root, 's'), nostrSk: newSk() };
    let s = await seeder(root, pool, o);
    clean.add(() => s.close());
    const seller = await sellerAt(s.url);
    const w = await ViewerWallet.open(front.url);
    await w.topUp(100);
    const me = newSk();
    assert.equal((await send(s.url, me, orderFor(seller, me, video, (await w.pay(5)).token, { segments: 5 }))).status, 200, 'control: an ordinary order');
    const order = orderFor(seller, me, video, (await w.pay(40)).token, { segments: 40 });
    crash = true;
    const answers = [await send(s.url, me, order)];
    assert.ok(said.length >= 2, 'control: the swap was carried out, its answer lost, and the wallet asked again by itself');
    // The buyer sends it again, as the agent does.
    for (let i = 0; i < 3 && answers.at(-1)!.status !== 200; i++) await sleep(1000), answers.push(await send(s.url, me, order));
    await send(s.url, me, orderFor(seller, me, video, (await w.pay(5)).token, { segments: 5 }));
    await sleep(2000);
    const has = own.balance;
    await s.close();
    s = await seeder(root, pool, o);
    await sleep(500);
    t.diagnostic(`to the seeder the mint said: ${said.slice(0, 2).join(', then ')}. The order of 40 sat: ${answers.map((x) => `${x.status}${x.status === 200 ? '' : ` ${x.text.slice(0, 80)}`}`).join('; then ')}. In the seeder’s wallet: ${has} sat; after a restart: ${own.balance}; the two small orders came to 10`);
    assert.equal(answers.at(-1)!.status, 200, 'a refusal is believed, though it may be the answer to a repetition of the seeder’s own swap: the money is gone for both');
  });
});
