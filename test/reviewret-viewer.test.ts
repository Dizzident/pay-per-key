/**
 * Review of retainers (docs/RETAINERS.md): the viewer's side: tickets in a viewing (src/web/session.ts),
 * and what fake seeders cost by payment channel (commit a7c544b,
 * docs/SEEDING.md "Fake seeders"). Each test says what should hold. Needs a
 * test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Wallet } from '@cashu/cashu-ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startChannelReceiver } from '../src/lib/channel-receiver.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { signBlinded, ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import type { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { DAY_LOSSES, SeederBook } from '../src/web/seeder-book.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { MINT, Cleanup, host, listen, makeVideo, newSk, noMint, seeder, setup, sleep, wallet, type Video } from './reviewret-lib.ts';

/** From here on time runs `by` times as fast, for the clock and for the requests' time limits alike. */
function faster(clean: Cleanup, by: number) {
  const [realNow, realTimeout, start] = [Date.now, AbortSignal.timeout, Date.now()];
  Date.now = () => start + (realNow() - start) * by;
  AbortSignal.timeout = (ms) => realTimeout.call(AbortSignal, Math.ceil(ms / by));
  clean.add(() => void ((Date.now = realNow), (AbortSignal.timeout = realTimeout)));
}

/** A creator's key server for a video of `segments`, behind a front that may change its answers. */
async function sold(clean: Cleanup, root: string, lockSk: string, segments: number, change: (headers: Headers, req: { blind?: string; path: string }) => void = () => undefined) {
  let to = '';
  const asked: { path: string; paid: boolean; blind?: string }[] = [];
  const front = await listen(async (req, res) => {
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k, v]) => /^x-/.test(k) && typeof v === 'string')) as Record<string, string>;
    const at = { path: req.url!, paid: !!headers['x-cashu'], ...(headers['x-ppk-blind'] && { blind: headers['x-ppk-blind'] }) };
    asked.push(at);
    const r = await fetch(to + req.url!, { headers });
    const h = new Headers(r.headers);
    if (r.status === 200) change(h, at);
    res.writeHead(r.status, Object.fromEntries([...h].filter(([k]) => /^x-/.test(k)))).end(Buffer.from(await r.arrayBuffer()));
  });
  clean.add(front.close);
  const video = makeVideo({ segments, keyServer: front.url });
  const id = video.manifest.contentId;
  await mkdir(join(root, 'public', id), { recursive: true });
  await mkdir(join(root, 'private', id), { recursive: true });
  await writeFile(join(root, 'public', id, 'manifest.json'), video.blobs.get(video.manifestSha256)!);
  await writeFile(join(root, 'private', id, 'keys.json'), JSON.stringify({ keys: video.keys.map((k) => k.toString('hex')) }));
  const ks = await startKeyServer({ outDir: root, mintUrl: MINT, port: 0, ticketSk: lockSk, ohttp: false });
  clean.add(() => ks.close());
  to = ks.url;
  return { video, asked, ticketKey: ticketPublic(ticketSecret(lockSk, id)), sk: ticketSecret(lockSk, id) };
}

