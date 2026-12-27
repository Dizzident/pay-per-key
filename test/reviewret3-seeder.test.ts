/**
 * REVIEWRET3.md, the seeder's side: who can keep honest buyers out for
 * nothing, what one dead mirror does to a creator's orders, what happens when
 * the mint changes its keys, and a stream whose creator is away while nothing
 * is owed. Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { names as dns } from '../src/tube/address.ts';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { Amount, deriveKeysetId, getEncodedToken, type Keys } from '@cashu/cashu-ts';
import { canonicalJson } from '../src/lib/canonical.ts';
import { generateCreatorKeys, signEd25519 } from '../src/lib/crypto.ts';
import { authHeader } from '../src/lib/http-auth.ts';
import type { LiveEntry, LiveStart, LiveWindow, Signed } from '../src/lib/live.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { ownTicket, ticketHeader, ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { startCapacity, type CapacityOrder } from '../src/tube/capacity.ts';
import { pubkeyOf } from '../src/tube/nostr.ts';
import { MINT, Cleanup, bodyOf, buyCapacity, host, listen, makeVideo, newSk, noMint, now, seeder, setup, sha, sleep, until, wallet, type Video } from './reviewret-lib.ts';

/** A public key nobody has the secret of: the point in a made-up proof. */
const newKey = () => pubkeyOf(newSk());
/** An order as it is, whatever it is paid with. */
const send = async (url: string, sk: string, order: CapacityOrder, as = url) => {
  const body = JSON.stringify(order);
  const res = await fetch(`${url}/capacity`, { method: 'POST', headers: { Authorization: authHeader('POST', `${as}/capacity`, sk, [['payload', sha(body)]]), 'Content-Type': 'application/json' }, body });
  return { status: res.status, text: await res.text() };
};
const orderFor = (seller: string, sk: string, v: Video, token: string, o: Partial<CapacityOrder> = {}): CapacityOrder => ({
  id: randomBytes(16).toString('hex'), seller, contentId: v.manifest.contentId, manifestSha256: v.manifestSha256, sources: [], ticketKey: ticketPublic(ticketSecret(sk, v.manifest.contentId)), segments: 1, price: 1, until: now() + 86_400, token, ...o,
});
/** A seeder's orders by themselves, at a public address (names are looked up there), with names as given: ms until the answer, and the address if there is one. */
async function atPublicAddress(clean: Cleanup, names: (host: string) => { ms: number; ip?: string }, take: () => Promise<{ error: string } | undefined> = async () => undefined) {
  const real = dns.lookup;
  dns.lookup = (async (name: string) => {
    const { ms, ip } = names(name);
    await sleep(ms);
    if (!ip) return [];
    return [ip];
  });
  clean.add(() => void (dns.lookup = real));
  const db = new StateDb(':memory:');
  clean.add(() => db.close());
  const base = 'https://seeder.example';
  const cap = startCapacity({ db, sk: newSk(), unit: 'sat', url: () => base, price: () => 1, maxOwed: 1000, take, took: async () => false, hold: () => undefined, log: () => undefined });
  const s = await listen((req, res) => cap.route(req, new URL(req.url!, 'http://x').pathname, new URLSearchParams(), (st, b) => void res.writeHead(st).end(b)));
  clean.add(s.close);
  const { seller } = (await (await fetch(`${s.url}/capacity`)).json()) as { seller: string };
  return { cap, seller, order: (sk: string, x: CapacityOrder) => send(s.url, sk, x, base) };
}

/** A live stream made by hand: its start record, its window (`/live/<id>`), and a mirror with its segments. */
async function stream(clean: Cleanup) {
  const keys = generateCreatorKeys();
  const streamId = randomBytes(16).toString('hex');
  const blobs = new Map<string, Buffer>();
  const sign = <T>(body: T): Signed<T> => ({ body, signature: signEd25519(canonicalJson(body), keys.privateKeyPem) });
  const entries: Signed<LiveEntry>[] = [];
  let down = false;
  const ks = await listen((_, res) => (down ? res.destroy() : res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ start, entries: entries.slice(-10) } satisfies LiveWindow))));
  clean.add(ks.close);
  const start = sign<LiveStart>({ version: 1, type: 'live-start', streamId, title: 'on air', creator: keys.publicKey, keyServer: ks.url, unit: 'sat', mints: [MINT], startedAt: new Date().toISOString(), segmentSeconds: 1, price: 1 });
  const add = () => {
    const b = randomBytes(1000);
    blobs.set(sha(b), b);
    entries.push(sign<LiveEntry>({ type: 'live-entry', streamId, index: entries.length, duration: 1, iv: '00'.repeat(16), cipherSha256: sha(b), plainSha256: sha(randomBytes(8)), madeAt: now() }));
  };
  for (let i = 0; i < 6; i++) add();
  const raw = Buffer.from(JSON.stringify(start));
  const m = await listen((req, res) => {
    const id = /^\/([0-9a-f]{64})/.exec(req.url ?? '')?.[1] ?? '';
    const b = id === sha(raw) ? raw : blobs.get(id);
    return b ? res.writeHead(200).end(b) : res.writeHead(404).end();
  });
  clean.add(m.close);
  return { streamId, entries, add, mirror: m.url, down: (x: boolean) => void (down = x), video: { manifest: { contentId: streamId }, manifestSha256: sha(raw) } as unknown as Video };
}

