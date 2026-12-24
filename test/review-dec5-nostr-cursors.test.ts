/**
 * Review, round 5: poll frontiers and cursors, with the gateway answering at
 * 250 ms whatever its relay has sent by then. Which offers are never read?
 * Judged by what is shown after a counted number of polls.
 *
 *   node --import tsx --test --test-concurrency=1 test/review-dec5-nostr-cursors.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket as WsWebSocket } from 'ws';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, RelayPool, seedOfferEvent, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { relayHttpUrl, type PoolSent } from '../src/tube/nostr-ohttp.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';
import type { NetworkPrivacy } from '../src/web/network-privacy.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until `ok()` holds, or `bound` ms (generous: these tests judge what was sent and shown, not how fast). */
async function until(ok: () => boolean, bound = 30_000): Promise<boolean> {
  const end = performance.now() + bound;
  while (!ok()) {
    if (performance.now() > end) return false;
    await sleep(10);
  }
  return true;
}
const manifestOf = (d: string) => d.repeat(64).slice(0, 64);
const nowS = () => Math.floor(Date.now() / 1000);
/** A valid seed offer from a fresh key: free to post (kind 30065 asks no proof of work). `filler`: bytes of content. */
const offer = (d: string, url: string, created_at: number, filler = 0): NostrEvent => {
  const sk = bytesToHex(generateSecretKey());
  const e = seedOfferEvent({ manifestSha256: manifestOf(d), url, price: 1, unit: 'sat', mint: 'http://mint.example', expires: nowS() + 3600 }, sk);
  return sign({ kind: e.kind, content: filler ? 'x'.repeat(filler) : e.content, tags: e.tags, created_at }, sk);
};
const offersOf = (d: string) => [{ kinds: [KIND.seedOffer], '#d': [manifestOf(d)] }];
const polls = (sent: PoolSent[]) => sent.filter((x) => x.kind === 'poll');
const originOf = (ws: string) => new URL(relayHttpUrl(ws)).origin;
async function publishAll(url: string, events: NostrEvent[]) {
  const pub = new RelayPool([url]);
  try {
    for (let i = 0; i < events.length; i += 50) for (const r of await Promise.all(events.slice(i, i + 50).map((e) => pub.publish(e)))) assert.ok([...r.values()][0]!.ok, 'the relay took it');
  } finally {
    pub.close();
  }
}

