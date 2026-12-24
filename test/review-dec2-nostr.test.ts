/**
 * Review, round 2, of the Nostr-through-OHTTP fixes (c667127, 33bb30a): one
 * request size (8192 B), one answer size (64 KiB), posts held at the gateway
 * and riding on polls, page-only profile and identity lookups.
 *
 * Each test asserts what should hold; a failure is the finding.
 *
 *   node --import tsx --test --test-concurrency=1 test/review-dec2-nostr.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { WebSocket as WsWebSocket } from 'ws';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, PPK_TAG, RelayPool, commentEvent, pubkeyOf, seedOfferEvent, sign, type NostrEvent, type VideoInfo } from '../src/tube/nostr.ts';
import { IdentityBook } from '../src/tube/identity.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { relayHttpUrl } from '../src/tube/nostr-ohttp.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';
import type { NetworkPrivacy } from '../src/web/network-privacy.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ME = '127.0.0.5';
const CROWD = ['127.0.0.6', '127.0.0.7', '127.0.0.8', '127.0.0.9', '127.0.0.10', '127.0.0.11'];

/** A fetch from this loopback address (each device has its own, as in test/nostr-linkability.test.ts). */
const fetchFrom =
  (ip: string): typeof fetch =>
  async (input, init) => {
    const req = new Request(input, init);
    const body = req.method === 'POST' ? Buffer.from(await req.arrayBuffer()) : undefined;
    return new Promise<Response>((resolve, reject) => {
      const r = httpRequest(req.url, { method: req.method, headers: Object.fromEntries(req.headers), localAddress: ip }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve(new Response(res.statusCode === 204 ? null : Buffer.concat(chunks), { status: res.statusCode, headers: res.headers as Record<string, string> })));
      });
      r.on('error', reject);
      req.signal?.addEventListener('abort', () => r.destroy(new Error('aborted')));
      r.end(body);
    });
  };
/** The browser's WebSocket, from ME (a relay reached over WebSocket sees this address). */
class MyWebSocket extends WsWebSocket {
  constructor(url: string) {
    super(url, { localAddress: ME });
  }
}

const creatorSk = bytesToHex(generateSecretKey());
const creator = pubkeyOf(creatorSk);
const addr = (d: string) => `${KIND.video}:${creator}:${d}`;
const manifestOf = (d: string) => d.repeat(64).slice(0, 64);
/** A NIP-13 nonce tag as the app's miner leaves it: the size of a mined event. */
const nonce = (bits: number) => ['nonce', String(1_000_000 + Math.floor(Math.random() * 9_000_000)), String(bits)];
const video = (d: string) => ({ address: addr(d), pubkey: creator, event: { kind: KIND.video, id: 'e'.repeat(64) } }) as unknown as VideoInfo;
const mined = (d: string, text: string, sk = bytesToHex(generateSecretKey())) => {
  const t = commentEvent(video(d), text);
  return sign({ ...t, tags: [...t.tags, nonce(20)] }, sk);
};