describe('an honest buyer', { skip: noMint, timeout: 240_000 }, () => {
  it('is not kept out by orders that nobody pays for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    const free = await host([video]);
    clean.add(free.close);
    const s = await seeder(root, pool);
    clean.add(() => s.close());
    const { seller } = (await (await fetch(`${s.url}/capacity`)).json()) as { seller: string };
    const { token } = await (await wallet(60)).pay(20);
    // Orders for all the room there is, with made-up money: each is refused, once the mint has been asked.
    const { keysets } = (await (await fetch(`${MINT}/v1/keys`)).json()) as { keysets: { id: string; keys: Record<string, string> }[] };
    const madeUp = () => getEncodedToken({ mint: MINT, unit: 'sat', proofs: [{ id: keysets[0]!.id, amount: Amount.from(131_072), secret: randomBytes(32).toString('hex'), C: `02${newKey()}` }] });
    let [going, asked] = [true, 0];
    const said = new Set<string>();
    const strangers = Array.from({ length: 4 }, async () => {
      const sk = newSk();
      while (going) {
        said.add((await send(s.url, sk, orderFor(seller, sk, video, madeUp(), { segments: 100_000 }))).text);
        asked++;
      }
    });
    await sleep(300);
    const me = newSk();
    const order = orderFor(seller, me, video, token, { segments: 20 });
    const rooms: number[] = [];
    const answers: string[] = [];
    for (let i = 0; i < 20; i++) {
      rooms.push(((await (await fetch(`${s.url}/capacity`)).json()) as { room: number }).room);
      const r = await send(s.url, me, order);
      answers.push(`${r.status}`);
      if (r.status === 200) break;
      await sleep(100);
    }
    going = false;
    await Promise.all(strangers);
    t.diagnostic(`${asked} free orders (${[...said].join(' | ').slice(0, 300)}); the honest one: ${answers.join(', ')}; room shown: ${rooms.join(', ')}`);
    assert.equal(answers[0], '200', 'a place is set aside for an order before its money has been looked at');
  });

  it('is not kept out by 20 orders of 1 sat for videos that do not exist', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    const mirror = await host([video]);
    clean.add(mirror.close);
    const s = await seeder(root, pool, { checkMs: 5000 });
    clean.add(() => s.close());
    const w = await wallet(300);
    const before = w.balance;
    for (let i = 0; i < 20; i++) {
      const none = { ...video, manifestSha256: randomBytes(32).toString('hex') };
      assert.equal((await buyCapacity(s.url, newSk(), none, w, { segments: 1, sources: [mirror.url] })).status, 200, 'control: taken');
    }
    const cost = before - w.balance;
    // (Time enough to find that none of them can be had: looked for three times in a minute, since a mirror may be starting again.)
    let r = await buyCapacity(s.url, newSk(), video, w, { segments: 20, sources: [mirror.url] });
    for (const end = Date.now() + 75_000; r.status === 409 && Date.now() < end; await sleep(8000)) r = await buyCapacity(s.url, newSk(), video, w, { segments: 20, sources: [mirror.url] });
    t.diagnostic(`after 20 orders that cost ${cost} sat in all, fees included: ${r.status} ${r.body.error ?? ''}; the seeder holds ${s.seeding().length} videos`);
    assert.equal(r.status, 200, 'a video that no source has holds a place for as long as was paid for: a day for each sat');
  });

  it('is not refused because strangers’ orders name slow hosts', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await atPublicAddress(clean, (name) => (/slow/.test(name) ? { ms: 10_000 } : { ms: 20, ip: '203.0.113.7' }), async () => ({ error: 'token already spent' }));
    const video = makeVideo();
    const [stranger, me] = [newSk(), newSk()];
    const one = () => s.order(me, orderFor(s.seller, me, video, 'x', { sources: ['https://mirror.example'] }));
    assert.match((await one()).text, /spent/, 'control: with nobody else, its sources are asked for and it comes to the money');
    // One free order, with eight hosts whose name server never answers.
    void s.order(stranger, orderFor(s.seller, stranger, video, 'x', { sources: Array.from({ length: 8 }, (_, i) => `https://slow${i}.example`) }));
    await sleep(100);
    const t0 = performance.now();
    const r = await one();
    t.diagnostic(`after ${((performance.now() - t0) / 1000).toFixed(1)} s: ${r.status} ${r.text}`);
    await sleep(8000); // (until the slow ones have ended: the limit is one for this whole process)
    assert.match(r.text, /spent/, 'two look-ups at once for the whole program: two slow names keep every order out, for nothing');
  });

  it('is not refused because one of its mirrors no longer exists', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await atPublicAddress(clean, (name) => (/gone/.test(name) ? { ms: 20 } : { ms: 20, ip: '203.0.113.7' }));
    const video = makeVideo();
    const me = newSk();
    assert.equal((await s.order(me, orderFor(s.seller, me, video, 'x', { sources: ['https://one.example', 'https://two.example'] }))).status, 200, 'control: two mirrors');
    const r = await s.order(me, orderFor(s.seller, me, video, 'x', { sources: ['https://one.example', 'https://two.example', 'https://gone.example'] }));
    t.diagnostic(`${r.status} ${r.text}`);
    assert.equal(r.status, 200, 'one domain that ran out, and no seeder takes any order of this creator, for any video, until a person looks');
  });

  it('has its mirrors asked, all of them, also when strangers order the same video', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await atPublicAddress(clean, () => ({ ms: 1, ip: '203.0.113.7' }));
    const video = makeVideo();
    const me = newSk();
    const mine = ['https://one.example', 'https://two.example', 'https://three.example'];
    assert.equal((await s.order(me, orderFor(s.seller, me, video, 'x', { segments: 100, sources: mine }))).status, 200);
    for (let i = 0; i < 31; i++) {
      const sk = newSk();
      assert.equal((await s.order(sk, orderFor(s.seller, sk, video, 'x', { sources: [`https://nothing${i}.example`] }))).status, 200);
    }
    const { sources } = s.cap.videos()[0]!;
    t.diagnostic(`${sources.length} sources are asked; of the three of whoever paid 100: ${mine.filter((x) => sources.includes(x)).length}`);
    assert.deepEqual(mine.filter((x) => sources.includes(x)), mine, '31 orders for 1 sat push out all but the first of its mirrors');
  });
});

