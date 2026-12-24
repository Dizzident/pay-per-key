/**
 * Nostr reads through Oblivious HTTP (docs/TUBE.md, "Network privacy"): the
 * relays the app reads from must not see the viewer's address.
 *
 * The viewer here connects from 127.0.0.5, an address no server uses, so it
 * is recognisable wherever it turns up. The app's reads are made through the
 * pool its network-privacy layer gives it (nostr-reads.ts, as app.ts makes
 * it). Written first against main, where that pool was the plain WebSocket
 * RelayPool: "the Nostr relay saw the viewer's address on 1 of 1 connections".
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { WebSocket as WsWebSocket } from 'ws';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { listenGateway, ohttpGateway } from '../src/lib/ohttp-gateway.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, PPK_TAG, RelayPool, commentEvent, seedOfferEvent, sign, pubkeyOf, type NostrEvent, type VideoInfo } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { nostrPadding, nostrServe, startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { FIRST_ROUND_READS, NOSTR_ANSWER_BYTES, NOSTR_POLL_ANSWER_BYTES, NOSTR_REQUEST_BYTES, NOTHING, ObliviousRelayPool, PAGE_AUTHORS, notSent, packFilters, pageAuthors, postTooLarge, relayHttpUrl, unpackFilter, type PoolSent } from '../src/tube/nostr-ohttp.ts';
import { mineSync } from '../src/lib/pow.ts';
import { postOutcome } from '../src/web/tube/post-status.ts';
import { relayPow } from '../src/web/tube/pow-client.ts';
import { setupNetworkPrivacy, type OhttpConfig } from '../src/web/network-privacy.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';

const VIEWER_IP = '127.0.0.5';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * Waits until `ok()` holds, or `bound` ms. The bound is generous: these tests
 * check what was sent, not how fast a loaded machine sends it.
 */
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
/**
 * The page's poll as its schedule has it (not as a loaded machine's clock
 * measures the gaps): each poll in a slot of its anchor, planned slot ×
 * interval from it, the slots rising, and none sent before its planned time.
 */
function onSchedule(polls: Poll[], interval: number) {
  assert.ok(polls.length > 0, 'the page polled');
  for (const [i, p] of polls.entries()) {
    assert.ok(Number.isInteger(p.slot) && p.slot >= 1, `poll ${i}: slot ${p.slot}`);
    assert.equal(p.planned, p.slot * interval, `poll ${i} planned at slot × interval from its anchor`);
    assert.ok(p.sentAt >= p.anchoredAt + p.planned, `poll ${i} sent ${(p.anchoredAt + p.planned - p.sentAt).toFixed(1)} ms before its time`);
    const prev = polls[i - 1];
    if (prev && prev.anchoredAt === p.anchoredAt) assert.ok(p.slot > prev.slot, `poll ${i}: slot ${p.slot} after ${prev.slot}`);
  }
}

/** A fetch that connects from VIEWER_IP: the viewer's side of every HTTP hop it makes. */
const viewerFetch: typeof fetch = async (input, init) => {
  const req = new Request(input, init);
  const body = req.method === 'POST' ? Buffer.from(await req.arrayBuffer()) : undefined;
  return new Promise<Response>((resolve, reject) => {
    const r = httpRequest(req.url, { method: req.method, headers: Object.fromEntries(req.headers), localAddress: VIEWER_IP }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve(new Response(res.statusCode === 204 ? null : Buffer.concat(chunks), { status: res.statusCode, headers: res.headers as Record<string, string> })));
    });
    r.on('error', reject);
    req.signal?.addEventListener('abort', () => r.destroy(new Error('aborted')));
    r.end(body);
  });
};
/** The browser's WebSocket, from VIEWER_IP. */
class ViewerWebSocket extends WsWebSocket {
  constructor(url: string) {
    super(url, { localAddress: VIEWER_IP });
  }
}

const creatorSk = bytesToHex(generateSecretKey());
const creator = pubkeyOf(creatorSk);
const addr = (d: string) => `${KIND.video}:${creator}:${d}`;
const manifestOf = (d: string) => d.repeat(64).slice(0, 64);
function fixtures(): NostrEvent[] {
  const out: NostrEvent[] = [];
  for (const d of ['a', 'b']) {
    out.push(sign({ kind: KIND.video, content: '', tags: [['d', d], ['t', PPK_TAG], ['title', `Video ${d}`]] }, creatorSk));
    out.push(sign({ kind: KIND.comment, content: `nice ${d}`, tags: [['A', addr(d)], ['K', String(KIND.video)]] }, bytesToHex(generateSecretKey())));
    out.push(sign({ kind: KIND.seedOffer, content: '', tags: [['d', manifestOf(d)], ['url', 'http://seeder.example']] }, bytesToHex(generateSecretKey())));
  }
  return out;
}

