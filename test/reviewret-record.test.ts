/**
 * Review of retainers (docs/RETAINERS.md): the record of deliveries: does an honest creator's history
 * read as whole, and does the chain go on? Each test says what should hold.
 * All but the first need a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { ownTicket, ticketHeader, ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { ObliviousRelayPool, relayHttpUrl } from '../src/tube/nostr-ohttp.ts';
import { KIND, RelayPool, pubkeyOf, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { newCreatorSecret } from '../src/tube/creator-keys.ts';
import { startRetainerAgent } from '../src/tube/retainer.ts';
import { readHistory, recordEvent } from '../src/tube/retainer-events.ts';
import { Cleanup, bodyOf, challenge, host, listen, newSk, noMint, now, offer, seeder, setup, wallet } from './reviewret-lib.ts';

/** `n` daily records of an honest creator with three seeders, the last one today. */
function daily(sk: string, manifestSha256: string, n: number): NostrEvent[] {
  const contentId = 'aa'.repeat(16);
  const ticketKey = ticketPublic(ticketSecret(sk, contentId));
  const sellers = [newSk(), newSk(), newSk()].map(pubkeyOf);
  const out: NostrEvent[] = [];
  const real = Date.now;
  try {
    for (let i = 0; i < n; i++) {
      const to = Math.floor(real() / 1000) - (n - 1 - i) * 86_400;
      Date.now = () => to * 1000;
      out.push(recordEvent({ v: 1, contentId, manifestSha256, ticketKey, seq: i, ...(i && { prev: out[i - 1]!.id }), from: to - 86_400, to, sellers: sellers.map((seller) => ({ seller, delivered: 120, tickets: 'ab'.repeat(32), tests: 24, passed: 24, medianMs: 180, bought: 160 })) }, sk));
    }
  } finally {
    Date.now = real;
  }
  return out;
}