/** The test mint behind a front that can change its keyset: the old one goes inactive, and a new one (the same keys, one amount fewer) takes its place. */
async function rotatingMint(clean: Cleanup) {
  type Set = { id: string; unit: string; keys: Keys; input_fee_ppk: number; final_expiry?: number | null };
  const old = ((await (await fetch(`${MINT}/v1/keys`)).json()) as { keysets: Set[] }).keysets.find((k) => k.unit === 'sat')!;
  const keys = Object.fromEntries(Object.entries(old.keys).sort(([a], [b]) => Number(BigInt(a) - BigInt(b))).slice(0, -1)) as Keys;
  const id = deriveKeysetId(keys, { unit: 'sat', input_fee_ppk: old.input_fee_ppk, versionByte: 1 });
  let rotated = false;
  let away = false;
  const m = await listen(async (req, res) => {
    if (away) return res.destroy();
    const json = (x: unknown, status = 200) => void res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(x));
    const path = req.url!;
    const next = { ...old, id, keys };
    if (path === '/v1/keysets') {
      const list = (k: Set, active: boolean) => ({ id: k.id, unit: k.unit, active, input_fee_ppk: k.input_fee_ppk, final_expiry: null });
      return json({ keysets: rotated ? [list(old, false), list(next, true)] : [list(old, true)] });
    }
    if (path === '/v1/keys') return json({ keysets: [rotated ? next : old] });
    if (path === `/v1/keys/${id}`) return json({ keysets: [next] });
    const body = (await bodyOf(req)).toString();
    const outputs = body ? ((JSON.parse(body) as { outputs?: { id: string }[] }).outputs ?? []) : [];
    if (rotated && /swap|mint\/bolt11$/.test(path) && outputs.some((x) => x.id === old.id)) return json({ detail: 'keyset is inactive, cannot sign messages', code: 12002 }, 400);
    const r = await fetch(MINT + path, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body: body.replaceAll(id, old.id) }) });
    const answer = await r.text();
    return void res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(outputs.some((x) => x.id === id) ? answer.replaceAll(old.id, id) : answer);
  });
  clean.add(m.close);
  return { url: m.url, rotate: () => void (rotated = true), away: (x: boolean) => void (away = x) };
}