/** Between the gateway and its relay: holds back one REQ (the first that `stall` picks) by a second, past the gateway's answer time. */
async function slowOnce(target: string) {
  const server = createServer((_req, res) => void res.writeHead(200, { 'Content-Type': 'application/nostr+json' }).end('{}'));
  const wss = new WebSocketServer({ server });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const o: { stall?: (req: string) => boolean; stalled: number } = { stalled: 0 };
  wss.on('connection', (down) => {
    const up = new WsWebSocket(target);
    const open = new Promise<void>((r) => up.on('open', () => r()));
    down.on('message', async (m) => {
      const s = String(m);
      if (s.startsWith('["REQ"') && o.stall?.(s)) {
        o.stall = undefined;
        o.stalled++;
        await sleep(1000);
      }
      await open;
      if (up.readyState === up.OPEN) up.send(s);
    });
    up.on('message', (m) => down.readyState === down.OPEN && down.send(String(m)));
    down.on('close', () => up.close());
    up.on('close', () => down.close());
    up.on('error', () => undefined);
    down.on('error', () => undefined);
  });
  return {
    url: `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
    o,
    close: async () => {
      for (const c of wss.clients) c.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe('review-dec5 nostr: offers the polls never read', () => {
  let nostr: Awaited<ReturnType<typeof startRelay>>;
  let slow: Awaited<ReturnType<typeof slowOnce>>;
  let gw: Awaited<ReturnType<typeof startNostrGateway>>;
  let ohttp: Awaited<ReturnType<typeof startOhttpRelay>>;
  let keys: Record<string, Awaited<ReturnType<typeof gw.pins>>>;
  before(async () => {
    nostr = await startRelay({ name: 'R' });
    slow = await slowOnce(nostr.url);
    gw = await startNostrGateway({ relays: [nostr.url], connectTo: { [nostr.url]: slow.url } });
    ohttp = await startOhttpRelay();
    keys = { [gw.gateway]: await gw.pins() };
  });
  after(async () => {
    ohttp.server.closeAllConnections();
    await ohttp.close();
    await gw.close();
    await slow.close();
    await nostr.close();
  });

  /** A video page open on video d: what it was shown, what it sent. */
  function page(d: string, pollMs: number) {
    const client = new OhttpClient({ relay: ohttp.url, gateways: { [originOf(nostr.url)]: gw.gateway }, keys, check: 'first' });
    const sent: PoolSent[] = [];
    const got = new Set<string>();
    const pool = relayPools({ client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy, { pollMs, onSent: (x: PoolSent) => sent.push(x) })([nostr.url]);
    const stop = pool.subscribe(offersOf(d), (ev) => got.add(ev.id));
    return { sent, got, close: () => (stop(), pool.close()) };
  }
  /** `n` polls more, or until it is shown. */
  const pollsMore = async (p: ReturnType<typeof page>, n: number, id: string) => {
    const k = polls(p.sent).length;
    assert.ok(await until(() => p.got.has(id) || polls(p.sent).length >= k + n, 40_000), 'the polls went on');
    return polls(p.sent).slice(k).map((x) => ('page' in x && x.page) || 'newest').join(',');
  };

  it('a scan page the relay is slow to answer is read again, not taken for the end of the scan', async () => {
    const T = nowS();
    const first = offer('a', 'http://first.example', T - 600);
    await publishAll(nostr.url, [first]);
    const p = page('a', 1000);
    try {
      assert.ok(await until(() => p.got.has(first.id) && polls(p.sent).length >= 1));
      // 30 new offers, the honest one the oldest of them: the poll's answer holds a dozen, the next slot reads on.
      const honest = offer('a', 'http://honest.example', T - 60);
      slow.o.stall = (r) => r.includes('"until"');
      await publishAll(nostr.url, [honest, ...Array.from({ length: 30 }, (_, i) => offer('a', `http://newer-${i}.example`, T - i))].reverse());
      const slots = await pollsMore(p, 10, honest.id);
      assert.equal(slow.o.stalled, 1, 'one scan page was slow at the relay (1 s)');
      assert.ok(p.got.has(honest.id), `the honest new offer never came (${p.got.size - 1} of 31 new ones did; slots after: ${slots}): the slow page was answered {"events": [], "eose": false, "error": "timed out"} at the gateway's 250 ms, and the pool took it for the scan's end and moved its frontier past what it had not read`);
    } finally {
      slow.o.stall = undefined;
      p.close();
    }
  });

  it("a first round's second read the relay is slow to answer leaves the rest to the poll slots, not unread", async () => {
    const T = nowS() - 3600;
    const all = Array.from({ length: 180 }, (_, i) => offer('b', `http://o-${i}.example`, T - i));
    const honest = all[all.length - 1]!; // the oldest offer: past the first read
    await publishAll(nostr.url, all);
    slow.o.stalled = 0;
    slow.o.stall = (r) => r.includes('"until"') && r.includes(manifestOf('b'));
    const p = page('b', 400);
    try {
      const slots = await pollsMore(p, 14, honest.id);
      assert.equal(slow.o.stalled, 1, 'the second read was slow at the relay (1 s)');
      assert.ok(p.got.has(honest.id), `only ${p.got.size} of ${all.length} offers came, and 14 polls later no more (slots: ${slots}): the second read's answer (timed out, no events) left no cursor, so nothing reads what is older than the first read`);
    } finally {
      slow.o.stall = undefined;
      p.close();
    }
  });

  it("one offer larger than a poll's answer does not stop every new offer after it", async () => {
    const T = nowS();
    const first = offer('c', 'http://first.example', T - 600);
    // One valid 9 KB offer, dated ten minutes ahead (relays commonly allow 15).
    await publishAll(nostr.url, [first, offer('c', 'http://big.example', T + 600, 9000)]);
    const p = page('c', 300);
    try {
      assert.ok(await until(() => p.got.size === 2 && polls(p.sent).length >= 1), 'the first round holds both');
      const honest = offer('c', 'http://honest.example', T + 1);
      await publishAll(nostr.url, [honest]);
      await pollsMore(p, 8, honest.id);
      assert.ok(p.got.has(honest.id), 'after 8 polls the honest new offer never came: the newest event does not fit an 8 KiB answer, so every poll is answered {"events": [], "more": true}, with no event to read on from');
    } finally {
      p.close();
    }
  });

  it("one offer larger than a read's answer does not hide all of a video's offers", async () => {
    const T = nowS();
    const honest = offer('d', 'http://honest.example', T - 60);
    await publishAll(nostr.url, [honest, offer('d', 'http://big.example', T, 70_000)]);
    const p = page('d', 300);
    try {
      await pollsMore(p, 8, honest.id);
      assert.ok(p.got.has(honest.id), `after a first round and 8 polls the video's honest offer never came (${p.got.size} shown): one 70 KB offer, newer, does not fit any answer, so every one is empty, with no event to read on from`);
    } finally {
      p.close();
    }
  });

  it('offers dated in the future do not keep new offers from being read', async () => {
    const T = nowS();
    const first = offer('e', 'http://first.example', T - 600);
    // 30 valid offers, one free post each, dated 10 to 10.5 minutes ahead: more than a poll's answer holds.
    await publishAll(nostr.url, [first, ...Array.from({ length: 30 }, (_, i) => offer('e', `http://ahead-${i}.example`, T + 600 + i))]);
    const p = page('e', 300);
    try {
      assert.ok(await until(() => p.got.size === 31 && polls(p.sent).length >= 1), 'the first round holds them all');
      const honest = offer('e', 'http://honest.example', nowS());
      await publishAll(nostr.url, [honest]);
      const slots = await pollsMore(p, 10, honest.id);
      assert.ok(p.got.has(honest.id), `after 10 polls (${slots}) the honest new offer never came: the frontier is the newest second seen, ten minutes ahead, so every poll holds the same dozen future offers and none reads on below them`);
    } finally {
      p.close();
    }
  });
});