describe('an honest creator’s history', () => {
  it('reads as whole after two months of daily records, as the app reads it (network privacy on, the default)', { timeout: 60_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const nostr = await startRelay({ name: 'R' });
    clean.add(() => nostr.close());
    const gw = await startNostrGateway({ relays: [nostr.url] });
    clean.add(() => gw.close());
    const relay = await startOhttpRelay({});
    clean.add(() => relay.close());
    const client = new OhttpClient({ relay: relay.url, gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys: { [gw.gateway]: await gw.pins() }, check: 'off' });
    const app = new ObliviousRelayPool([nostr.url], { fetch: (u, i) => client.fetch(u, i), pollMs: 600_000 });
    clean.add(() => app.close());
    const plain = new RelayPool([nostr.url]);
    clean.add(() => plain.close());
    const sk = newSk();
    const sha = 'cd'.repeat(32);
    const read = async (pool: RelayPool) => readHistory((await pool.query([{ kinds: [KIND.deliveryRecord], authors: [pubkeyOf(sk)], '#x': [sha] }])).events, pubkeyOf(sk), sha);
    const records = daily(sk, sha, 60);
    for (const ev of records) assert.ok([...(await plain.publish(ev)).values()][0]!.ok);
    assert.ok((await read(plain)).complete, 'control: the chain is whole, and the relay has all of it');
    const h = await read(app);
    t.diagnostic(`60 records published, ${h.records.length} read by the app; it says: "The record does not add up: ${h.problems.join('; ')}."`);
    assert.deepEqual([h.complete, h.problems], [true, []]);
  });

  it('…and after 501 records with network privacy off', { timeout: 60_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const nostr = await startRelay({ name: 'R' });
    clean.add(() => nostr.close());
    const plain = new RelayPool([nostr.url]);
    clean.add(() => plain.close());
    const sk = newSk();
    const sha = 'cd'.repeat(32);
    for (const ev of daily(sk, sha, 501)) await plain.publish(ev);
    const h = readHistory((await plain.query([{ kinds: [KIND.deliveryRecord], authors: [pubkeyOf(sk)], '#x': [sha] }])).events, pubkeyOf(sk), sha);
    t.diagnostic(`${h.records.length} of 501 read: ${h.problems.join('; ')}`);
    assert.ok(h.complete, h.problems.join('; '));
  });

  it('does not come to hold two records number 0 when its folder is lost and its keys restored', { skip: noMint, timeout: 120_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
    clean.add(() => mirror.close());
    const free = await host([c.video]);
    clean.add(free.close);
    const h = await seeder(c.root, c.pool);
    clean.add(() => h.close());
    await h.seed(c.video.manifestSha256, [free.url]);
    const read = async () => readHistory((await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [c.creator] }])).events, c.creator, c.video.manifestSha256);
    const w = await wallet(200);
    const first = await c.agent({ recordEverySec: 0 }, { sources: [mirror.url], wallet: w });
    for (let i = 0; i < 3; i++) await first.tick();
    await first.close();
    const before = await read();
    assert.ok(before.complete && before.records.length > 0, 'control: whole');
    // The same creator, restored from its 12 words on another machine: the same keys, no retainers.db. (Or two agents at once.)
    const second = await c.agent({ recordEverySec: 0 }, { sources: [mirror.url], wallet: w });
    for (let i = 0; i < 2; i++) await second.tick();
    const after = await read();
    t.diagnostic(after.problems.join('; '));
    assert.deepEqual(after.problems, [], 'RETAINERS.md: "two records with one number are the creator’s own signed proof that it told two stories", and nothing can take it back');
  });

  it('…nor when two agents run on one folder', { skip: noMint, timeout: 120_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
    clean.add(() => mirror.close());
    const free = await host([c.video]);
    clean.add(free.close);
    const h = await seeder(c.root, c.pool);
    clean.add(() => h.close());
    await h.seed(c.video.manifestSha256, [free.url]);
    const dbFile = join(c.root, 'retainers.db');
    // Started twice by mistake, say. (A key server refuses this: StateDb.takeLease. So the second here may be refused too.)
    const both = [await c.agent({ recordEverySec: 0 }, { sources: [mirror.url], dbFile }), await c.agent({ recordEverySec: 0 }, { sources: [mirror.url], dbFile }).catch(() => undefined)];
    for (let i = 0; i < 4; i++) await Promise.all(both.map((a) => a?.tick()));
    const { problems, records } = readHistory((await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [c.creator] }])).events, c.creator, c.video.manifestSha256);
    t.diagnostic(`${records.length} numbers; ${problems.join('; ')}; ${c.log.filter((x) => /ahead for/.test(x)).join('; ')}`);
    assert.ok(records.length > 0, 'control: something was recorded');
    assert.deepEqual(problems, [], 'nothing stops the second, and both sign');
  });

  it('…nor does it break when the creator changes its keys (npm run tube:rotate), and the seeders it has paid are not failed for it', { skip: noMint, timeout: 120_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
    clean.add(() => mirror.close());
    const free = await host([c.video]);
    clean.add(free.close);
    const h = await seeder(c.root, c.pool);
    clean.add(() => h.close());
    await h.seed(c.video.manifestSha256, [free.url]);
    const w = await wallet(200);
    const dbFile = join(c.root, 'retainers.db');
    const first = await c.agent({ recordEverySec: 0, firstSegments: 20 }, { sources: [mirror.url], wallet: w, dbFile });
    for (let i = 0; i < 3; i++) await first.tick();
    await first.close();
    assert.ok(c.log.some((x) => /retained: Honest, 16 segments/.test(x)), 'control: paid ahead');
    // As tube-rotate does: a new Nostr key and a lock key derived from it; the folder, with retainers.db, stays. As the
    // demo starts the agent (tube-demo.ts:451): with these keys and that file.
    const next = newCreatorSecret();
    const log: string[] = [];
    const second = await startRetainerAgent({
      nostrSk: next.nostrSk, ticketSk: next.lockSk, dbFile, relays: c.pool, wallet: w, checkMs: 0, log: (x) => void log.push(x),
      videos: async () => [{ manifest: c.video.manifest, manifestSha256: c.video.manifestSha256, sources: [mirror.url] }],
      policy: { budgetPerDay: 200, maxSeeders: 3, firstSegments: 20, maxSegments: 20, minTests: 1, testEverySec: 0.001, recordEverySec: 0 },
    });
    clean.add(() => second.close());
    for (let i = 0; i < 4; i++) await second.tick();
    const me = pubkeyOf(next.nostrSk);
    const after = readHistory((await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [me] }])).events, me, c.video.manifestSha256);
    const failed = [...after.sellers.values()].reduce((x, s) => x + s.tests - s.passed, 0);
    t.diagnostic(`under the new key: ${after.records.length} records, "${after.problems.join('; ')}"; the honest seeder: ${failed} tests failed; ${log.join('; ')}`);
    assert.deepEqual([after.problems, failed], [[], 0], 'the old key signed the first records and the receipts, and the seeder knows the old ticket key');
  });

  it('names tickets that someone can fetch, also when a mirror says yes and keeps nothing', { skip: noMint, timeout: 120_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const liar = await listen(async (req, res) => {
      if (req.method !== 'PUT') return res.writeHead(404).end();
      await bodyOf(req);
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    });
    clean.add(liar.close);
    // The creator's other mirror is honest, and away for a moment.
    const start = (port?: number) => startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false, ...(port && { port }) });
    const once = await start();
    const url = once.url;
    await once.close();
    const free = await host([c.video]);
    clean.add(free.close);
    const h = await seeder(c.root, c.pool);
    clean.add(() => h.close());
    await h.seed(c.video.manifestSha256, [free.url]);
    const agent = await c.agent({ recordEverySec: 0, firstSegments: 20 }, { sources: [liar.url, url] });
    await agent.tick();
    assert.equal((await fetch(`${h.url}/${c.video.manifest.segments[0]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(c.ticketSk, { creator: c.creator, seller: h.pubkey }), ticketPublic(c.ticketSk), c.creator) } })).status, 200);
    await agent.tick();
    const mirror = await start(Number(new URL(url).port));
    clean.add(() => mirror.close());
    for (let i = 0; i < 3; i++) await agent.tick();
    const { records } = readHistory((await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [c.creator] }])).events, c.creator, c.video.manifestSha256);
    const files = records.flatMap((r) => r.record.sellers.flatMap((x) => (x.tickets ? [x.tickets] : [])));
    assert.equal(files.length, 1, 'control: one delivery, in one record');
    const found = await Promise.all([liar.url, url].map(async (m) => (await fetch(`${m}/${files[0]}`)).status));
    t.diagnostic(`the record names ${files[0]!.slice(0, 8)}…; the mirrors answer ${found.join(' and ')} for it; the agent has deleted its own copy`);
    assert.ok(found.includes(200), 'RETAINERS.md: "The tickets behind the numbers go to the creator’s mirrors as a file"');
  });
});

describe('the chain', { skip: noMint, timeout: 240_000 }, () => {
  it('goes on though many strangers posted offers', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const mirror = await startBlossom({ name: 'M', dir: join(c.root, 'mirror'), ohttp: false });
    clean.add(() => mirror.close());
    const free = await host([c.video]);
    clean.add(free.close);
    const h = await seeder(c.root, c.pool);
    clean.add(() => h.close());
    await h.seed(c.video.manifestSha256, [free.url]);
    // Strangers: offers at an address that asks more than its offer, so each is tested once, and none is paid. With the
    // default policy 12 new ones are taken in at each look (every minute, if the offers last a minute): 2,300 in about
    // three hours. Here the number looked at is raised, to have them in a few rounds.
    const dear = await listen((_, res) => void res.writeHead(402, { 'X-Cashu': challenge(999) }).end());
    clean.add(dear.close);
    const policy = { maxSeeders: 600, recordEverySec: 1e6, testEverySec: 1e6, minTests: 1, budgetPerDay: 200, firstSegments: 10 };
    const agent = await startRetainerAgent({
      nostrSk: c.nostrSk, ticketSk: c.lockSk, dbFile: join(c.root, 'big.db'), relays: c.pool, wallet: await wallet(200), checkMs: 0, log: (x) => void c.log.push(x),
      videos: async () => [{ manifest: c.video.manifest, manifestSha256: c.video.manifestSha256, sources: [mirror.url] }],
      policy: async () => policy,
    });
    clean.add(() => agent.close());
    await agent.tick();
    for (let k = 0; k < 5; k++) {
      const at = now() + k; // (each batch newer than the last, so that the relay's newest 500 are these)
      const real = Date.now;
      Date.now = () => at * 1000;
      const batch = Array.from({ length: 470 }, () => offer(newSk(), c.video, dear.url));
      Date.now = real;
      for (const ev of batch) await c.pool.publish(ev);
      await agent.tick();
    }
    const n = Object.keys(agent.state(c.video.manifest.contentId)!.sellers).length;
    // A viewer's ticket at the honest one: something to record.
    assert.equal((await fetch(`${h.url}/${c.video.manifest.segments[0]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(c.ticketSk, { creator: c.creator, seller: h.pubkey }), ticketPublic(c.ticketSk), c.creator) } })).status, 200);
    policy.recordEverySec = 0;
    for (let i = 0; i < 3; i++) await agent.tick();
    const st = agent.state(c.video.manifest.contentId)!;
    const records = (await c.pool.query([{ kinds: [KIND.deliveryRecord], authors: [c.creator] }])).events.length;
    t.diagnostic(`${n} sellers; records signed: ${st.seq}, on the relay: ${records}; the one waiting is ${Math.round(JSON.stringify(st.sending ?? '').length / 1024)} KB (relays here take 256)`);
    assert.ok(records > 0 && !st.sending, 'the signed record is too large for any relay, and is never made anew: no record for this video ever again');
  });
});