describe('a viewer', { skip: noMint, timeout: 120_000 }, () => {
  it('is not given away by the numbers a seeder shows to everyone', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    // Four videos, their segments of different sizes, as real ones are. (Anyone can ask a mirror for the sizes.)
    const videos = [2000, 2100, 2200, 2300].map((bytes, i) => makeVideo({ title: `video ${i}`, bytes }));
    const { root, pool, nostrSk } = await setup(clean, { video: videos[0]! });
    const mirror = await host(videos);
    clean.add(mirror.close);
    const s = await seeder(root, pool);
    clean.add(() => s.close());
    const w = await wallet(80);
    for (const v of videos) assert.equal((await buyCapacity(s.url, nostrSk, v, w, { segments: 10, sources: [mirror.url] })).status, 200);
    assert.ok(await until(() => videos.every((v) => s.seeding().some((x) => x.manifestSha256 === v.manifestSha256))), 'control: all four are here');
    await sleep(500);
    const { seller } = (await (await fetch(`${s.url}/capacity`)).json()) as { seller: string };
    const look = async () => {
      const [a, b] = (await Promise.all(['/stats', '/capacity'].map(async (x) => (await fetch(s.url + x)).json()))) as [{ bytesServed: number }, { room: number }];
      return { bytes: a.bytesServed, room: b.room };
    };
    // A stranger reads two public pages before and after; the viewer picks a video.
    let right = 0;
    const rooms: number[] = [];
    for (let i = 0; i < 12; i++) {
      const watched = Math.floor(Math.random() * videos.length);
      const v = videos[watched]!;
      const before = await look();
      const sk = ticketSecret(nostrSk, v.manifest.contentId);
      const me = pubkeyOf(nostrSk);
      const r = await fetch(`${s.url}/${v.manifest.segments[i % 6]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(sk, { creator: me, seller }), ticketPublic(sk), me) } });
      if (r.status === 409) continue; // (its ten are used)
      assert.equal(r.status, 200, 'control: served');
      await r.arrayBuffer();
      const after = await look();
      rooms.push(after.room - before.room);
      const guess = videos.findIndex((x) => x.blobs.get(x.manifest.segments[0]!.cipherSha256)!.length === after.bytes - before.bytes);
      if (guess === watched) right++;
    }
    t.diagnostic(`the stranger named the video ${right} of ${rooms.length} times, from "bytesServed" in /stats; "room" in /capacity went up by ${[...new Set(rooms)].join(' or ')} with each segment`);
    assert.ok(right < rooms.length / 2, 'read once a second, by anyone, for nothing: which video is watched, and when (N7)');
  });
});

describe('a seeder that runs for months', { skip: noMint, timeout: 240_000 }, () => {
  it('takes orders after the mint has changed its keys', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    const mint = await rotatingMint(clean);
    const s = await seeder(root, pool, { mintUrl: mint.url });
    clean.add(() => s.close());
    const { seller } = (await (await fetch(`${s.url}/capacity`)).json()) as { seller: string };
    const buyer = async () => {
      const w = await ViewerWallet.open(mint.url);
      await w.topUp(30);
      return orderFor(seller, newSk(), video, (await w.pay(10)).token, { segments: 10 });
    };
    const pay = async (x: CapacityOrder) => (await send(s.url, newSk(), x)).status;
    assert.equal(await pay(await buyer()), 200, 'control: before');
    const old = await buyer(); // (paid out before the change, sent after it)
    mint.rotate();
    const after = await send(s.url, newSk(), await buyer());
    // Only a token with the old keys makes the wallet look again: cashu-ts does that when the mint refuses to sign with them.
    const sk = newSk();
    const twice = [(await send(s.url, sk, old)).status, (await send(s.url, sk, old)).status];
    t.diagnostic(`after: ${after.status} ${after.text}. A token with the old keys: ${twice.join(', then ')}; and then one with the new ones: ${await pay(await buyer())}`);
    assert.equal(after.status, 200, 'it reads the mint’s keysets when it starts, and again only when a token with the old keys comes in');
  });

  it('…and so does a key server', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root } = await setup(clean);
    const mint = await rotatingMint(clean);
    const v = makeVideo({ segments: 3 });
    const id = v.manifest.contentId;
    for (const d of ['public', 'private']) await mkdir(join(root, d, id), { recursive: true });
    await writeFile(join(root, 'public', id, 'manifest.json'), v.blobs.get(v.manifestSha256)!);
    await writeFile(join(root, 'private', id, 'keys.json'), JSON.stringify({ keys: v.keys.map((k) => k.toString('hex')) }));
    const ks = await startKeyServer({ outDir: root, mintUrl: mint.url, port: 0, ohttp: false });
    clean.add(() => ks.close());
    const buy = async (i: number) => {
      const w = await ViewerWallet.open(mint.url);
      await w.topUp(20);
      const r = await fetch(`${ks.url}/content/${id}/key/${i}`, { headers: { 'X-Cashu': (await w.pay(v.manifest.segments[i]!.price)).token } });
      return `${r.status} ${r.status === 200 ? '' : await r.text()}`.trim();
    };
    assert.equal(await buy(0), '200', 'control: before');
    mint.rotate();
    assert.equal(await buy(1), '200', 'the first viewer after the change of keys is served');
  });

  it('does not hold orders for paid that nobody ever paid, because the mint has changed its keys', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    const mint = await rotatingMint(clean);
    const s = await seeder(root, pool, { mintUrl: mint.url });
    clean.add(() => s.close());
    const { seller } = (await (await fetch(`${s.url}/capacity`)).json()) as { seller: string };
    const w = await ViewerWallet.open(mint.url);
    await w.topUp(30);
    const me = newSk();
    const paid = async () => orderFor(seller, me, video, (await w.pay(2)).token, { segments: 2 });
    assert.equal((await send(s.url, me, await paid())).status, 200, 'control: an ordinary order');
    // Orders with a made-up proof whose secret is longer than the mint reads. It refuses them, but with no Cashu error
    // code, so the seeder keeps a note that it cannot tell, for 90 days.
    const id = ((await (await fetch(`${mint.url}/v1/keys`)).json()) as { keysets: { id: string; unit: string }[] }).keysets.find((k) => k.unit === 'sat')!.id;
    const free = Array.from({ length: 3 }, () => orderFor(seller, newSk(), video, getEncodedToken({ mint: mint.url, unit: 'sat', proofs: [{ id, amount: Amount.from(1024), secret: 'a'.repeat(3000) + randomBytes(8).toString('hex'), C: `02${newKey()}` }] }), { segments: 1000 }));
    const by = free.map(() => newSk());
    const first = await Promise.all(free.map((x, i) => send(s.url, by[i]!, x)));
    const small = [await paid(), await paid()];
    // Weeks later the mint changes its keys, and two ordinary payments come in.
    mint.rotate();
    const later: number[] = [];
    for (const x of small) for (let i = 0; i < 3 && (!i || later.at(-1) !== 200); i++) later.push((await send(s.url, me, x)).status);
    const again = await Promise.all(free.map((x, i) => send(s.url, by[i]!, x)));
    t.diagnostic(`three orders of 1000 segments, unpaid: ${first.map((r) => r.status).join(', ')}; the paid ones after the change of keys: ${later.join(', ')}; the three again: ${again.map((r) => r.status).join(', ')}${again[0]!.status === 200 ? ', each with a signed receipt' : ` ${again[0]!.text}`}`);
    assert.ok(first.every((r) => r.status !== 200) && later.includes(200), 'control: not taken at first, and the new keys are in use');
    assert.ok(again.every((r) => r.status !== 200), 'swapWent asks for number 0 of the new keys, which paid for another order (N1 again)');
  });

  it('starts again as fast as before, also after strangers sent it orders that nobody paid', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    const o = { dir: join(root, 's'), nostrSk: newSk() };
    const start = async () => {
      const t0 = performance.now();
      const s = await seeder(root, pool, o);
      return { s, ms: Math.round(performance.now() - t0) };
    };
    await (await start()).s.close();
    const { s, ms } = await start();
    const { seller } = (await (await fetch(`${s.url}/capacity`)).json()) as { seller: string };
    const id = ((await (await fetch(`${MINT}/v1/keys`)).json()) as { keysets: { id: string; unit: string }[] }).keysets.find((k) => k.unit === 'sat')!.id;
    const t0 = performance.now();
    await Promise.all(Array.from({ length: 100 }, () => send(s.url, newSk(), orderFor(seller, newSk(), video, getEncodedToken({ mint: MINT, unit: 'sat', proofs: [{ id, amount: Amount.from(1024), secret: 'a'.repeat(3000) + randomBytes(8).toString('hex'), C: `02${newKey()}` }] })))));
    const took = Math.round(performance.now() - t0);
    await s.close();
    const after = await start();
    await after.s.close();
    t.diagnostic(`a start took ${ms} ms; after 100 free orders (made in ${(took / 1000).toFixed(1)} s) it took ${after.ms} ms, before the first request is answered. The same at every start for a day`);
    assert.ok(after.ms < ms + 1000, 'each such order is kept as a payment that may have gone through, and asked for one by one at the start');
  });

  it('has the money of an order whose answer was lost, once the mint answers again', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    let lose = false;
    const front = await listen(async (req, res) => {
      const body = await bodyOf(req);
      const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body: new Uint8Array(body) }) });
      const answer = Buffer.from(await r.arrayBuffer());
      return lose ? res.destroy() : res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(answer);
    });
    clean.add(front.close);
    const own = await ViewerWallet.open(front.url);
    const o = { mintUrl: front.url, wallet: own, checkMs: 300, dir: join(root, 's'), nostrSk: newSk() };
    let s = await seeder(root, pool, o);
    clean.add(() => s.close());
    const w = await ViewerWallet.open(front.url);
    await w.topUp(100);
    const { seller } = (await (await fetch(`${s.url}/capacity`)).json()) as { seller: string };
    const me = newSk();
    const order = orderFor(seller, me, video, (await w.pay(40)).token, { segments: 40 });
    lose = true;
    assert.equal((await send(s.url, me, order)).status, 503, 'control: the swap was carried out, and no answer came');
    lose = false;
    assert.equal((await send(s.url, me, order)).status, 200, 'control: it finds that out, and takes the order');
    const later = await buyCapacity(s.url, newSk(), video, w, { segments: 10 });
    assert.equal(later.status, 200, 'control: another order');
    // (Ten rounds of housekeeping, and more on a busy computer.)
    await sleep(3000);
    for (let i = 0; i < 170 && own.balance < 50; i++) await sleep(100);
    const has = own.balance;
    await s.close();
    s = await seeder(root, pool, o);
    t.diagnostic(`it owes 50 segments, paid with 50; in its wallet: ${has}; after a restart: ${own.balance}`);
    assert.ok(has >= 50, 'the outputs of the lost answer are fetched only when the program starts again');
  });

  it('follows a stream that is paid for again after a pause in which nothing was owed', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool } = await setup(clean);
    const live = await stream(clean);
    const log: string[] = [];
    const s = await seeder(root, pool, { log: (x) => void log.push(x) });
    clean.add(() => s.close());
    const me = newSk();
    const w = await wallet(100);
    const sources = [live.mirror];
    const sk = ticketSecret(me, live.streamId);
    const newest = async () => {
      const t = ownTicket(sk, { creator: pubkeyOf(me), seller: s.pubkey });
      const r = await fetch(`${s.url}/${live.entries.at(-1)!.body.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(t, ticketPublic(sk), pubkeyOf(me)) } });
      void r.body?.cancel();
      return r.status;
    };
    assert.equal((await buyCapacity(s.url, me, live.video, w, { segments: 1, sources })).status, 200);
    assert.ok(await until(async () => (await newest()) === 200, 15_000, 300), 'control: it follows, and its one segment is used');
    // The creator's line is down for a little over a minute, just when nothing is owed.
    live.down(true);
    const real = Date.now;
    Date.now = () => real() + 70_000;
    clean.add(() => void (Date.now = real));
    await until(() => log.some((x) => /stopped without/.test(x)), 15_000);
    live.down(false);
    live.add();
    const more = await buyCapacity(s.url, me, live.video, w, { segments: 20, sources });
    assert.equal(more.status, 200, 'control: twenty more are paid for, and taken');
    const served = await until(async () => (await newest()) === 200, 15_000, 500);
    t.diagnostic(`${log.filter((x) => /on air|following|stopped/.test(x)).join(' | ')}; after twenty more were paid for: ${served ? 'the newest segment is served' : 'the newest segment is not there after 15 s'}`);
    assert.ok(served, 'it holds the stream as "over" from then on: it takes the money, follows nothing, and ten minutes later what is owed is wiped');
  });
});
