/**
 * Retainers (docs/RETAINERS.md): capacity a creator buys ahead, tickets, the
 * record of what was delivered, and the agent that runs it. Needs a test
 * mint for the end-to-end part: PPK_MINT (default http://127.0.0.1:3338).
 */
import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PaymentRequest } from '@cashu/cashu-ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { verifyManifest, type SignedManifest } from '../src/lib/manifest.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { authHeader } from '../src/lib/http-auth.ts';
import { checkOwnTicket, checkTicket, ownTicket, packTickets, requestTicket, signBlinded, ticketHeader, ticketPublic, ticketSecret, unpackTickets, type TicketFor } from '../src/lib/tickets.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { attachOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { OhttpClient, defaultGateway, fetchGatewayPins, pinTags } from '../src/lib/ohttp.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { KIND, RelayPool, pubkeyOf, seedOfferEvent, type NostrEvent } from '../src/tube/nostr.ts';
import { creatorDir, loadOrCreateCreator, publishProfile, publishVideo } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { startRetainerAgent, type RetainedVideo } from '../src/tube/retainer.ts';
import { parseRetainerList, readHistory, receiptEvent, recordEvent, retainerListEvent, type StatRecord } from '../src/tube/retainer-events.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());
const now = () => Math.floor(Date.now() / 1000);

describe('delivery tickets', () => {
  const creator = newSk();
  const sk = ticketSecret(creator, 'aa'.repeat(16));
  const pk = ticketPublic(sk);
  const [seeder, another] = [pubkeyOf(newSk()), pubkeyOf(newSk())].map((seller) => ({ creator: pubkeyOf(creator), seller })) as [TicketFor, TicketFor];
  const elsewhere = { creator: pubkeyOf(newSk()), seller: seeder.seller };

  it('signed blind, checked by anyone, and unknown to the signer', () => {
    const a = requestTicket(seeder);
    const t = a.open(signBlinded(a.blinded, sk), pk)!;
    assert.ok(checkTicket(t, pk, seeder) && checkOwnTicket(t, sk, seeder));
    assert.ok(!checkTicket(t, pk, another) && !checkOwnTicket(t, sk, another), 'worth nothing at another seeder');
    assert.ok(!checkTicket(t, pk, elsewhere) && !checkOwnTicket(t, sk, elsewhere), 'nor against what another creator paid for there');
    assert.ok(!JSON.stringify(t).includes(a.blinded) && !signBlinded(a.blinded, sk).includes(t.sig), 'nothing it saw is in the ticket');
    assert.equal(checkTicket(t, ticketPublic(ticketSecret(creator, 'bb'.repeat(16))), seeder), false, 'not good for another video');
  });

  it('a server that signs with a key of the viewer’s own is found out; rubbish is refused', () => {
    const a = requestTicket(seeder);
    assert.equal(a.open(signBlinded(a.blinded, ticketSecret(newSk(), 'aa'.repeat(16))), pk), undefined);
    for (const bad of ['', 'zz', '00'.repeat(48), `c0${'00'.repeat(47)}`]) {
      assert.throws(() => signBlinded(bad, sk));
      assert.equal(a.open(bad, pk), undefined);
      assert.equal(checkTicket({ nonce: '11'.repeat(32), sig: bad }, pk, seeder), false);
    }
    assert.equal(checkTicket({ nonce: '11'.repeat(32), sig: `c0${'00'.repeat(47)}` }, `c0${'00'.repeat(95)}`, seeder), false, 'nor the empty key, which would pass anything');
  });

  it('a published file lists each ticket once', () => {
    const ts = [ownTicket(sk, seeder), ownTicket(sk, seeder), ownTicket(sk, seeder)];
    const file = packTickets(ts);
    assert.equal(unpackTickets(file)!.length, 3);
    assert.ok(unpackTickets(file)!.every((t) => checkTicket(t, pk, seeder)));
    assert.equal(unpackTickets(packTickets([ts[0]!, ts[0]!])), undefined);
  });
});