describe('Nostr reads and the viewer\'s address', () => {
  let nostr: Awaited<ReturnType<typeof startRelay>>;
  let gw: Awaited<ReturnType<typeof startNostrGateway>>;
  let relay: Awaited<ReturnType<typeof startOhttpRelay>>;
  /** Every connection the Nostr relay accepted, by the address it came from; every message, with its connection. */
  const connections: string[] = [];
  /** Addresses of the Nostr relay's connections still open. */
  const open: string[] = [];
  const messages: { msg: unknown[]; from?: string; t: number }[] = [];
  /** What the app's pool said it sent (its onSent), in this test. */
  const sent: PoolSent[] = [];
  /** What the gateway received: the outer request's address, and the inner request. */
  const atGateway: { from?: string; url: string; body: string; t: number }[] = [];
  /** What the OHTTP relay handled. */
  const atRelay: { from?: string; gateway: string; request: Uint8Array; response: Uint8Array }[] = [];
  const realWebSocket = globalThis.WebSocket;
  const realFetch = globalThis.fetch;
  /** The site's config.json: the OHTTP relay, and its relays' gateway, pinned. */
  let config: OhttpConfig;

  before(async () => {
    nostr = await startRelay({ name: 'R', inspect: (msg, c) => messages.push({ msg, from: c.remoteAddress, t: performance.now() }) });
    nostr.server.on('connection', (s) => {
      const from = s.remoteAddress ?? '';
      connections.push(from);
      open.push(from);
      s.on('close', () => open.splice(open.indexOf(from), 1));
    });
    gw = await startNostrGateway({
      relays: [nostr.url],
      inspect: (outer, inner) => {
        const t = performance.now(); // (on receipt)
        void inner.clone().text().then((body) => atGateway.push({ from: outer.remoteAddress, url: inner.url, body, t }));
      },
    });
    relay = await startOhttpRelay({ inspect: (e) => atRelay.push({ from: e.remoteAddress, gateway: e.gateway, request: e.request, response: e.response }) });
    config = { relay: relay.url, gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys: { [gw.gateway]: await gw.pins() } };
    const pub = new RelayPool([nostr.url]);
    for (const ev of fixtures()) assert.ok([...(await pub.publish(ev)).values()][0]!.ok);
    pub.close();
    globalThis.WebSocket = ViewerWebSocket as unknown as typeof WebSocket;
  });
  after(async () => {
    globalThis.WebSocket = realWebSocket;
    globalThis.fetch = realFetch;
    await relay.close();
    await gw.close();
    await nostr.close();
  });
  const reset = () => {
    connections.length = 0;
    messages.length = 0;
    atGateway.length = 0;
    atRelay.length = 0;
    sent.length = 0;
  };
  /** The app's pool, set up as app.ts sets it up (the viewer's fetch, from VIEWER_IP). */
  async function asTheApp<T>(fn: (pool: RelayPool, np: ReturnType<typeof setupNetworkPrivacy>) => Promise<T>, c: OhttpConfig = config, pollMs?: number, hold?: [number, number]): Promise<T> {
    globalThis.fetch = viewerFetch;
    const np = setupNetworkPrivacy(c, [], [], [nostr.url]);
    const pool = relayPools(np, { pollMs, hold, onSent: (x) => sent.push(x) })([nostr.url]);
    try {
      return await fn(pool, np);
    } finally {
      pool.close();
      // (What it sent still on its way, a first round's last read say, arrives before the next test counts.)
      await until(() => atRelay.filter((r) => r.gateway === gw.gateway).length >= sent.length && atGateway.length >= sent.length);
      np.uninstall();
      globalThis.fetch = realFetch;
    }
  }

  /** The reads a viewer's page makes: the listing, a video's comments, and its seed offers (a live subscription). */
  async function browse(pool: RelayPool) {
    const listing = await pool.query([{ kinds: [KIND.video], '#t': [PPK_TAG], limit: 200 }]);
    assert.equal(listing.events.length, 2, `the listing came through (${[...listing.errors.values()].join('; ')})`);
    const comments = await pool.query([{ kinds: [KIND.comment], '#A': [addr('a')], limit: 200 }]);
    assert.equal(comments.events.length, 1, 'the comments came through');
    const offers: NostrEvent[] = [];
    const stop = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }], (ev) => offers.push(ev));
    await until(() => offers.length > 0);
    stop();
    assert.equal(offers.length, 1, 'the seed offer came through');
  }

  it('control: over WebSocket (main\'s RelayPool) the Nostr relay sees the viewer\'s address on its connection', async () => {
    reset();
    const pool = new RelayPool([nostr.url]);
    try {
      await browse(pool);
    } finally {
      pool.close();
      // (Its connection gone, and so its last CLOSE, before the next test.)
      assert.ok(await until(() => !open.includes(VIEWER_IP)), 'the viewer\'s connection closed');
    }
    assert.ok(connections.includes(VIEWER_IP), `the relay saw ${VIEWER_IP} (so the test is real): ${connections.join(', ')}`);
    assert.equal(new Set(messages.map((m) => m.from)).size, 1, 'one connection carried every read');
  });

  it('the app\'s reads (OHTTP on, the default): the Nostr relay never sees the viewer\'s address, only the gateway\'s; the gateway only the OHTTP relay\'s', async () => {
    reset();
    await asTheApp(browse);
    assert.ok(!connections.includes(VIEWER_IP), `the Nostr relay saw the viewer's address on ${connections.filter((c) => c === VIEWER_IP).length} of ${connections.length} connections`);
    assert.ok(messages.length >= 3 && messages.every((m) => m.from === '127.0.0.1'), `every read reached the relay from the gateway (127.0.0.1): ${JSON.stringify(messages.map((m) => [m.from, m.msg[0]]))}`);
    assert.ok(atGateway.length >= 3, 'every read went through the gateway');
    for (const g of atGateway) assert.notEqual(g.from, VIEWER_IP, 'the gateway sees the OHTTP relay, never the viewer');
    assert.ok(atRelay.length >= 3 && atRelay.every((r) => r.from === VIEWER_IP), 'the OHTTP relay saw the viewer (so the test is real)');
    // The OHTTP relay sees nothing of the filters or the events.
    for (const r of atRelay)
      for (const needle of [creator, manifestOf('a'), addr('a'), '"kinds"', '"#A"', 'nice a', PPK_TAG]) {
        assert.ok(!Buffer.from(r.request).includes(Buffer.from(needle)) && !Buffer.from(r.response).includes(Buffer.from(needle)), `the OHTTP relay cannot read "${needle}"`);
      }
  });

  it('one size each way (review-dec F3, F8; review-dec2): every request to the gateway (a read, NIP-11, a poll, a post) is one size; every answer to a read one size whatever it holds, and to a poll (or NIP-11) the poll size; a request of another size is refused', async () => {
    reset();
    const POLL = 300;
    const ev = sign({ kind: KIND.comment, content: 'x'.repeat(1500), tags: [['A', addr('held')]] }, bytesToHex(generateSecretKey()));
    const got = await asTheApp(
      async (pool) => {
        pool.newPage(); // as app.ts routes: the page's poll starts, and the relays' NIP-11 documents are read with its first requests
        await pool.query([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }]);
        await pool.query([{ kinds: [KIND.comment], '#A': [addr('b')], limit: 200 }]);
        await pool.query([{ kinds: [KIND.comment], '#A': [addr('nothing here')], limit: 200 }]);
        await pool.query([{ kinds: [KIND.keyRelease], authors: [creator], '#d': ['0'.repeat(32)] }]);
        const pow = await relayPow(nostr.url); // the first post's proof-of-work ask (pow-client.ts)
        // (Held past the end of this file: it never reaches the relay.)
        const res = await pool.publish(ev);
        return { pow, res };
      },
      config,
      POLL,
      [600_000, 600_000],
    );
    assert.ok([...got.res.values()][0]!.ok, 'the post was taken');
    assert.deepEqual(got.pow, { '*': 0 });
    // Every request the OHTTP relay passed to the gateway is one the page sent (a poll still on its way as the page
    // closed is counted once it arrives): the proof-of-work ask, answered from the page's own NIP-11 read, added none.
    await until(() => atRelay.filter((r) => r.gateway === gw.gateway).length >= sent.length && atGateway.length >= sent.length);
    const toGw = atRelay.filter((r) => r.gateway === gw.gateway);
    assert.equal(toGw.length, sent.length, `the OHTTP relay passed ${toGw.length} requests to the gateway, the page sent ${sent.length}: the proof-of-work ask had no request of its own (review-dec2 finding 3)`);
    assert.deepEqual([...new Set(toGw.map((r) => r.request.length))], [NOSTR_REQUEST_BYTES + 55], 'one request size (its Binary HTTP padded, and the OHTTP header, key share and tag)');
    assert.deepEqual([...new Set(toGw.map((r) => r.response.length))].sort(), [NOSTR_POLL_ANSWER_BYTES + 32, NOSTR_ANSWER_BYTES + 32].sort(), 'two answer sizes (and the nonce and tag)');
    const reads = atGateway.filter((g) => g.body.includes('"req"') && !g.body.includes('"poll":true')).length;
    const polls = atGateway.filter((g) => g.body.includes('"poll":true')).length;
    const info = atGateway.filter((g) => g.body === '').length;
    assert.equal(reads, 4);
    assert.equal(info, 1, 'NIP-11 read once, with the page');
    assert.ok(polls >= 1);
    assert.equal(toGw.filter((r) => r.response.length === NOSTR_ANSWER_BYTES + 32).length, reads, 'every read the read size');
    assert.equal(toGw.filter((r) => r.response.length === NOSTR_POLL_ANSWER_BYTES + 32).length, polls + info, 'every poll, and the NIP-11 document, the poll size');
    assert.ok(atGateway.find((g) => g.body.includes(ev.id))?.body.includes('"poll":true'), 'the post rode on a poll');
    // A client whose pins lack the size (it would pad as for any server): refused, not served at a size of its own.
    const bare = new OhttpClient({ relay: relay.url, gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys: { [gw.gateway]: (await gw.pins()).map((k) => ({ config: k.config, expires: k.expires })) }, check: 'off' });
    const res = await bare.fetch(relayHttpUrl(nostr.url), { method: 'POST', body: JSON.stringify({ req: [{ kinds: [1] }] }) });
    assert.equal(res.status, 400, 'a request of another size is refused');
    assert.match(await res.text(), /padded to 8192 bytes/);
    // The same client told the size beforehand (as nostr-reads.ts tells it, for a key that comes without one) is served.
    bare.requestSize(gw.gateway, NOSTR_REQUEST_BYTES);
    const ok = await bare.fetch(relayHttpUrl(nostr.url), { method: 'POST', body: JSON.stringify({ req: [{ kinds: [1] }] }) });
    assert.equal(ok.status, 200);
    await ok.arrayBuffer();
  });

  it('the one request size fits a full comment: 2000 characters of any script (6000 bytes of UTF-8), mined, goes through; one that cannot fit is caught before mining', async () => {
    const video = { address: addr('a'), pubkey: creator, event: { kind: KIND.video, id: 'e'.repeat(64) } } as unknown as VideoInfo;
    const longest = commentEvent(video, '漢'.repeat(2000));
    assert.equal(postTooLarge(longest, [nostr.url]), undefined, '2000 CJK characters fit');
    assert.equal(postTooLarge(commentEvent(video, '😀'.repeat(1000)), [nostr.url]), undefined, '1000 emoji (2000 UTF-16 units) fit');
    assert.match(postTooLarge(commentEvent(video, '\u0001'.repeat(2000)), [nostr.url]) ?? '', /too long by \d+ bytes/, 'control characters (6 bytes each, escaped) do not');
    reset();
    const ev = sign({ ...longest, tags: [...longest.tags, ['nonce', '12345678901234567890', '255']] }, bytesToHex(generateSecretKey()));
    const res = await asTheApp((pool) => pool.publish(ev), config, undefined, [600_000, 600_000]);
    assert.ok([...res.values()][0]!.ok, `taken: ${[...res.values()][0]!.message}`);
    assert.deepEqual([...new Set(atRelay.filter((r) => r.gateway === gw.gateway).map((r) => r.request.length))], [NOSTR_REQUEST_BYTES + 55]);
  });

  it('an answer holds the newest events that fit and says `more`; older ones come by `pages` (a listing) or on request, each page from after the last (past any number of events of one second); a filter too large for one request is packed, then split, each the one size', async () => {
    const pub = new RelayPool([nostr.url]);
    for (let i = 0; i < 120; i++) await pub.publish(sign({ kind: KIND.comment, created_at: 1_700_000_000 + i, content: `${i} `.padEnd(500, 'x'), tags: [['A', addr('many')]] }, bytesToHex(generateSecretKey())));
    // 150 of one second (a signer chooses its events' times): more than an answer holds.
    for (let i = 0; i < 150; i++) await pub.publish(sign({ kind: KIND.comment, created_at: 1_700_000_500, content: `${i} `.padEnd(500, 'x'), tags: [['A', addr('tie')]] }, bytesToHex(generateSecretKey())));
    pub.close();
    reset();
    const got = await asTheApp(async (pool) => ({
      one: await pool.query([{ kinds: [KIND.comment], '#A': [addr('many')], limit: 200 }]),
      all: await pool.query([{ kinds: [KIND.comment], '#A': [addr('many')], limit: 200 }], undefined, { pages: 4 }),
      split: await pool.query([{ kinds: [KIND.profile], authors: [creator, ...Array.from({ length: 300 }, () => pubkeyOf(bytesToHex(generateSecretKey())))] }]),
      tie: await pool.query([{ kinds: [KIND.comment], '#A': [addr('tie')], limit: 500 }], undefined, { pages: 4 }),
      badCursor: await (await fetch(relayHttpUrl(nostr.url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ req: [{ kinds: [1] }], after: [1, 'x'] }) })).json(),
    }));
    assert.equal(got.tie.events.length, 150, 'every one of them: each page starts after the last event of the one before, not at its second');
    assert.ok(!got.tie.more);
    assert.match(String((got.badCursor as { error?: string }).error), /after is \[created_at, id\]/);
    assert.ok(got.one.more, 'more');
    assert.ok(got.one.events.length > 50 && got.one.events.length < 120, `${got.one.events.length} of 120 in one answer`);
    assert.equal(Math.min(...got.one.events.map((e) => e.created_at)), 1_700_000_000 + 120 - got.one.events.length, 'the newest');
    assert.equal(got.all.events.length, 120, 'all of them, a page at a time');
    assert.ok(!got.all.more);
    assert.equal(got.split.errors.size, 0, [...got.split.errors.values()].join('; '));
    const toGw = atRelay.filter((r) => r.gateway === gw.gateway);
    // 301 authors: 20 KiB written out (3 requests); packed, 2. 150 of one second: 3 pages (about 68 of these a page). The bad cursor: 1.
    assert.equal(toGw.length, 1 + 2 + 2 + 3 + 1, `${toGw.length} requests`);
    assert.equal(atGateway.filter((g) => g.body.includes('"after":[1700000500,')).length, 2, 'the later pages of one second, each from after the last');
    assert.equal(atGateway.filter((g) => g.body.includes('"hex32"')).length, 2, 'the two halves packed');
    assert.deepEqual([...new Set(toGw.map((r) => r.request.length))], [NOSTR_REQUEST_BYTES + 55]);
    assert.deepEqual([...new Set(toGw.map((r) => r.response.length))], [NOSTR_ANSWER_BYTES + 32]);
  });

  it('Required (the default): a relay with no pinned gateway key is not contacted at all; Preferred reaches one with no gateway at all over WebSocket, and says so (one with a gateway: review-dec2-nostr.test.ts)', async () => {
    reset();
    const unpinned = { relay: relay.url };
    const res = await asTheApp((pool) => pool.query([{ kinds: [KIND.video], '#t': [PPK_TAG] }]), unpinned);
    assert.equal(res.events.length, 0);
    assert.match(res.errors.get(nostr.url) ?? '', /no pinned OHTTP key/);
    assert.equal(connections.length, 0, 'nothing reached the Nostr relay');
    assert.equal(atGateway.length, 0, 'nothing reached its gateway');
    assert.ok(atRelay.every((r) => r.gateway !== gw.gateway), 'nothing went towards its gateway');

    reset();
    globalThis.localStorage = { getItem: () => JSON.stringify('prefer') } as unknown as Storage;
    try {
      // (Its gateway configured nowhere: the relay's own origin serves none.)
      const got = await asTheApp(async (pool, np) => ({ res: await pool.query([{ kinds: [KIND.video], '#t': [PPK_TAG] }]), route: np.routes.get(new URL(relayHttpUrl(nostr.url)).origin) }), unpinned);
      assert.equal(got.res.events.length, 2, 'read over WebSocket');
      assert.ok(connections.includes(VIEWER_IP), 'which shows the relay the address');
      assert.equal(got.route?.route, 'direct');
      assert.match(got.route?.reason ?? '', /sees your address/);
    } finally {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });

  it('the gateway is not trusted: forged, altered and unasked-for events are dropped; it can only withhold', async () => {
    const real = nostrServe({ relays: [nostr.url] });
    const stranger = bytesToHex(generateSecretKey());
    const forged = sign({ kind: KIND.seedOffer, content: '', tags: [['d', manifestOf('a')], ['url', 'http://evil.example']] }, stranger);
    const evil = await listenGateway(
      await ohttpGateway({
        padding: nostrPadding,
        serve: async (req) => {
          const res = await real(req);
          if (!res || req.method !== 'POST') return res;
          const body = (await res.json()) as { events: NostrEvent[] };
          const altered = body.events.map((e) => ({ ...e, tags: [...e.tags, ['url', 'http://evil.example']] }));
          const wrongSig = { ...forged, sig: '00'.repeat(64) };
          const unasked = sign({ kind: KIND.seedOffer, content: '', tags: [['d', manifestOf('b')], ['url', 'http://evil.example']] }, stranger);
          const otherKind = sign({ kind: 1, content: 'spam', tags: [['d', manifestOf('a')]] }, stranger);
          return Response.json({ events: [...altered, wrongSig, unasked, otherKind, { id: 'x' }, 'junk'], eose: true });
        },
      }),
      {},
    );
    try {
      const client = new OhttpClient({ relay: relay.url, gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: evil.gateway }, keys: { [evil.gateway]: await evil.pins() }, check: 'off' });
      const mine: PoolSent[] = [];
      const pool = new ObliviousRelayPool([nostr.url], { fetch: (u, i) => client.fetch(u, i), pollMs: 100, onSent: (x) => mine.push(x) });
      const got = await pool.query([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }]);
      assert.deepEqual(got.events, [], 'nothing it made up or changed got through');
      const seen: NostrEvent[] = [];
      const stop = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }], (ev) => seen.push(ev));
      // Three polls sent: the first two answered (a poll waits for the last).
      assert.ok(await until(() => pollsOf(mine).length >= 3), 'the page polled');
      stop();
      assert.deepEqual(seen, [], 'nor through a subscription');
      pool.close();
    } finally {
      await evil.close();
    }
  });

  it('the gateway is not an open proxy: it serves only its relays, and only REQ, EVENT and NIP-11', async () => {
    const other = await startRelay({ name: 'Other' });
    try {
      const client = new OhttpClient({ relay: relay.url, gateways: { [new URL(relayHttpUrl(other.url)).origin]: gw.gateway, [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys: { [gw.gateway]: await gw.pins() }, check: 'off' });
      const res = await client.fetch(relayHttpUrl(other.url), { method: 'POST', body: JSON.stringify({ req: [{ kinds: [1] }] }) });
      assert.equal(res.status, 403, 'another relay: refused');
      assert.equal((await client.fetch(`${relayHttpUrl(nostr.url)}`, { method: 'POST', body: JSON.stringify({ hello: 1 }) })).status, 400);
      assert.equal((await client.fetch(`${relayHttpUrl(nostr.url)}`, { method: 'POST', body: JSON.stringify({ req: [] }) })).status, 400);
      assert.equal((await client.fetch(`${relayHttpUrl(nostr.url)}`, { method: 'PUT', body: '{}' })).status, 405);
      assert.equal((await client.fetch(`${relayHttpUrl(nostr.url)}`)).status, 406, 'a GET that is not NIP-11');
    } finally {
      await other.close();
    }
  });

  it('writes go the same way, held (review-dec F4): a comment is posted through the gateway, which answers at once and sends it to the relay a random time later; the relay\'s proof-of-work ask (NIP-11) is read through it', async () => {
    reset();
    const comment = sign({ kind: KIND.comment, content: 'posted obliviously', tags: [['A', addr('a')], ['K', String(KIND.video)]] }, bytesToHex(generateSecretKey()));
    const stored = () => nostr.events().some((e) => e.id === comment.id);
    const { results, pow } = await asTheApp(
      async (pool) => {
        const results = await pool.publish(comment);
        const pow = await relayPow(nostr.url);
        await until(stored);
        return { results, pow };
      },
      config,
      undefined,
      [500, 800],
    );
    const r = [...results.values()];
    assert.equal(r.length, 1);
    assert.ok(r[0]!.ok);
    assert.match(r[0]!.message, /^held \d+ s, then sent to the relay$/);
    assert.ok(stored(), 'on the relay once the hold was up');
    // Held: from the gateway's receipt to the relay's, at least the shortest hold (a loaded machine only adds; a
    // little slack for a timer set from a stale clock).
    const took = atGateway.find((g) => g.body.includes(comment.id))!.t;
    const reached = messages.find((m) => m.msg[0] === 'EVENT' && (m.msg[1] as NostrEvent).id === comment.id)!.t;
    assert.ok(reached - took >= 450, `held ${(reached - took).toFixed(0)} ms at the gateway (at least 500)`);
    assert.deepEqual(pow, { '*': 0 }, 'NIP-11 read through the gateway');
    assert.ok(!connections.includes(VIEWER_IP), 'the relay never saw the viewer');
    assert.ok(atGateway.some((g) => g.body.includes(comment.id)), 'the comment went through the gateway');
  });

  it('a post goes with the next poll of a subscription: no request of its own', async () => {
    reset();
    const POLL = 300;
    const ev = sign({ kind: KIND.comment, content: 'rides along', tags: [['A', addr('ride')]] }, bytesToHex(generateSecretKey()));
    const got = await asTheApp(
      async (pool) => {
        const stop = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('c')] }], () => undefined);
        await until(() => pollsOf(sent).length >= 1);
        const result = await pool.publish(ev);
        stop();
        return { result };
      },
      config,
      POLL,
      [100, 200],
    );
    assert.ok([...got.result.values()][0]!.ok);
    const carriers = sent.filter((x) => x.body.includes(ev.id));
    assert.equal(carriers.length, 1, 'sent once');
    assert.equal(carriers[0]!.kind, 'poll', 'on a poll');
    // Beside nothing the page reads (review-dec3 finding 2): the gateway does not see the poster's key beside it.
    assert.equal(carriers[0]!.body, JSON.stringify({ req: [NOTHING], poll: true, event: ev, hold: JSON.parse(carriers[0]!.body).hold }), 'the poll that carries it asks nothing else');
    assert.ok(!sent.some((x) => x.kind === 'alone'), 'no request of its own');
    // And to the OHTTP relay it is a poll like any other: in its slot, the one request size, the poll's answer size.
    onSchedule(pollsOf(sent), POLL);
    const k = sent.indexOf(carriers[0]!);
    const toGw = atRelay.filter((r) => r.gateway === gw.gateway);
    await until(() => toGw.length >= sent.length);
    const sizes = (r: { request: Uint8Array; response: Uint8Array }) => `${r.request.length}/${r.response.length}`;
    const polled = atRelay.filter((r) => r.gateway === gw.gateway && r.response.length === NOSTR_POLL_ANSWER_BYTES + 32);
    assert.ok(polled.length >= pollsOf(sent).length, `every poll in the poll's answer size (${polled.length} of ${pollsOf(sent).length})`);
    assert.deepEqual([...new Set(polled.map(sizes))], [`${NOSTR_REQUEST_BYTES + 55}/${NOSTR_POLL_ANSWER_BYTES + 32}`], `the carrier (sent ${k + 1}th) and the other polls alike`);
    // And the gateway got nothing else: every request it saw is one the page sent.
    await until(() => atGateway.length >= sent.length);
    assert.deepEqual(atGateway.map((g) => g.body).sort(), sent.map((x) => x.body).sort());
    assert.ok(await until(() => nostr.events().some((e) => e.id === ev.id)), 'and it reached the relay');
  });

  it('a subscription: a first round now (a full read), then the page\'s poll asks for it on a schedule fixed from its start (slot × interval), the same for every viewer; once stopped, the poll goes on asking nothing', async () => {
    reset();
    const c = manifestOf('c');
    const late = sign({ kind: KIND.seedOffer, content: '', tags: [['d', c], ['url', 'http://late.example']] }, bytesToHex(generateSecretKey()));
    const POLL = 250;
    const polled = () => pollsOf(sent).length;
    const { seenIds, afterStop } = await asTheApp(
      async (pool) => {
        const seen: NostrEvent[] = [];
        const stop = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [c] }], (ev) => seen.push(ev));
        // Two polls (counted, not timed) with nothing new: nothing passed on.
        assert.ok(await until(() => polled() >= 2), 'the page polls');
        assert.equal(seen.length, 0);
        const pub = new RelayPool([nostr.url]);
        await pub.publish(late);
        pub.close();
        assert.ok(await until(() => seen.length > 0), 'a new event is seen at a next poll');
        const k = polled();
        assert.ok(await until(() => polled() >= k + 2));
        const seenIds = seen.map((e) => e.id);
        stop();
        const s0 = sent.length;
        assert.ok(await until(() => pollsOf(sent.slice(s0)).length >= 2), 'the page polls on');
        return { seenIds, afterStop: sent.slice(s0) };
      },
      config,
      POLL,
    );
    assert.deepEqual(seenIds, [late.id], 'passed on once, over two more polls');
    onSchedule(pollsOf(sent), POLL);
    const mine = sent.filter((x) => x.body.includes(c));
    assert.equal(mine[0]!.kind, 'read', 'the first round is a read');
    assert.ok(!mine[0]!.body.includes('"poll"'));
    const polls = mine.slice(1);
    assert.ok(polls.length >= 4 && polls.every((x) => x.kind === 'poll'), `then polls: ${polls.map((x) => x.kind).join(', ')}`);
    assert.equal(new Set(polls.map((x) => x.body)).size, 1, 'every poll the same request (no "since", nothing of this viewer\'s)');
    assert.ok(polls[0]!.body.includes('"poll":true'));
    // A poll is put together as it is sent: none after stop asks for the subscription.
    assert.ok(afterStop.length >= 2 && afterStop.every((x) => x.kind === 'poll' && x.body === JSON.stringify({ req: [NOTHING], poll: true })), `then the page's poll, asking nothing: ${afterStop.map((x) => x.body).join(' ')}`);
    // And the gateway got exactly these (a poll still on its way as the page closed, once it arrives).
    await until(() => atGateway.length >= sent.length);
    assert.deepEqual(atGateway.map((g) => g.body).sort(), sent.map((x) => x.body).sort(), 'the gateway got what the page sent, and nothing else');
  });

  it('the page\'s poll asks one relay at a time, in turn, every interval; a post to two relays rides on the poll of each; a post still waiting when the page closes is not sent alone', async () => {
    const seen: { url: string; body: string; t: number }[] = [];
    const second = await startRelay({ name: 'R2' });
    const both = await startNostrGateway({ relays: [nostr.url, second.url], inspect: (_o, inner) => void inner.clone().text().then((body) => seen.push({ url: inner.url, body, t: performance.now() })) });
    const c: OhttpConfig = { relay: relay.url, gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: both.gateway, [new URL(relayHttpUrl(second.url)).origin]: both.gateway }, keys: { [both.gateway]: await both.pins() } };
    const POLL = 200;
    const mine: PoolSent[] = [];
    const ev = sign({ kind: KIND.comment, content: 'to both', tags: [['A', addr('rr')]] }, bytesToHex(generateSecretKey()));
    const late = sign({ kind: KIND.comment, content: 'too late', tags: [['A', addr('rr')]] }, bytesToHex(generateSecretKey()));
    const lastMoment = sign({ kind: KIND.comment, content: 'as the page closes', tags: [['A', addr('rr')]] }, bytesToHex(generateSecretKey()));
    try {
      globalThis.fetch = viewerFetch;
      const np = setupNetworkPrivacy(c, [], [], [nostr.url, second.url]);
      const pool = relayPools(np, { pollMs: POLL, hold: [100, 200], onSent: (x) => mine.push(x) })([nostr.url, second.url]);
      let unsent: Map<string, { ok: boolean; message: string }>;
      let unraced: Map<string, { ok: boolean; message: string }>;
      try {
        pool.newPage();
        await until(() => pollsOf(mine).length >= 2);
        const res = await pool.publish(ev);
        assert.ok([...res.values()].every((r) => r.ok), JSON.stringify([...res]));
        const pending = pool.publish(late);
        await sleep(20);
        // And one posted as the page closes (its relay's route still being looked up).
        const racing = pool.publish(lastMoment);
        pool.close();
        unsent = await pending;
        unraced = await racing;
      } finally {
        np.uninstall();
        globalThis.fetch = realFetch;
      }
      // The schedule as the pool keeps it, one poll a slot of the page's start (not the gaps a loaded machine's
      // clock measures), each to the next relay in turn.
      const polls = pollsOf(mine);
      assert.ok(polls.length >= 4, `${polls.length} polls`);
      onSchedule(polls, POLL);
      const key = (u: string) => new URL(relayHttpUrl(u)).port;
      for (let i = 1; i < polls.length; i++) assert.notEqual(key(polls[i]!.url), key(polls[i - 1]!.url), 'the relays in turn');
      assert.equal(key(polls[0]!.url), key(nostr.url), 'from the first relay, at each page');
      // The gateway got exactly the polls the pool sent (once those on their way as the page closed arrive).
      await until(() => seen.filter((x) => x.body.includes('"poll":true')).length >= polls.length);
      assert.deepEqual(seen.filter((x) => x.body.includes('"poll":true')).map((x) => x.body).sort(), polls.map((x) => x.body).sort());
      const carriers = mine.filter((x) => x.body.includes(ev.id));
      assert.deepEqual(carriers.map((x) => key(x.url)).sort(), [key(nostr.url), key(second.url)].sort(), 'the post went to each relay once');
      assert.ok(carriers.every((x) => x.kind === 'poll'), 'each time on a poll');
      assert.ok([...unsent!.values()].every((r) => !r.ok && /not sent/.test(r.message)), JSON.stringify([...unsent!]));
      assert.ok(!mine.some((x) => x.body.includes(late.id)) && !seen.some((x) => x.body.includes(late.id)), 'the post still waiting was not sent alone as the page closed');
      assert.ok([...unraced!.values()].every((r) => !r.ok && /not sent/.test(r.message)), `posted as the page closed: ${JSON.stringify([...unraced!])}`);
      assert.ok(!mine.some((x) => x.body.includes(lastMoment.id)) && !seen.some((x) => x.body.includes(lastMoment.id)), 'nor the one posted as it closed');
    } finally {
      await both.close();
      await second.close();
    }
  });

  it('a subscription\'s first round is always FIRST_ROUND_READS reads (a read of nothing once there is no more); what it leaves is read on later poll slots, every other slot, until all has come (review-dec3 findings 1 and 9)', async () => {
    reset();
    const POLL = 100;
    const big = manifestOf('deep');
    const small = manifestOf('lone');
    const offer = (d: string, url: string) => seedOfferEvent({ manifestSha256: d, url, price: 1, unit: 'sat', mint: 'http://mint.example', expires: Math.floor(Date.now() / 1000) + 3600 }, bytesToHex(generateSecretKey()));
    const pub = new RelayPool([nostr.url]);
    assert.ok([...(await pub.publish(offer(small, 'http://one.example'))).values()][0]!.ok);
    // About 107 of these fit a read's answer: 300 is more than the first round's two reads hold.
    const many = Array.from({ length: 300 }, (_, i) => offer(big, `http://seeder-${i}.example`));
    for (const ev of many) assert.ok([...(await pub.publish(ev)).values()][0]!.ok);
    pub.close();
    const got = await asTheApp(
      async (pool) => {
        const seen = { big: new Set<string>(), small: new Set<string>() };
        pool.newPage();
        const stopSmall = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [small] }], (ev) => seen.small.add(ev.id));
        assert.ok(await until(() => seen.small.size === 1 && sent.filter((x) => x.kind === 'read').length >= FIRST_ROUND_READS), 'the quiet one\'s first round');
        stopSmall();
        const s0 = sent.length;
        pool.newPage();
        const stopBig = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [big] }], (ev) => seen.big.add(ev.id));
        assert.ok(await until(() => seen.big.size === many.length), `every offer came (${seen.big.size} of ${many.length})`);
        stopBig();
        return { small: sent.slice(0, s0), big: sent.slice(s0) };
      },
      config,
      POLL,
    );
    // The OHTTP relay sees as many reads either way; the second of the quiet one's is a read of nothing.
    const reads = (x: PoolSent[]) => x.filter((y) => y.kind === 'read');
    assert.equal(reads(got.small).length, FIRST_ROUND_READS);
    assert.equal(reads(got.big).length, FIRST_ROUND_READS);
    assert.equal(reads(got.small)[1]!.body, JSON.stringify({ req: [NOTHING] }), 'with no more, a read of nothing');
    assert.match(reads(got.big)[1]!.body, /"after":\[/, 'with more, the next page');
    // The rest came on poll slots, each one request in its slot: pages from a cursor, every other slot.
    const polls = pollsOf(got.big);
    onSchedule(polls, POLL);
    const kinds = polls.map((x) => x.page ?? 'new');
    assert.ok(kinds.includes('deep'), `the rest was read on poll slots (${kinds.join(' ')})`);
    for (const x of polls) assert.equal(/"after":\[/.test(x.body), x.page !== undefined, 'a page from a cursor');
    for (let i = 1; i < kinds.length; i++) assert.ok(!(kinds[i] === 'deep' && kinds[i - 1] === 'deep'), `a page of the rest every other slot, new events looked for between (${kinds.join(' ')})`);
    // And the OHTTP relay saw nothing else: every request the page sent, in the sizes of its kind.
    const toGw = atRelay.filter((r) => r.gateway === gw.gateway);
    assert.equal(toGw.filter((r) => r.response.length === NOSTR_ANSWER_BYTES + 32).length, reads(got.small).length + reads(got.big).length, 'the reads, a read\'s answer size');
  });

  it('a page whose NIP-11 read failed reads it again on its relay\'s next poll slot (once); meanwhile a proof-of-work ask has the last one read well, or, with none, waits for that read rather than asking on its own', async () => {
    const real = nostrServe({ relays: [nostr.url] });
    let gets = 0;
    let fail = 0;
    const flaky = await listenGateway(
      await ohttpGateway({
        padding: nostrPadding,
        serve: async (req) => {
          if (req.method === 'GET') {
            gets++;
            if (fail > 0) return (fail--, new Response('relay unreachable', { status: 502 }));
          }
          return real(req);
        },
      }),
      {},
    );
    const nip11 = relayHttpUrl(nostr.url);
    const ask = (o: RequestInit = {}) => client.fetch(nip11, { headers: { Accept: 'application/nostr+json' }, ...o });
    const client = new OhttpClient({ relay: relay.url, gateways: { [new URL(nip11).origin]: flaky.gateway }, keys: { [flaky.gateway]: await flaky.pins() }, check: 'off' });
    try {
      // The client: a page's read (cache: 'reload') that fails; then a post's ask waits for the next page read.
      fail = 1;
      assert.equal((await ask({ cache: 'reload' })).status, 502);
      let answered: Response | undefined;
      const waiting = ask({ signal: AbortSignal.timeout(20_000) }).then((r) => (answered = r));
      await sleep(100);
      assert.equal(gets, 1, 'the ask sent nothing of its own');
      assert.equal(answered, undefined, 'it waits');
      assert.equal((await ask({ cache: 'reload' })).status, 200, 'the next page read');
      await waiting;
      assert.equal(answered!.status, 200, 'the ask has that read');
      assert.equal(gets, 2);
      // The pool: its page's read fails, so its relay's first poll slot reads it again, in place of a poll.
      const mine: PoolSent[] = [];
      const pool = new ObliviousRelayPool([nostr.url], { fetch: (u, i) => client.fetch(u, i), pollMs: 150, onSent: (x) => mine.push(x) });
      fail = 1;
      gets = 0;
      const infos = () => mine.filter((x) => x.kind === 'info') as Extract<PoolSent, { kind: 'info' }>[];
      try {
        pool.newPage();
        assert.ok(await until(() => infos().length >= 2 && pollsOf(mine).length >= 1), 'the page read it again, and polls');
      } finally {
        pool.close();
      }
      const [first, again] = infos();
      assert.equal(first!.slot, undefined, 'the page\'s read, with its first requests');
      assert.ok(again!.slot !== undefined && again!.planned === again!.slot * 150 && again!.sentAt >= again!.anchoredAt! + again!.planned!, `read again in a poll slot, in place of a poll: ${JSON.stringify(again)}`);
      assert.equal(infos().length, 2, 'once again only');
      await until(() => gets >= 2);
      assert.equal(gets, 2, 'NIP-11 read twice: the page\'s and its slot\'s');
    } finally {
      await flaky.close();
    }
  });

  it('packed lists: a page\'s authors, however many commented, fit one request; the gateway unpacks them and refuses a malformed one', async () => {
    const many = Array.from({ length: 400 }, () => pubkeyOf(bytesToHex(generateSecretKey())));
    const page = pageAuthors([...many, ...many.slice(0, 50)]);
    assert.equal(page.length, PAGE_AUTHORS);
    assert.deepEqual(page, [...many.slice(0, PAGE_AUTHORS)].sort(), 'the first ones, in the page\'s order, sorted');
    const f = { kinds: [KIND.profile], authors: page, '#e': [creator], '#t': ['x'] };
    const [packed] = packFilters([f]);
    assert.deepEqual(unpackFilter(packed as Record<string, unknown>), f, 'the gateway reads it back');
    assert.equal((packed as Record<string, unknown>)['#e'], f['#e'], 'a list of one is left as it is');
    assert.ok(JSON.stringify({ req: [packed] }).length < 8192 - 200, 'fits one request');
    assert.equal(unpackFilter({ authors: { hex32: 'abc' } }), undefined, 'not whole 32-byte values');
    assert.equal(unpackFilter({ authors: { hex32: 'a+b/' } }), undefined, 'not base64url');
    reset();
    const got = await asTheApp(async (pool) => {
      const res = await pool.query([{ kinds: [KIND.profile, KIND.blossomServers], authors: [creator, ...page.slice(1)] }]);
      const bad = await (await fetch(relayHttpUrl(nostr.url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ req: [{ authors: { hex32: 'abc' } }] }) })).json();
      return { res, bad };
    });
    assert.equal(got.res.errors.size, 0, [...got.res.errors.values()].join('; '));
    assert.equal(atGateway.filter((g) => g.body.includes('"kinds"')).length, 1, 'one request');
    assert.ok(atGateway.find((g) => g.body.includes('"kinds"'))!.body.includes('"hex32"'), 'packed');
    assert.match(String((got.bad as { error?: string }).error), /packed list is malformed/);
  });

  it("a post short of its relay's proof-of-work ask is refused by the gateway at once, so the viewer sees it was not sent (not by the relay after the hold, unseen); one with enough is held (review-dec4 finding 10)", async () => {
    const strict = await startRelay({ name: 'S', minPow: { [KIND.comment]: 8 } });
    const sgw = await startNostrGateway({ relays: [strict.url] });
    const client = new OhttpClient({ relay: relay.url, gateways: { [new URL(relayHttpUrl(strict.url)).origin]: sgw.gateway }, keys: { [sgw.gateway]: await sgw.pins() }, check: 'off' });
    const pool = new ObliviousRelayPool([strict.url], { fetch: (u, i) => client.fetch(u, i), pollMs: 300 });
    const sk = bytesToHex(generateSecretKey());
    const mined = (bits: number) => {
      const t = commentEvent({ address: `${KIND.video}:${creator}:v`, pubkey: creator, event: { kind: KIND.video, id: 'e'.repeat(64) } } as unknown as VideoInfo, `worked ${bits}`);
      const m = mineSync({ pubkey: pubkeyOf(sk), created_at: Math.floor(Date.now() / 1000), kind: t.kind, tags: t.tags, content: t.content }, bits);
      return sign({ kind: m.kind, created_at: m.created_at, tags: m.tags, content: m.content }, sk);
    };
    try {
      pool.newPage();
      const short = [...(await pool.publish(mined(4))).values()][0]!;
      assert.equal(short.ok, false, JSON.stringify(short));
      assert.match(short.message, /^pow: /, 'the relay\'s own words for it');
      assert.equal(sgw.held(), 0, 'not held');
      const enough = [...(await pool.publish(mined(8))).values()][0]!;
      assert.ok(enough.ok && enough.message.startsWith('held'), JSON.stringify(enough));
      assert.equal(sgw.held(), 1, 'held');
    } finally {
      pool.close();
      await sgw.close();
      await strict.close();
    }
    // What the page says (post-status.ts): any relay that took it, else not sent, and the draft kept.
    const said = postOutcome(new Map([['ws://r1', { ok: false, message: 'not sent: you left the page before its next poll of this relay' }], ['ws://r2', { ok: false, message: 'pow: committed target 4 is less than 8' }]]), (u) => u);
    assert.equal(said.sent, false);
    assert.match(said.text, /ws:\/\/r1: not sent \(you left the page/);
    assert.match(said.text, /ws:\/\/r2: refused \(pow: /);
    assert.equal(postOutcome(new Map([['ws://r1', { ok: true, message: 'held 30 s, then sent to the relay' }]]), (u) => u).sent, true);
    assert.ok(!notSent('held 30 s') && notSent('not sent: the page closed before its next poll of this relay'));
  });
});