describe('tickets in a viewing', { skip: noMint, timeout: 240_000 }, () => {
  it('are asked for with every key bought, also after the key server answered with one that does not fit', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const other = ticketSecret(newSk(), 'aa'.repeat(16));
    let n = 0;
    // The key server picks out one viewer, once: its second ticket is signed with another key.
    const s = await sold(clean, c.root, c.lockSk, 6, (h, req) => void (++n === 2 && req.blind && h.set('X-PPK-Ticket', signBlinded(req.blind, other))));
    const free = await host([s.video]);
    clean.add(free.close);
    const v = new KeySession(s.video.manifest, `${free.url}/${s.video.manifestSha256}.json`, await wallet(60), {
      budget: 50, mode: 'online', patienceMs: 0, onEvent: () => undefined, sources: (i) => [`${free.url}/${s.video.manifest.segments[i]!.cipherSha256}`],
      retained: { creator: c.creator, ticketKey: s.ticketKey, sellers: [{ seller: 'ab'.repeat(32), url: 'http://127.0.0.1:1' }] },
    });
    for (let i = 0; i < 6; i++) await v.buyKey(i);
    const asks = s.asked.filter((x) => x.paid).map((x) => !!x.blind);
    t.diagnostic(`six purchases; a ticket asked for with: ${asks.join(', ')}`);
    assert.deepEqual(asks, [true, true, true, true, true, true], 'RETAINERS.md: "Every viewer asks for tickets if the video has a list, used or not, so asking says nothing": from here on this viewer is the one that does not ask');
  });

  it('a retained seeder that takes them and never answers is left after one or two', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const s = await sold(clean, c.root, c.lockSk, 7);
    const free = await host([s.video]);
    clean.add(free.close);
    let took = 0;
    const hangs = await listen((req) => void (req.headers['x-ppk-ticket'] && took++)); // never answers
    clean.add(hangs.close);
    // An honest seeder, paid by token, stands ready.
    const h = await seeder(c.root, c.pool);
    clean.add(() => h.close());
    await h.seed(s.video.manifestSha256, [free.url]);
    faster(clean, 25);
    let mirrors = true;
    const v = new KeySession(s.video.manifest, `${free.url}/${s.video.manifestSha256}.json`, await wallet(100), {
      budget: 80, mode: 'online', seedTokens: true, patienceMs: 0, onEvent: () => undefined, sources: (i) => [`${mirrors ? free.url : 'http://127.0.0.1:1'}/${s.video.manifest.segments[i]!.cipherSha256}`],
      seeders: () => [{ url: h.url, price: 1 }], retained: { creator: c.creator, ticketKey: s.ticketKey, sellers: [{ seller: 'ab'.repeat(32), url: hangs.url }] },
    });
    await v.buyKey(0);
    mirrors = false;
    const waits: number[] = [];
    for (let i = 1; i < 7; i++) {
      const t0 = Date.now();
      await v.buyKey(i);
      waits.push(Math.round((Date.now() - t0) / 1000));
    }
    t.diagnostic(`each 4 s segment took ${waits.join(', ')} s; the seeder that never answers got ${took} tickets`);
    assert.ok(took <= 2, `RETAINERS.md, Limits: "dropped by each viewer after one or two"; it got ${took} of 6, each time for the full time limit`);
  });

  it('do not let a seeder fill the page’s memory: one that sends without end is cut off', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const s = await sold(clean, c.root, c.lockSk, 2);
    const free = await host([s.video]);
    clean.add(free.close);
    let sent = 0;
    const endless = await listen(async (_, res) => {
      res.writeHead(200);
      // (It stops at 200 MB, for the sake of this machine; a real one goes on until the time limit, 35 s and more.)
      while (sent < 200 * 2 ** 20 && !res.destroyed) {
        sent += 2 ** 20;
        if (!res.write(Buffer.alloc(2 ** 20))) await new Promise<void>((r) => (res.once('drain', r), res.once('close', r)));
      }
      res.end();
    });
    clean.add(endless.close);
    let mirrors = true;
    const v = new KeySession(s.video.manifest, `${free.url}/${s.video.manifestSha256}.json`, await wallet(10), {
      budget: 9, mode: 'online', patienceMs: 0, onEvent: () => undefined, sources: (i) => [`${mirrors ? free.url : 'http://127.0.0.1:1'}/${s.video.manifest.segments[i]!.cipherSha256}`],
      retained: { creator: c.creator, ticketKey: s.ticketKey, sellers: [{ seller: 'ab'.repeat(32), url: endless.url }] },
    });
    await v.buyKey(0);
    mirrors = false;
    await assert.rejects(v.fetchCipher(1));
    t.diagnostic(`for a segment of ${s.video.blobs.get(s.video.manifest.segments[1]!.cipherSha256)!.length} bytes the viewer took ${sent / 2 ** 20} MB and kept them in memory until the end`);
    assert.ok(sent <= 65 * 2 ** 20, 'a seeder, fetching the same segment, stops at 64 MB (seeder.ts:430); the page never does');
  });

  it('each go to one seeder only: one that says "busy" could keep it, and show it as served', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const s = await sold(clean, c.root, c.lockSk, 2);
    const free = await host([s.video]);
    clean.add(free.close);
    const [refused, served]: [string[], string[]] = [[], []];
    const busy = await listen((req, res) => (refused.push(String(req.headers['x-ppk-ticket'])), res.writeHead(503).end()));
    const serves = await listen((req, res) => (served.push(String(req.headers['x-ppk-ticket'])), res.writeHead(200).end(s.video.blobs.get(req.url!.slice(1)))));
    clean.add(busy.close);
    clean.add(serves.close);
    for (let k = 0; k < 10; k++) {
      // Ten viewings of two segments: the first from a mirror, its key bringing a ticket; the second for that ticket. (Which seeder is asked first is random.)
      let mirrors = true;
      const v = new KeySession(s.video.manifest, `${free.url}/${s.video.manifestSha256}.json`, await wallet(10), {
        budget: 9, mode: 'online', patienceMs: 0, onEvent: () => undefined, sources: (i) => [`${mirrors ? free.url : 'http://127.0.0.1:1'}/${s.video.manifest.segments[i]!.cipherSha256}`],
        retained: { creator: c.creator, ticketKey: s.ticketKey, sellers: [{ seller: 'ab'.repeat(32), url: busy.url }, { seller: 'cd'.repeat(32), url: serves.url }] },
      });
      await v.buyKey(0);
      mirrors = false;
      await v.fetchCipher(1).catch(() => undefined); // (its one ticket may be for the busy one)
    }
    assert.ok(refused.length && served.length, 'control: some went to each');
    const both = refused.filter((x) => served.includes(x));
    t.diagnostic(`${served.length} segments served for tickets; ${both.length} of those tickets were first shown to the one that said "busy"`);
    assert.deepEqual(both, [], 'both can show them to the creator, which counts each for whoever it reads first (RETAINERS.md: "Each counts once, whoever shows it")');
  });
});