describe('the record of deliveries', () => {
  const sk = newSk();
  const sha = 'cd'.repeat(32);
  const key = ticketPublic(ticketSecret(sk, 'aa'.repeat(16)));
  const chain = (n: number, delivered = (i: number) => i + 1) => {
    const out: NostrEvent[] = [];
    for (let i = 0; i < n; i++) {
      const r: StatRecord = { v: 1, contentId: 'aa'.repeat(16), manifestSha256: sha, ticketKey: key, seq: i, ...(i && { prev: out[i - 1]!.id }), from: 100 * i, to: 100 * (i + 1), sellers: [{ seller: 'ef'.repeat(32), delivered: delivered(i), tickets: 'ab'.repeat(32), tests: 2, passed: 1, bought: 10 }] };
      out.push(recordEvent(r, sk));
    }
    return out;
  };
  const read = (evs: NostrEvent[]) => readHistory(evs, pubkeyOf(sk), sha);

  it('adds up, in whatever order relays send it', () => {
    const h = read(chain(4).reverse());
    assert.deepEqual([h.complete, h.sellers.get('ef'.repeat(32))!.delivered, h.sellers.get('ef'.repeat(32))!.passed], [true, 10, 4]);
  });
  it('a record changed, dropped, told twice, or someone else’s shows', () => {
    const c = chain(4);
    assert.match(read([c[0]!, c[2]!, c[3]!]).problems.join(), /is missing/);
    // (Through JSON, as from a relay: nostr-tools marks an event object it has verified, and a copy keeps the mark.)
    const forged = JSON.parse(JSON.stringify(c[1]!).replace('\\"delivered\\":2', '\\"delivered\\":9')) as NostrEvent;
    assert.notEqual(forged.content, c[1]!.content);
    assert.match(read([c[0]!, forged, c[2]!, c[3]!]).problems.join(), /is missing/, 'its signature no longer fits, so it is not a record');
    const other = chain(2, () => 50);
    assert.match(read([...c, other[1]!]).problems.join(), /two different records number 1/);
    assert.match(read([c[0]!, other[1]!, c[2]!, c[3]!]).problems.join(), /does not follow/, 'history rewritten by the creator itself');
    assert.equal(readHistory(c, pubkeyOf(newSk()), sha).records.length, 0);
  });
  it('a list endorses only seeders with their own signed receipt for this creator and video', () => {
    const seller = newSk();
    const base = { id: '00'.repeat(16), contentId: 'aa'.repeat(16), manifestSha256: sha, creator: pubkeyOf(sk), segments: 5, price: 1, unit: 'sat', until: now() + 60 };
    const list = (receipt: NostrEvent, by = sk) => parseRetainerList(retainerListEvent({ contentId: base.contentId, manifestSha256: sha, ticketKey: key, retained: [{ seller: pubkeyOf(seller), url: 'http://s', since: 1, receipt }] }, by))!.retained.length;
    assert.equal(list(receiptEvent(base, seller)), 1);
    assert.equal(list(receiptEvent(base, sk)), 0, 'signed by the creator, not the seeder');
    assert.equal(list(receiptEvent({ ...base, until: now() - 1 }, seller)), 0, 'run out');
    assert.equal(list(receiptEvent(base, seller), newSk()), 0, 'another creator showing it as its own');
  });
});