describe('review-dec2 nostrohttp: the fixes', () => {
  let nostr: Awaited<ReturnType<typeof startRelay>>;
  let gw: Awaited<ReturnType<typeof startNostrGateway>>;
  let ohttp: Awaited<ReturnType<typeof startOhttpRelay>>;
  const atRelay: { from?: string; gateway: string; req: number; res: number; arrived: number }[] = [];
  /** Addresses the Nostr relay accepted a connection from. */
  const connections: string[] = [];
  let keys: Record<string, Awaited<ReturnType<typeof gw.pins>>>;
  const realWebSocket = globalThis.WebSocket;

  before(async () => {
    nostr = await startRelay({ name: 'R' });
    nostr.server.on('connection', (s) => connections.push(s.remoteAddress ?? ''));
    gw = await startNostrGateway({ relays: [nostr.url] });
    ohttp = await startOhttpRelay({ inspect: (e) => atRelay.push({ from: e.remoteAddress, gateway: e.gateway, req: e.request.length, res: e.response.length, arrived: e.arrived }) });
    keys = { [gw.gateway]: await gw.pins() };
    const pub = new RelayPool([nostr.url]);
    await pub.publish(sign({ kind: KIND.video, content: '', tags: [['d', 'a'], ['t', PPK_TAG], ['title', 'Video a'], ['x', manifestOf('a')]] }, creatorSk));
    await pub.publish(mined('live', 'an earlier comment on the stream'));
    pub.close();
  });
  after(async () => {
    globalThis.WebSocket = realWebSocket;
    await ohttp.close();
    await gw.close();
    await nostr.close();
  });

  /** A device as app.ts sets it up: its OHTTP client (from its own address) and the app's pool (Required, gateway pinned). */
  function device(ip: string, o: { pollMs?: number; hold?: [number, number] } = {}) {
    const client = new OhttpClient({ relay: ohttp.url, fetch: fetchFrom(ip), gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys, check: 'first' });
    const np = { client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy;
    return { client, pool: relayPools(np, o)([nostr.url]) };
  }
  const toGateway = () => atRelay.filter((r) => r.gateway === gw.gateway);
  /** When a note is first stored on the Nostr relay (what anyone reading the public relay sees). */
  async function appeared(id: string, maxMs = 8000): Promise<number> {
    for (let i = 0; i < maxMs / 5; i++) {
      if (nostr.events().some((e) => e.id === id)) return performance.now();
      await sleep(5);
    }
    throw new Error('the note never reached the relay (so the test would not be real)');
  }

  /**
   * The OHTTP relay's reading of one address's requests to a Nostr gateway: polls (one interval from another
   * request of that address), and the rest. A page's load is a burst of reads; whatever is neither
   * a poll nor in a burst (no other request from that address within `burst` ms) is a lone request.
   */
  function lone(ts: number[], poll: number, burst = 150): number[] {
    // A poll has a neighbour one interval away (timers drift, so neighbour by neighbour, not one phase for all).
    const isPoll = (t: number) => ts.length >= 3 && ts.some((u) => Math.abs(Math.abs(u - t) - poll) <= poll / 4);
    return ts.filter((t) => !isPoll(t) && !ts.some((u) => u !== t && Math.abs(u - t) < burst));
  }

  it('a post on a page with no subscription polling (a live stream\'s comments, app.ts:990; a curation list, discover-ui.ts:239) adds no request of its own, so the OHTTP relay cannot name its poster', async () => {
    const POLL = 300;
    const [LO, HI] = [POLL, 8 * POLL]; // the hold (nostr-ohttp.ts holdRange), scaled down with the poll interval
    // Three of the crowd watch a video (seed offers polled every POLL, posts ride on those polls); three watch the
    // same live stream as me. A stream's page polls nothing (app.ts:990, review P3): after its load, nothing more.
    const vod = CROWD.slice(0, 3).map((ip) => device(ip, { pollMs: POLL, hold: [LO, HI] }));
    const live = CROWD.slice(3).map((ip) => device(ip, { pollMs: POLL, hold: [LO, HI] }));
    const me = device(ME, { pollMs: POLL, hold: [LO, HI] });
    const stops: (() => void)[] = [];
    const named: string[] = [];
    const n0 = toGateway().length;
    try {
      for (const d of vod) {
        stops.push(d.pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }], () => undefined));
        await sleep(POLL / 4);
      }
      // Each live page's load: its comments (app.ts loadComments) and their authors' profiles.
      for (const d of [...live, me]) {
        await d.pool.query([{ kinds: [KIND.comment], '#A': [addr('live')], limit: 200 }]);
        await d.pool.query([{ kinds: [KIND.profile, KIND.blossomServers], authors: [creator] }]);
        await sleep(97);
      }
      for (let trial = 0; trial < 4; trial++) {
        await sleep(400 + Math.random() * 900);
        const ev = mined('live', `great stream! (${trial})`);
        const res = await me.pool.publish(ev);
        assert.ok([...res.values()][0]!.ok, `taken: ${[...res.values()][0]!.message}`);
        const t = await appeared(ev.id);
        // The OHTTP relay's guess: of the addresses with a lone request (not a poll, not a page's burst) to this
        // Nostr gateway in the hold's window before the note appeared, the latest.
        const reqs = toGateway().slice(n0);
        const cands = [...CROWD, ME].flatMap((ip) => lone(reqs.filter((r) => r.from === ip && r.arrived <= t).map((r) => r.arrived), POLL).filter((x) => x >= t - HI - 50 && x <= t - LO + 50).map((x) => ({ ip, x })));
        const guess = cands.sort((a, b) => b.x - a.x)[0];
        named.push(guess?.ip === ME ? 'me' : guess?.ip ?? 'nobody');
      }
    } finally {
      for (const s of stops) s();
      for (const d of [...vod, ...live, me]) d.pool.close();
    }
    const hits = named.filter((x) => x === 'me').length;
    const loneBy = Object.fromEntries([...CROWD, ME].map((ip) => [ip === ME ? 'me' : ip, lone(toGateway().slice(n0).filter((r) => r.from === ip).map((r) => r.arrived), POLL).length]));
    // On a video page a post rides on a poll: every device with a page open is a candidate (1 in 7 here). On a
    // stream's page it is a request of its own, and only posters send those: the guess is among posters alone.
    assert.ok(hits <= named.length / 2, `the OHTTP relay named the poster's address for ${hits} of ${named.length} comments on a stream page (a crowd of ${CROWD.length}: 3 polling a video page, 3 with the stream open): ${named.join(', ')}; lone requests (neither a poll nor a page's burst) per address: ${JSON.stringify(loneBy)}`);
  });

  it('the first post of a session on a video page (its NIP-11 read for proof of work, pow-client.ts relayPow) adds no request off the poll grid', async () => {
    const POLL = 400;
    const crowd = CROWD.map((ip) => device(ip, { pollMs: POLL, hold: [POLL, 8 * POLL] }));
    const me = device(ME, { pollMs: POLL, hold: [POLL, 8 * POLL] });
    const n0 = toGateway().length;
    const stops: (() => void)[] = [];
    let myStart = 0;
    try {
      // Every device has a video page open: its seed offers polled every POLL from its page's start.
      for (const d of crowd) {
        stops.push(d.pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }], () => undefined));
        await sleep(POLL / (CROWD.length + 1));
      }
      myStart = performance.now();
      stops.push(me.pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }], () => undefined));
      // The viewer clicks "Post" between two polls (a click's moment is uniform against the grid; mid-way is typical).
      await sleep(myStart + 3.5 * POLL - performance.now());
      // powFor -> relayPow: the relay's NIP-11, through the page's fetch (client.fetch), once per session and relay.
      await me.client.fetch(relayHttpUrl(nostr.url), { headers: { Accept: 'application/nostr+json' } }).then((r) => r.arrayBuffer());
      const res = await me.pool.publish(mined('a', 'Great video!'));
      assert.ok([...res.values()][0]!.ok);
      await sleep(4 * POLL);
    } finally {
      for (const s of stops) s();
      for (const d of [...crowd, me]) d.pool.close();
    }
    // The OHTTP relay's view: per address, requests to this gateway that are neither on that address's own poll
    // grid nor part of a burst (a page's first poll can come late: its key check), i.e. lone ones.
    const offGrid: Record<string, number> = {};
    const reqs = toGateway().slice(n0);
    for (const ip of [...CROWD, ME]) {
      const ts = reqs.filter((r) => r.from === ip).map((r) => r.arrived).sort((a, b) => a - b);
      offGrid[ip === ME ? 'me' : ip] = lone(ts.slice(1), POLL).length;
    }
    assert.ok(reqs.some((r) => r.from === ME), 'the relay saw my requests (so the test is real)');
    assert.equal(offGrid.me, 0, `requests to the Nostr gateway off each address's own poll grid, as the OHTTP relay sees them: ${JSON.stringify(offGrid)} (only the poster has one: its NIP-11 read right before the post)`);
  });

  it('Preferred: a relay whose gateway is known but not pinned is still read through OHTTP (with the key the OHTTP relay hands out), as before, not over WebSocket', async () => {
    connections.length = 0;
    globalThis.WebSocket = MyWebSocket as unknown as typeof WebSocket;
    // network-privacy.ts setupNetworkPrivacy: Preferred gives the client unpinned 'relay' (the OHTTP relay's key cache).
    const client = new OhttpClient({ relay: ohttp.url, fetch: fetchFrom(ME), gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, unpinned: 'relay', check: 'off' });
    const np = { client, mode: 'prefer', routes: new Map() } as unknown as NetworkPrivacy;
    const pool = relayPools(np)([nostr.url]);
    let got: Awaited<ReturnType<typeof pool.query>>;
    try {
      got = await pool.query([{ kinds: [KIND.video], '#t': [PPK_TAG], limit: 200 }]);
    } finally {
      pool.close();
      await sleep(50);
      globalThis.WebSocket = realWebSocket;
    }
    assert.ok(got.events.length >= 1, `the listing came (${[...got.errors.values()].join('; ')})`);
    const route = np.routes.get(new URL(relayHttpUrl(nostr.url)).origin);
    assert.ok(!connections.includes(ME), `the Nostr relay saw the viewer's address (${connections.filter((c) => c === ME).length} connection from ${ME}); route: ${JSON.stringify(route)}`);
  });

  it('identity lookups (identity.ts resolve): a page asks the relay the same whatever this device resolved lately (the fix\'s own claim)', async () => {
    const book = new IdentityBook(undefined, 60_000);
    const asked: string[] = [];
    const q = { query: async (filters: unknown) => (asked.push(JSON.stringify(filters)), { events: [] as NostrEvent[], seenOn: new Map(), errors: new Map() }) };
    const pageB = [creator];
    // Page A (same creator) a moment ago on this device; page B now. A device that did not open A asks for B's chain.
    await book.resolve(q as never, [creator]);
    const before_ = asked.length;
    await book.resolve(q as never, pageB);
    const fresh = new IdentityBook(undefined, 60_000);
    const askedFresh: string[] = [];
    await fresh.resolve({ query: async (f: unknown) => (askedFresh.push(JSON.stringify(f)), { events: [] as NostrEvent[], seenOn: new Map(), errors: new Map() }) } as never, pageB);
    assert.equal(asked.length - before_, askedFresh.length, `page B: ${asked.length - before_} requests from a device that resolved its creator on page A within the minute, ${askedFresh.length} from one that did not (whether page B asks at all tells the gateway this device was on a page with this creator lately; app.ts loadProfiles skips the same way within a minute)`);
  });

  it('a page\'s profile lookup (app.ts loadProfiles: everyone on the page) is one request whatever the page, so the request count does not tell a busy video\'s page from a quiet one', async () => {
    const { pool } = device(ME);
    const sk = () => bytesToHex(generateSecretKey());
    const authors = (n: number) => Array.from({ length: n }, () => pubkeyOf(sk()));
    try {
      const count = async (n: number) => {
        const k = toGateway().length;
        await pool.query([{ kinds: [KIND.profile, KIND.blossomServers], authors: authors(n) }]);
        await sleep(20);
        return toGateway().length - k;
      };
      // A quiet video (a few commenters) and a busy one: the newest comments that fit one 64 KiB answer (about 120 to
      // 150 mined comments, nostr-ohttp.test.ts) can come from that many people.
      const quiet = await count(5);
      const busy = await count(130);
      assert.equal(busy, quiet, `profile lookups through the relay: ${quiet} request(s) for a page with 5 commenters, ${busy} for one with 130 (fitRequests splits at about 118 authors)`);
    } finally {
      pool.close();
    }
  });

  it('seed offers: a flood of fresh offers (free to post: no proof of work asked for kind 30065) does not hide an honest seeder\'s offer from the poll (the 64 KiB answer keeps only the newest, and polls never page)', async () => {
    const d = manifestOf('f');
    const pub = new RelayPool([nostr.url]);
    const honest = seedOfferEvent({ manifestSha256: d, url: 'http://honest.example', price: 1, unit: 'sat', mint: 'http://mint.example', expires: Math.floor(Date.now() / 1000) + 3600 }, bytesToHex(generateSecretKey()));
    assert.ok([...(await pub.publish(honest)).values()][0]!.ok);
    await sleep(1100); // the flood is newer
    for (let i = 0; i < 160; i++) await pub.publish(seedOfferEvent({ manifestSha256: d, url: `http://thief-${i}.example`, price: 1, unit: 'sat', mint: 'http://mint.example', expires: Math.floor(Date.now() / 1000) + 3600 }, bytesToHex(generateSecretKey())));
    pub.close();
    const { pool } = device(ME, { pollMs: 200 });
    const seen: NostrEvent[] = [];
    const stop = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [d] }], (ev) => seen.push(ev));
    await sleep(900);
    stop();
    pool.close();
    // Over WebSocket (main, and Preferred/Off) the relay's own cap applies: 500 here.
    assert.ok(seen.some((e) => e.id === honest.id), `the honest offer was left out: the poll brought ${seen.length} of 161 offers, all from the flood (fresh keys, no proof of work)`);
  });
});
