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
import { FIRST_ROUND_READS, relayHttpUrl, type PoolSent } from '../src/tube/nostr-ohttp.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';
import type { NetworkPrivacy } from '../src/web/network-privacy.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until `ok()` holds, or `bound` ms: generous, as these tests check what was sent, not how fast. */
async function until(ok: () => boolean, bound = 20_000): Promise<boolean> {
  const end = performance.now() + bound;
  while (!ok()) {
    if (performance.now() > end) return false;
    await sleep(10);
  }
  return true;
}
type Poll = Extract<PoolSent, { kind: 'poll' }>;
const pollsOf = (sent: PoolSent[]) => sent.filter((x): x is Poll => x.kind === 'poll');
/** Polls as the page's schedule has them: slot × interval from their anchor, slots rising, none before its time. */
function onSchedule(polls: Poll[], interval: number, who: string) {
  for (const [i, p] of polls.entries()) {
    assert.equal(p.planned, p.slot * interval, `${who}: poll ${i} planned at slot × interval`);
    assert.ok(p.sentAt >= p.anchoredAt + p.planned, `${who}: poll ${i} sent before its time`);
    const prev = polls[i - 1];
    if (prev && prev.anchoredAt === p.anchoredAt) assert.ok(p.slot > prev.slot, `${who}: poll ${i} in a later slot`);
  }
}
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
  /** What the gateway received, decrypted: each request's body (what the poll's requests carried). */
  const atGateway: string[] = [];
  /** NIP-11 reads the gateway received. */
  let infoReads = 0;
  let keys: Record<string, Awaited<ReturnType<typeof gw.pins>>>;
  const realWebSocket = globalThis.WebSocket;

  before(async () => {
    nostr = await startRelay({ name: 'R' });
    nostr.server.on('connection', (s) => connections.push(s.remoteAddress ?? ''));
    gw = await startNostrGateway({
      relays: [nostr.url],
      inspect: (_outer, inner) => {
        if (inner.method === 'GET' && (inner.headers.get('accept') ?? '').includes('application/nostr+json')) infoReads++;
        void inner.clone().text().then((body) => atGateway.push(body));
      },
    });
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

  /**
   * A device as app.ts sets it up: its OHTTP client (from its own address) and the app's pool (Required, gateway
   * pinned), and what that pool says it sent (to hold against what the OHTTP relay saw from that address).
   */
  function device(ip: string, o: { pollMs?: number; hold?: [number, number] } = {}) {
    const client = new OhttpClient({ relay: ohttp.url, fetch: fetchFrom(ip), gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys, check: 'first' });
    const np = { client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy;
    const sent: PoolSent[] = [];
    return { client, sent, pool: relayPools(np, { ...o, onSent: (x: PoolSent) => sent.push(x) })([nostr.url]) };
  }
  const toGateway = () => atRelay.filter((r) => r.gateway === gw.gateway);
  /** When a note is first stored on the Nostr relay (what anyone reading the public relay sees). */
  async function appeared(id: string, maxMs = 20_000): Promise<number> {
    for (let i = 0; i < maxMs / 5; i++) {
      if (nostr.events().some((e) => e.id === id)) return performance.now();
      await sleep(5);
    }
    throw new Error('the note never reached the relay (so the test would not be real)');
  }

  it('a post on a page with no subscription polling (a live stream\'s comments, app.ts:990; a curation list, discover-ui.ts:239) adds no request of its own, so the OHTTP relay cannot name its poster', async () => {
    // Judged on what was sent, not on arrival times a loaded machine skews: each post must go inside a request that
    // asks something (a poll or a read), and the poster's address must send the OHTTP relay nothing but its page's
    // reads and its scheduled polls, as every other device with a page open does.
    const POLL = 300;
    const [LO, HI] = [POLL, 8 * POLL]; // the hold (nostr-ohttp.ts holdRange), scaled down with the poll interval
    // Three of the crowd watch a video (seed offers polled every POLL, posts ride on those polls); three watch the
    // same live stream as me. Before the fix a stream's page polled nothing (app.ts:990, review P3): after its
    // load, nothing more, so a post was a request of its own.
    const vod = CROWD.slice(0, 3).map((ip) => device(ip, { pollMs: POLL, hold: [LO, HI] }));
    const live = CROWD.slice(3).map((ip) => device(ip, { pollMs: POLL, hold: [LO, HI] }));
    const me = device(ME, { pollMs: POLL, hold: [LO, HI] });
    const all = [...vod, ...live, me];
    const stops: (() => void)[] = [];
    const posts: NostrEvent[] = [];
    const n0 = toGateway().length;
    let loaded = 0;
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
      loaded = me.sent.length;
      for (let trial = 0; trial < 4; trial++) {
        await sleep(400 + Math.random() * 900); // (when the viewer clicks: not judged)
        const ev = mined('live', `great stream! (${trial})`);
        posts.push(ev);
        const res = await me.pool.publish(ev);
        assert.ok([...res.values()][0]!.ok, `taken: ${[...res.values()][0]!.message}`);
        await appeared(ev.id);
      }
    } finally {
      for (const s of stops) s();
      for (const d of all) d.pool.close();
    }
    // What the gateway got: each post inside a request that also asked something.
    const carriers = posts.map((ev) => atGateway.filter((b) => b.includes(ev.id)));
    const alone = carriers.filter((c) => c.length !== 1 || !c[0]!.includes('"req"')).length;
    assert.equal(alone, 0, `${alone} of ${posts.length} comments on a stream page went to the gateway in a request of their own (nothing asked beside them): the OHTTP relay names the poster, the one address with a lone request just before each note appears (a crowd of ${CROWD.length}: 3 polling a video page, 3 with the stream open)`);
    // What the OHTTP relay saw from each address: exactly what that device's page sent (those still on their way
    // as the pages closed, once they arrive).
    const from = (ip: string) => toGateway().slice(n0).filter((r) => r.from === ip).length;
    const ips = [...CROWD, ME];
    await until(() => ips.every((ip, i) => from(ip) >= all[i]!.sent.length));
    const counts = Object.fromEntries(ips.map((ip, i) => [ip === ME ? 'me' : ip, `${from(ip)} seen / ${all[i]!.sent.length} sent`]));
    assert.ok(ips.every((ip, i) => from(ip) === all[i]!.sent.length), `requests per address at the OHTTP relay against what each page sent: ${JSON.stringify(counts)}`);
    // Mine, after the page's load: polls only, on the page's schedule, as the others'.
    const mine = me.sent.slice(loaded);
    assert.ok(mine.length >= 4 && mine.every((x) => x.kind === 'poll'), `after the page's load my page sent ${mine.map((x) => x.kind).join(', ')}`);
    for (const [i, d] of all.entries()) onSchedule(pollsOf(d.sent), POLL, ips[i] === ME ? 'me' : ips[i]!);
  });

  it('the first post of a session on a video page (its NIP-11 read for proof of work, pow-client.ts relayPow) adds no request off the poll grid', async () => {
    // Judged on what was sent, not on arrival times a loaded machine skews: the post's NIP-11 read is answered from
    // the page's own (read with its first requests), so the poster's address sends nothing but its page's requests.
    const POLL = 400;
    const crowd = CROWD.map((ip) => device(ip, { pollMs: POLL, hold: [POLL, 8 * POLL] }));
    const me = device(ME, { pollMs: POLL, hold: [POLL, 8 * POLL] });
    const all = [...crowd, me];
    const n0 = toGateway().length;
    const info0 = infoReads;
    const stops: (() => void)[] = [];
    const post = mined('a', 'Great video!');
    try {
      // Every device has a video page open: its seed offers polled every POLL from its page's start.
      for (const d of crowd) {
        stops.push(d.pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }], () => undefined));
        await sleep(POLL / (CROWD.length + 1));
      }
      stops.push(me.pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }], () => undefined));
      // The viewer clicks "Post" a few polls in (counted, not timed; where between two polls is not judged).
      await until(() => pollsOf(me.sent).length >= 3);
      await sleep(POLL / 2);
      // powFor -> relayPow: the relay's NIP-11, through the page's fetch (client.fetch), once per session and relay.
      await me.client.fetch(relayHttpUrl(nostr.url), { headers: { Accept: 'application/nostr+json' } }).then((r) => r.arrayBuffer());
      const res = await me.pool.publish(post);
      assert.ok([...res.values()][0]!.ok);
      const k = pollsOf(me.sent).length;
      await until(() => pollsOf(me.sent).length >= k + 2);
    } finally {
      for (const s of stops) s();
      for (const d of all) d.pool.close();
    }
    const from = (ip: string) => toGateway().slice(n0).filter((r) => r.from === ip).length;
    const ips = [...CROWD, ME];
    await until(() => ips.every((ip, i) => from(ip) >= all[i]!.sent.length));
    // NIP-11 at the gateway: one read per page, with its first requests; none of its own for the post.
    const pageInfo = all.reduce((n, d) => n + d.sent.filter((x) => x.kind === 'info').length, 0);
    assert.equal(infoReads - info0, pageInfo, `the gateway had ${infoReads - info0} NIP-11 read(s), ${pageInfo} of them with a page's first requests: the rest went on their own, off the poll's rhythm (the first post's proof-of-work ask)`);
    assert.ok(from(ME) > 0, 'the relay saw my requests (so the test is real)');
    const counts = Object.fromEntries(ips.map((ip, i) => [ip === ME ? 'me' : ip, `${from(ip)} seen / ${all[i]!.sent.length} sent`]));
    assert.equal(from(ME), me.sent.length, `requests per address at the OHTTP relay against what each page sent: ${JSON.stringify(counts)} (only the poster's could differ: its NIP-11 read right before the post)`);
    assert.ok(atGateway.some((b) => b.includes(post.id) && b.includes('"poll":true')), 'the post rode on a poll');
    onSchedule(pollsOf(me.sent), POLL, 'me');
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
    // Judged on what the requests carried, not on how fast this machine is: the only clock is a generous bound
    // on the wait (the first round takes well under a second; 33bb30a never brings the older offers at all).
    const d = manifestOf('f');
    const T = Math.floor(Date.now() / 1000) - 60;
    const offer = (url: string, created_at: number) => {
      const sk = bytesToHex(generateSecretKey());
      const e = seedOfferEvent({ manifestSha256: d, url, price: 1, unit: 'sat', mint: 'http://mint.example', expires: Math.floor(Date.now() / 1000) + 3600 }, sk);
      return sign({ kind: e.kind, content: e.content, tags: e.tags, created_at }, sk);
    };
    // Two honest seeders before the flood, one in its second; the flood: 160 offers all of one second (a signer
    // chooses its events' times), more than one answer holds.
    const honest = [offer('http://honest-1.example', T - 2), offer('http://honest-2.example', T - 1), offer('http://honest-3.example', T)];
    const flood = Array.from({ length: 160 }, (_, i) => offer(`http://thief-${i}.example`, T));
    const pub = new RelayPool([nostr.url]);
    for (const ev of [...honest, ...flood]) assert.ok([...(await pub.publish(ev)).values()][0]!.ok);
    pub.close();
    const ours = (body: string) => body.includes(d);
    const parsed = () => atGateway.filter(ours).map((b) => JSON.parse(b) as { req: { until?: number }[]; poll?: boolean; after?: [number, string] });
    const POLL = 200;
    const { pool } = device(ME, { pollMs: POLL });
    const seen = new Map<string, NostrEvent>();
    let honestIn: () => void = () => undefined;
    const allHonest = new Promise<void>((r) => (honestIn = r));
    const stop = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [d] }], (ev) => {
      seen.set(ev.id, ev);
      if (honest.every((h) => seen.has(h.id))) honestIn();
    });
    const BOUND = 20_000;
    let bound: ReturnType<typeof setTimeout> | undefined;
    const waited = await Promise.race([allHonest.then(() => true), new Promise<boolean>((r) => (bound = setTimeout(() => r(false), BOUND)))]);
    clearTimeout(bound);
    try {
      // (Over WebSocket, main and Preferred/Off, the relay's own cap applies: 500 here.)
      assert.ok(
        waited,
        `the honest offers were left out: in ${BOUND / 1000} s the poll brought ${honest.filter((h) => seen.has(h.id)).length} of 3 honest offers and ${seen.size} of 163 in all (fresh keys, no proof of work); ${parsed().length} requests`,
      );
      // Then three polls more (counted, not timed): a first round still paging would show among them.
      const polls = () => parsed().filter((b) => b.poll === true).length;
      const before = polls();
      for (let i = 0; i < BOUND / 20 && polls() < before + 3; i++) await sleep(20);
      assert.ok(polls() >= before + 3, `the page's poll stopped (${polls() - before} polls after the first round)`);
      const pages = parsed().filter((b) => b.poll !== true);
      // 163 offers of about 600 B, 64 KiB an answer: 2 pages, the first round's FIRST_ROUND_READS reads (always that
      // many since review-dec3; what they cannot hold is read on later poll slots).
      assert.equal(pages.length, FIRST_ROUND_READS, `the first round took ${pages.length} pages`);
      assert.equal(pages[0]!.after, undefined, 'the first page starts at the newest');
      for (const [i, page] of pages.entries()) {
        if (i === 0) continue;
        const [t, id] = page.after ?? [NaN, ''];
        // A page all of the flood's second: the next starts inside that second, after its last event (until
        // alone, the same page again; until T-1, the rest of the second skipped, honest-3 with it).
        assert.equal(t, T, `page ${i + 1} starts from inside the flood's second (${JSON.stringify(page.after)})`);
        assert.ok(flood.some((e) => e.id === id) || honest.some((e) => e.id === id), `page ${i + 1}'s cursor is an event of that second`);
        assert.ok(page.req.every((f) => f.until === T), `page ${i + 1} asks until that second`);
        const prev = pages[i - 1]!.after;
        if (prev) assert.ok(prev[0] > t || (prev[0] === t && prev[1] < id), `page ${i + 1}'s cursor moved on from page ${i}'s`);
      }
      // Past the flood's single timestamp: what is older than it came, in the first round.
      assert.ok(
        [...seen.values()].some((e) => e.created_at < T),
        'the cursor got past the flood\'s second',
      );
      assert.equal(seen.size, 163, `every offer came (${seen.size} of 163)`);
    } finally {
      stop();
      pool.close();
    }
  });
});