/** A seeder that takes channel payments as any does, and answers a paid request with `answer` (as in test/fake-seeders.test.ts). */
async function channelSeeder(clean: Cleanup, answer: (res: ServerResponse, sha: string) => void) {
  const w = new Wallet(MINT, { unit: 'sat' });
  await w.loadMint();
  const db = new StateDb(':memory:');
  const stats = { channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintRedemptions: 0, rejected: 0 };
  const rcv = startChannelReceiver({ wallet: w, mintUrl: MINT, unit: 'sat', privkey: newSecpKey().sk, stats, db, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, collect: async () => 0, log: () => undefined });
  const seen = { paid: 0 };
  const s = await listen(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const send = (status: number, body: string | Uint8Array, headers: Record<string, string> = {}) => void (res.writeHead(status, headers), res.end(body));
    if (path.startsWith('/channel/') && (await rcv.route(req, path, send))) return;
    const header = req.headers['x-ppk-channel'];
    if (typeof header !== 'string') return send(402, 'payment required');
    const paid = await rcv.pay(header, path, path.slice(1), 1);
    if (paid.error !== undefined) return send(400, paid.error);
    seen.paid++;
    answer(res, path.slice(1));
  });
  clean.add(async () => {
    await rcv.stop();
    s.close();
    db.close();
  });
  return { url: s.url, seen };
}
const viewing = async (v: Video, w: ViewerWallet, sellers: { url: string; price: number }[], seederBook?: SeederBook, budget = 100, events: SessionEvent[] = []) => {
  const payer = await ChannelPayer.load(w);
  return new KeySession(v.manifest, 'http://127.0.0.1:1/manifest.json', w, {
    budget, mode: 'channel', channels: payer, seedPayer: payer, patienceMs: 0, onEvent: (e) => void events.push(e),
    sources: (i) => [`http://127.0.0.1:1/${v.manifest.segments[i]!.cipherSha256}`], seeders: () => sellers, seederBook,
  });
};
const device = () => {
  let kept: unknown;
  return () => new SeederBook({ get: () => kept, set: (d) => void (kept = JSON.parse(JSON.stringify(d))) });
};