test('retainers, end to end: seeders found, tested, paid ahead, endorsed, counted and dropped, with nobody deciding', { skip: !up && `no mint at ${MINT}`, timeout: 180_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ppk-retainer-'));
  const relay = await startRelay({ name: 'R' });
  const pool = new RelayPool([relay.url]);
  const mirror = await startBlossom({ name: 'M', dir: join(root, 'mirror') });
  const { creator } = await loadOrCreateCreator(root, 'Retainer Test', '', 17461);
  const ks = await startKeyServer({ outDir: creatorDir(root, creator.slug), mintUrl: MINT, port: creator.keyServerPort, ticketSk: creator.lockSk });
  const seeders = await Promise.all(
    ['Good', 'Fine'].map((name) => startSeeder({ name, dir: join(root, name), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, price: 1, relays: new RelayPool([relay.url]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000 })),
  );
  // One that takes the money and sends junk, and says it is cheapest.
  const fakeSk = newSk();
  let fakePaid = 0;
  const fake: Server = createServer((req, res) => {
    if (req.headers['x-cashu']) return fakePaid++, void res.end('junk');
    res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [MINT], undefined, true).toEncodedCreqA() }).end();
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  const fakeGateway = await attachOhttpGateway(fake, {});
  let agent: Awaited<ReturnType<typeof startRetainerAgent>> | undefined;
  t.after(async () => {
    await agent?.close();
    for (const s of seeders) await s.close();
    fake.closeAllConnections();
    fake.close();
    await ks.close();
    await mirror.close();
    pool.close();
    await relay.close();
    await rm(root, { recursive: true, force: true });
  });
  await publishProfile(creator, pool, [mirror.url]);
  const pub = await publishVideo(creator, { generate: { source: 'testsrc2=size=160x90:rate=10', seconds: 24 }, title: 'Retained clip', summary: '', hashtags: ['test'], pricePerSegment: 1, mint: MINT, blossoms: [mirror.url], relays: pool, root });
  const check = verifyManifest((await (await fetch(`${mirror.url}/${pub.manifestSha256}.json`)).json()) as SignedManifest);
  assert.ok(check.ok);
  const m = check.manifest;
  for (const s of seeders) await s.seed(pub.manifestSha256, [mirror.url]);
  await pool.publish(seedOfferEvent({ name: 'Fake', manifestSha256: pub.manifestSha256, url: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`, price: 1, unit: 'sat', mint: MINT, expires: now() + 600 }, fakeSk, pinTags(fakeUrl, await fakeGateway.pins())));

  const videos: RetainedVideo[] = [{ manifest: m, manifestSha256: pub.manifestSha256, sources: [mirror.url] }];
  // The tests go through the relay, as viewers' requests do. (The fake has a gateway too: any server can.)
  const ohRelay = await startOhttpRelay({});
  t.after(() => ohRelay.close());
  const oh = new OhttpClient({ relay: ohRelay.url });
  const straight: string[] = []; // the agent's requests that carry a payment or a ticket, not through the relay
  const realFetch = globalThis.fetch;
  let watching = true;
  globalThis.fetch = (u, i) => {
    const h = new Headers(i?.headers);
    if (watching && (h.has('X-Cashu') || h.has('X-PPK-Ticket'))) straight.push(String(u));
    return realFetch(u, i);
  };
  t.after(() => void (globalThis.fetch = realFetch));
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(200);
  agent = await startRetainerAgent({
    nostrSk: creator.nostrSk, ticketSk: creator.lockSk, dbFile: join(root, 'retainers.db'), relays: pool, wallet, checkMs: 0, testVia: oh, log: (x) => t.diagnostic(x),
    videos: async () => videos,
    policy: { budgetPerDay: 150, maxSeeders: 2, firstSegments: 8, maxSegments: 16, minTests: 2, testEverySec: 0.001, minDelivered: 3, recordEverySec: 0 },
  });
  const list = async () => (await pool.query([{ kinds: [KIND.retainers], authors: [agent!.pubkey], '#d': [m.contentId] }])).events.map((e) => parseRetainerList(e))[0];
  const history = async () => readHistory((await pool.query([{ kinds: [KIND.deliveryRecord], authors: [agent!.pubkey], '#x': [pub.manifestSha256] }])).events, agent!.pubkey, pub.manifestSha256);

  // 1 and 2: found, tested, paid ahead.
  for (let i = 0; i < 8 && ((await list())?.retained.length ?? 0) < 2; i++) await agent.tick();
  const l = (await list())!;
  assert.deepEqual(l.retained.map((r) => r.name).sort(), ['Fine', 'Good'], 'the two that serve are on the creator’s signed list; the fake is not');
  assert.ok(fakePaid >= 1 && fakePaid <= 3, `the fake took ${fakePaid} test payments`);
  assert.deepEqual(straight, [], 'no test came from the address its orders come from');
  watching = false;
  assert.equal(l.ticketKey, ticketPublic(ticketSecret(creator.lockSk, m.contentId)));

  // 3: a viewer whose free mirrors are busy gets its bytes from them for tickets, and pays only the creator.
  const busy = createServer((_, res) => void res.writeHead(503).end());
  await new Promise<void>((r) => busy.listen(0, '127.0.0.1', r));
  t.after(() => void busy.close());
  const viewer = await ViewerWallet.open(MINT);
  await viewer.topUp(60);
  const events: SessionEvent[] = [];
  let free = true;
  const s = new KeySession(m, `${mirror.url}/${pub.manifestSha256}.json`, viewer, {
    budget: 50, mode: 'online', patienceMs: 0, onEvent: (e) => events.push(e),
    sources: (i) => [`${free ? mirror.url : `http://127.0.0.1:${(busy.address() as AddressInfo).port}`}/${m.segments[i]!.cipherSha256}`],
    retained: { creator: l.creator, ticketKey: l.ticketKey, sellers: l.retained },
  });
  await s.buyKey(0); // from the free mirror; its key brings the first ticket
  free = false;
  for (let i = 1; i < 6; i++) await s.buyKey(i);
  const byTicket = events.filter((e) => e.type === 'mirror' && e.ok && e.how === 'ticket').length;
  assert.equal(byTicket, 5, 'each from the seeder its ticket was made out to');
  assert.deepEqual([s.bandwidth, s.spent], [0, 6], 'six keys paid, no bandwidth');
  await agent.tick(); // counts them, and buys more where most is used

  // A used ticket, one for another video, and one made up buy nothing.
  const sk = ticketSecret(creator.lockSk, m.contentId);
  const [first, second_] = [l.retained[0]!.seller, l.retained[1]!.seller];
  const at = (seller: string) => ({ creator: l.creator, seller });
  const good = ownTicket(sk, at(first));
  const ask = (h: string, i = 0) => fetch(`${l.retained[0]!.url}/${m.segments[i]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': h } }).then((r) => (r.arrayBuffer(), r.status));
  const before = agent.state(m.contentId)!;
  assert.ok(Object.values(before.sellers).some((x) => x.retained));
  assert.equal(await ask(ticketHeader(good, l.ticketKey, l.creator)), 200);
  assert.equal(await ask(ticketHeader(good, l.ticketKey, l.creator), 1), 400, 'used');
  const otherSk = ticketSecret(creator.lockSk, 'bb'.repeat(16));
  assert.equal(await ask(ticketHeader(ownTicket(otherSk, at(first)), ticketPublic(otherSk), l.creator)), 400, 'another video’s');
  assert.equal(await ask(ticketHeader(ownTicket(sk, at(second_)), l.ticketKey, l.creator)), 400, 'another seeder’s');
  assert.equal(await ask(ticketHeader({ nonce: '12'.repeat(32), sig: good.sig }, l.ticketKey, l.creator)), 400, 'made up');
  // Only the creator can read which tickets were served.
  const ticketsUrl = `${l.retained[0]!.url}/capacity/tickets/${m.contentId}`;
  assert.equal((await fetch(ticketsUrl)).status, 401);
  const stranger = (await (await fetch(ticketsUrl, { headers: { Authorization: authHeader('GET', ticketsUrl, newSk()) } })).json()) as { tickets: unknown[] };
  assert.equal(stranger.tickets.length, 0);
  assert.equal((await fetch(ticketsUrl, { headers: { Authorization: authHeader('GET', ticketsUrl.replace(/:\d+\//, ':1/'), creator.nostrSk) } })).status, 401, 'nor another seeder that passes on the creator’s request');

  // Through the OHTTP relay, as the app sends everything: the blind request, its answer and the ticket all get across.
  oh.pin(defaultGateway(ks.url), await fetchGatewayPins(defaultGateway(ks.url)), 'test');
  const asked = requestTicket(at(second_));
  const { token } = await viewer.pay(1);
  const sold = await oh.fetch(`${ks.url}/content/${m.contentId}/key/5`, { headers: { 'X-Cashu': token, 'X-PPK-Blind': asked.blinded } });
  const through = asked.open(sold.headers.get('X-PPK-Ticket') ?? '', l.ticketKey);
  assert.ok(sold.status === 200 && through, `a ticket through the relay (${sold.status})`);
  oh.pin(defaultGateway(l.retained[1]!.url), await fetchGatewayPins(defaultGateway(l.retained[1]!.url)), 'test');
  const viaRelay = await oh.fetch(`${l.retained[1]!.url}/${m.segments[2]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(through, l.ticketKey, l.creator) } });
  assert.equal(viaRelay.status, 200);

  // 4: counted by the tickets, in a record anyone can check; more bought from those that are used.
  await agent.tick();
  await agent.tick();
  const h = await history();
  assert.ok(h.complete, h.problems.join());
  const delivered = [...h.sellers.values()].reduce((x, y) => x + y.delivered, 0);
  assert.equal(delivered, byTicket + 2, 'the viewer’s five and the two above; the agent’s own tests are not deliveries');
  const files = h.records.flatMap((r) => r.record.sellers.filter((x) => x.delivered).map((x) => ({ ...x, key: r.record.ticketKey })));
  const all = new Set<string>();
  for (const f of files) {
    const got = unpackTickets(new Uint8Array(await (await fetch(`${mirror.url}/${f.tickets}`)).arrayBuffer()))!;
    assert.equal(got.length, f.delivered);
    for (const x of got) assert.ok(checkTicket(x, f.key, at(f.seller)) && !all.has(x.nonce)), all.add(x.nonce);
  }
  assert.equal(h.sellers.get(pubkeyOf(fakeSk))?.passed ?? 0, 0);
  assert.ok(agent.spentToday() <= 150);

  // A new video that no seeder offers: those that delivered on the first one are asked to hold it, before anyone watches.
  const second = await publishVideo(creator, { generate: { source: 'testsrc=size=160x90:rate=10', seconds: 8 }, title: 'Brand new', summary: '', hashtags: ['test'], pricePerSegment: 1, mint: MINT, blossoms: [mirror.url], relays: pool, root });
  const old = await publishVideo(creator, { generate: { source: 'testsrc=size=160x90:rate=10', seconds: 8, tone: 300 }, title: 'Old and quiet', summary: '', hashtags: ['test'], pricePerSegment: 1, mint: MINT, blossoms: [mirror.url], relays: pool, root });
  const open = async (sha: string) => (verifyManifest((await (await fetch(`${mirror.url}/${sha}.json`)).json()) as SignedManifest) as { manifest: typeof m }).manifest;
  const m2 = await open(second.manifestSha256);
  const m3 = { ...(await open(old.manifestSha256)), createdAt: new Date(Date.now() - 30 * 86_400_000).toISOString() };
  videos.push({ manifest: m2, manifestSha256: second.manifestSha256, sources: [mirror.url] }, { manifest: m3, manifestSha256: old.manifestSha256, sources: [mirror.url] });
  const offered = async () => (await pool.query([{ kinds: [KIND.seedOffer], '#d': [second.manifestSha256] }])).events.length;
  assert.equal(await offered(), 0, 'control: nobody offers it');
  const workers = [...(await history()).sellers].filter(([, x]) => x.delivered >= 3).map(([k]) => k);
  const newest = async () => (await pool.query([{ kinds: [KIND.retainers], authors: [agent!.pubkey], '#d': [m2.contentId] }])).events.map((e) => parseRetainerList(e))[0]!;
  // (A seeder whose last order is still open is passed over in that round, and asked in the next.)
  await agent.tick();
  let l2 = await newest();
  for (let i = 0; i < 5 && (l2?.retained.length ?? 0) < workers.length; i++) (await agent.tick(), (l2 = await newest()));
  assert.ok(workers.length >= 1);
  assert.deepEqual(l2.retained.map((r) => r.seller).sort(), workers.sort(), 'those with enough deliveries, and only those');
  for (const end = Date.now() + 15_000; !(await offered()) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 200));
  assert.ok(await offered(), 'and it fetched the video and offers it');
  const fresh = ownTicket(ticketSecret(creator.lockSk, m2.contentId), at(l2.retained[0]!.seller));
  assert.equal((await fetch(`${l2.retained[0]!.url}/${m2.segments[0]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(fresh, l2.ticketKey, l2.creator) } })).status, 200);
  assert.equal(Object.keys(agent.state(m3.contentId)!.sellers).length, 0, 'an old video gets none this way');

  // 5: one goes away: off the list by itself.
  const gone = seeders.find((x) => x.url === l.retained[0]!.url)!;
  const goneKey = l.retained[0]!.seller;
  await gone.close();
  seeders.splice(seeders.indexOf(gone), 1);
  for (let i = 0; i < 25 && (await list())!.retained.some((r) => r.seller === goneKey); i++) await agent.tick();
  assert.deepEqual((await list())!.retained.map((r) => r.seller), [l.retained[1]!.seller]);
  assert.ok((await history()).complete);
});

test('a seeder with a long good run gets a bonus, once, and never more with its price than a key sells for', { skip: !up && `no mint at ${MINT}`, timeout: 120_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ppk-loyal-'));
  const relay = await startRelay({ name: 'R' });
  const pool = new RelayPool([relay.url]);
  const mirror = await startBlossom({ name: 'M', dir: join(root, 'mirror') });
  const { creator } = await loadOrCreateCreator(root, 'Loyal Test', '', 17462);
  const seeder = await startSeeder({ name: 'Steady', dir: join(root, 's'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, price: 1, relays: new RelayPool([relay.url]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000 });
  let agent: Awaited<ReturnType<typeof startRetainerAgent>> | undefined;
  const realFetch = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = realFetch;
    await agent?.close();
    await seeder.close();
    await mirror.close();
    pool.close();
    await relay.close();
    await rm(root, { recursive: true, force: true });
  });
  await publishProfile(creator, pool, [mirror.url]);
  const pub = await publishVideo(creator, { generate: { source: 'testsrc2=size=160x90:rate=10', seconds: 24 }, title: 'Loyal clip', summary: '', hashtags: ['test'], pricePerSegment: 3, mint: MINT, blossoms: [mirror.url], relays: pool, root });
  const check = verifyManifest((await (await fetch(`${mirror.url}/${pub.manifestSha256}.json`)).json()) as SignedManifest);
  assert.ok(check.ok);
  const m = check.manifest;
  await seeder.seed(pub.manifestSha256, [mirror.url]);
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(300);
  // Ten times the price is promised: the key's price (3) less the seeder's (1) is what it can come to.
  const policy = { budgetPerDay: 250, maxSeeders: 1, firstSegments: 20, minTests: 2, testEverySec: 0.001, minDelivered: 3, recordEverySec: 0, bonusPct: 1000, bonusDays: 30 };
  agent = await startRetainerAgent({ nostrSk: creator.nostrSk, ticketSk: creator.lockSk, dbFile: join(root, 'r.db'), relays: pool, wallet, checkMs: 0, log: (x) => t.diagnostic(x), videos: async () => [{ manifest: m, manifestSha256: pub.manifestSha256, sources: [mirror.url] }], policy: async () => policy });
  const seller = () => Object.values(agent!.state(m.contentId)!.sellers)[0]!;
  for (let i = 0; i < 8 && !agent.state(m.contentId)?.sellers[Object.keys(agent.state(m.contentId)?.sellers ?? {})[0] ?? '']?.retained; i++) await agent.tick();
  assert.ok(seller().retained, 'control: retained');
  for (let i = 0; i < 5; i++) assert.equal((await fetch(`${seeder.url}/${m.segments[i]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(ticketSecret(creator.lockSk, m.contentId), { creator: pubkeyOf(creator.nostrSk), seller: seeder.pubkey }), ticketPublic(ticketSecret(creator.lockSk, m.contentId)), pubkeyOf(creator.nostrSk)) } })).status, 200);

  const sent: { url: string; init: RequestInit }[] = [];
  let lose = true;
  globalThis.fetch = async (u, i) => {
    const res = await realFetch(u, i);
    if (!String(u).endsWith('/capacity/bonus')) return res;
    sent.push({ url: String(u), init: i! });
    if (lose) throw new Error('the answer was lost'); // the seeder has the money
    return res;
  };
  await agent.tick();
  assert.equal(seller().loyal!.earned, 5 * 2000, 'two for each delivery, and nothing for the agent’s own tests');
  assert.equal(sent.length, 0, 'not before its time');

  await new Promise((r) => setTimeout(r, 1100)); // (a list replaces an older one, and times are whole seconds)
  policy.bonusDays = 0;
  await agent.tick();
  assert.equal(sent.length, 1);
  assert.equal(seller().bonus?.amount, 10, 'kept until the seeder is known to have it');
  lose = false;
  await agent.tick();
  assert.equal(sent.length, 2);
  assert.equal(sent[0]!.init.body, sent[1]!.init.body, 'the same payment again, not a second one');
  assert.equal(seller().bonus, undefined);
  assert.equal(seller().loyal!.earned, 0);
  await agent.tick();
  assert.equal(sent.length, 2, 'and none for nothing');
  const { events } = await pool.query([{ kinds: [KIND.deliveryRecord], authors: [agent.pubkey], '#x': [pub.manifestSha256] }]);
  const h = readHistory(events, agent.pubkey, pub.manifestSha256);
  assert.ok(h.complete, h.problems.join());
  assert.equal(h.records.flatMap((r) => r.record.sellers).reduce((x, y) => x + (y.bonus ?? 0), 0), 10, 'on the record');
  const l = (await pool.query([{ kinds: [KIND.retainers], authors: [agent.pubkey] }])).events.map((e) => parseRetainerList(e))[0]!;
  assert.deepEqual(l.bonus, { pct: 1000, days: 0 }, 'and promised in the list');

  // Dropped: what it had earned is gone.
  for (let i = 5; i < 7; i++) await realFetch(`${seeder.url}/${m.segments[i % m.segments.length]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(ticketSecret(creator.lockSk, m.contentId), { creator: pubkeyOf(creator.nostrSk), seller: seeder.pubkey }), ticketPublic(ticketSecret(creator.lockSk, m.contentId)), pubkeyOf(creator.nostrSk)) } });
  policy.bonusDays = 30;
  await agent.tick();
  assert.ok(seller().loyal!.earned > 0, 'control: it earns again');
  globalThis.fetch = (u, i) => (new Headers(i?.headers).has('X-PPK-Ticket') ? Promise.resolve(new Response('junk')) : realFetch(u, i));
  for (let i = 0; i < 30 && seller().retained; i++) await agent.tick();
  assert.deepEqual([seller().retained, seller().loyal], [undefined, undefined]);
});
