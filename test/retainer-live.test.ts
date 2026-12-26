/**
 * Retained seeders for live streams (docs/RETAINERS.md, docs/LIVE.md): a
 * creator goes live; its agent, by itself, pays a seeder a creator it trusts
 * retains; the seeder follows the stream as it is made; a viewer whose free
 * mirrors are busy watches from it for tickets; and when the stream is over,
 * the count goes on the record and nothing more is held or bought.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { newSecpKey } from '../src/lib/locked.ts';
import { liveManifest, liveSegment, type LiveWindow } from '../src/lib/live.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ownTicket, ticketHeader, ticketSecret } from '../src/lib/tickets.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { goLive } from '../src/tube/live.ts';
import { KIND, RelayPool, pubkeyOf } from '../src/tube/nostr.ts';
import { creatorDir, loadOrCreateCreator } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { ownStreams, startRetainerAgent } from '../src/tube/retainer.ts';
import { parseRetainerList, readHistory, receiptEvent, retainerListEvent } from '../src/tube/retainer-events.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());
const now = () => Math.floor(Date.now() / 1000);
const until = async (cond: () => unknown, ms: number) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await cond()) return true;
  return false;
};

test('a retained seeder follows a live stream and serves it for tickets', { skip: !up && `no mint at ${MINT}`, timeout: 120_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ppk-retlive-'));
  const relay = await startRelay({ name: 'R' });
  const pool = new RelayPool([relay.url]);
  const mirror = await startBlossom({ name: 'M', dir: join(root, 'mirror') });
  const { creator } = await loadOrCreateCreator(root, 'Live Retainer', '', 17463);
  const dir = creatorDir(root, creator.slug);
  const ks = await startKeyServer({ outDir: dir, mintUrl: MINT, port: creator.keyServerPort, ticketSk: creator.lockSk });
  const seederSk = newSk();
  const seeder = await startSeeder({ name: 'Follower', dir: join(root, 's'), nostrSk: seederSk, channelSk: newSecpKey().sk, mintUrl: MINT, price: 1, relays: new RelayPool([relay.url]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000, log: (x) => t.diagnostic(x) });
  const busy = createServer((_, res) => void res.writeHead(503).end());
  await new Promise<void>((r) => busy.listen(0, '127.0.0.1', r));
  let agent: Awaited<ReturnType<typeof startRetainerAgent>> | undefined;
  let live: Awaited<ReturnType<typeof goLive>> | undefined;
  t.after(async () => {
    await live?.stop();
    await agent?.close();
    await seeder.close();
    busy.close();
    await ks.close();
    await mirror.close();
    pool.close();
    await relay.close();
    await rm(root, { recursive: true, force: true });
  });
  // Another creator, trusted here, retains the seeder: that is what this creator's first stream has to go by.
  const other = newSk();
  const theirs = { id: '00'.repeat(16), contentId: 'aa'.repeat(16), manifestSha256: 'cd'.repeat(32), creator: pubkeyOf(other), segments: 5, price: 1, unit: 'sat', until: now() + 3600 };
  await pool.publish(retainerListEvent({ contentId: theirs.contentId, manifestSha256: theirs.manifestSha256, ticketKey: 'ab'.repeat(96), retained: [{ seller: seeder.pubkey, url: seeder.url, since: now(), receipt: receiptEvent(theirs, seederSk) }] }, other));

  live = await goLive(creator, { generate: { source: 'testsrc=size=160x90:rate=10' }, title: 'On air', summary: '', hashtags: [], pricePerSegment: 1, segmentSeconds: 1, mint: MINT, blossoms: [mirror.url], relays: pool, root });
  await live.announced;
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(200);
  agent = await startRetainerAgent({
    nostrSk: creator.nostrSk, ticketSk: creator.lockSk, dbFile: join(root, 'r.db'), relays: pool, wallet, checkMs: 0, log: (x) => t.diagnostic(x),
    videos: () => ownStreams(dir, [mirror.url]),
    policy: { budgetPerDay: 150, maxSeeders: 1, trust: [pubkeyOf(other)], liveSegments: 30, testEverySec: 3600, recordEverySec: 3600 },
  });
  await agent.tick();
  const { events: lists } = await pool.query([{ kinds: [KIND.retainers], authors: [agent.pubkey] }]);
  const l = lists.map((e) => parseRetainerList(e))[0];
  assert.equal(l?.contentId, live.streamId, 'the stream has a retained seeder after one look');
  assert.deepEqual(l.retained.map((r) => r.url), [seeder.url]);

  // The viewer: free mirrors busy after the first segment.
  const read = async () => (await (await fetch(`${ks.url}/live/${live!.streamId}`)).json()) as LiveWindow;
  const viewer = await ViewerWallet.open(MINT);
  await viewer.topUp(60);
  // (From the newest on, with the wallet ready: the key server lists only the last few, and the oldest is soon gone.)
  const first = await read();
  const m = liveManifest(first.start.body);
  let next = first.entries.at(-1)!.body.index;
  const events: SessionEvent[] = [];
  let free = true;
  const s = new KeySession(m, `${mirror.url}/${l.manifestSha256}.json`, viewer, {
    live: true, budget: 50, mode: 'online', patienceMs: 6000, onEvent: (e) => events.push(e),
    sources: (i) => [`${free ? mirror.url : `http://127.0.0.1:${(busy.address() as AddressInfo).port}`}/${m.segments[i]!.cipherSha256}`],
    retained: { creator: l.creator, ticketKey: l.ticketKey, sellers: l.retained },
  });
  let bought = 0;
  await until(async () => {
    for (const e of (await read()).entries) {
      if (e.body.index !== next || bought >= 8) continue;
      s.extend(liveSegment(e.body, first.start.body));
      await s.buyKey(next++);
      free = false;
      bought++;
    }
    return bought >= 8;
  }, 40_000);
  assert.equal(bought, 8, 'played on, segment after segment, as they were made');
  assert.equal(events.filter((e) => e.type === 'mirror' && e.ok && e.how === 'ticket').length, 7, 'every one but the first from the seeder, for a ticket');
  assert.deepEqual([s.bandwidth, s.spent], [0, 8]);

  // Over: counted at once, whatever the time between records; nothing more is bought.
  await live.stop();
  const spent = agent.spentToday();
  await agent.tick();
  const h = readHistory((await pool.query([{ kinds: [KIND.deliveryRecord], authors: [agent.pubkey] }])).events, agent.pubkey, l.manifestSha256);
  assert.ok(h.complete, h.problems.join());
  assert.equal(h.sellers.get(seeder.pubkey)?.delivered, 7);
  assert.equal(agent.spentToday(), spent);

  // The seeder stops following, serves the end of it a while longer, then lets it go.
  const last = m.segments.at(-1)!.cipherSha256;
  const ask = () => fetch(`${seeder.url}/${last}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(ticketSecret(creator.lockSk, live!.streamId), { creator: l.creator, seller: seeder.pubkey }), l.ticketKey, l.creator) } }).then((r) => (r.arrayBuffer(), r.status));
  await new Promise((r) => setTimeout(r, 1500));
  await seeder.tick();
  assert.equal(await ask(), 200, 'still there for viewers who are a little behind');
  const real = Date.now;
  Date.now = () => real() + 700_000;
  try {
    await seeder.tick();
  } finally {
    Date.now = real;
  }
  assert.equal(await ask(), 404, 'let go');
  await seeder.tick();
  await new Promise((r) => setTimeout(r, 1500)); // (it would fetch in the background)
  assert.equal(seeder.seeding().length, 0, 'and not fetched again, though capacity was left');
});