describe('fake seeders by payment channel (a7c544b)', { skip: noMint, timeout: 240_000 }, () => {
  it('one that hangs up on a paid request is not paid for every segment', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const v = makeVideo({ segments: 12 });
    const fake = await channelSeeder(clean, (res) => res.destroy());
    const book = device();
    const s = await viewing(v, await wallet(100), [{ url: fake.url, price: 1 }], book(), 5);
    for (let i = 0; i < 12; i++) await assert.rejects(s.fetchCipher(i));
    t.diagnostic(`a budget of 5 sat, 12 segments wanted: paid ${fake.seen.paid} times for nothing; the viewing counts ${s.spent} spent, the device's record ${book().summary().lostToday} losses`);
    assert.ok(fake.seen.paid <= 2, `SEEDING.md: "one whose bytes stop … is backed off and then not paid again"; paid ${fake.seen.paid} times`);
  });

  it('nor is one that takes the payment and never answers paid again and again', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const v = makeVideo({ segments: 150 });
    const fake = await channelSeeder(clean, () => undefined);
    const book = device();
    const s = await viewing(v, await wallet(100), [{ url: fake.url, price: 1 }], book());
    faster(clean, 50);
    // Ten minutes of a video, a segment of 4 s wanted every 4 s, as a player asks.
    for (let i = 0; i < 150; i++) {
      void s.fetchCipher(i).catch(() => undefined);
      await sleep(4000 / 50);
    }
    t.diagnostic(`ten minutes: paid ${fake.seen.paid} times for nothing; the viewing counts ${s.spent} spent, the device's record ${book().summary().lostToday} losses`);
    assert.ok(fake.seen.paid <= 2 && book().summary().lostToday >= 1, `SEEDING.md: "one whose bytes stop or drip is backed off and then not paid again"; paid ${fake.seen.paid} times, ${book().summary().lostToday} written down`);
  });

  it('nor do any number of them cost a device more than four prices a day', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const v = makeVideo({ segments: 4 });
    const fakes = await Promise.all(Array.from({ length: 4 }, () => channelSeeder(clean, (res) => res.destroy())));
    const book = device();
    const w = await wallet(400);
    for (let i = 0; i < 4; i++) {
      const s = await viewing(v, w, [{ url: fakes[i]!.url, price: 1 }], book());
      for (let k = 0; k < 4; k++) await assert.rejects(s.fetchCipher(k));
    }
    const paid = fakes.reduce((x, f) => x + f.seen.paid, 0);
    t.diagnostic(`four viewings: ${paid} prices lost, ${book().summary().lostToday} of them in the device's record`);
    assert.ok(paid <= DAY_LOSSES, `SEEDING.md: "four prices a day for each device"; ${paid} were lost, and none was written down`);
  });

  it('a stranger’s offer with a proven seeder’s address and a price too low does not cost that seeder its record', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const free = await host([c.video]);
    clean.add(free.close);
    const h = await seeder(c.root, c.pool, { price: 2 });
    clean.add(() => h.close());
    await h.seed(c.video.manifestSha256, [free.url]);
    const book = device();
    const w = await wallet(400);
    const honest = { url: h.url, price: 2 };
    const first = await viewing(c.video, w, [honest], book());
    for (const i of [0, 1, 2]) await first.fetchCipher(i);
    await first.settleChannels();
    assert.deepEqual(book().summary(), { proven: 1, refused: 0, lostToday: 0 }, 'control: it has served this device');
    // Anyone can post this: the same address, half the price. (The app lists offers by who signed them, cheapest first.)
    const false_ = { url: h.url, price: 1 };
    let served = 0;
    for (let i = 0; i < 5; i++) {
      const s = await viewing(c.video, w, [false_, honest], book());
      await s.fetchCipher(0).then(() => served++, () => undefined);
      await s.settleChannels();
    }
    t.diagnostic(`five viewings with the false offer: served in ${served}; the device's record: ${JSON.stringify(book().summary())}`);
    assert.deepEqual([book().summary().proven, book().summary().lostToday], [1, 0], 'nobody took money for nothing');
  });
});
