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
import { KIND, PPK_TAG, RelayPool, sign, pubkeyOf, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { nostrPadding, nostrServe, startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { ObliviousRelayPool, RESPONSE_FLOOR, relayHttpUrl } from '../src/tube/nostr-ohttp.ts';
import { relayPow } from '../src/web/tube/pow-client.ts';
import { setupNetworkPrivacy, type OhttpConfig } from '../src/web/network-privacy.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';

const VIEWER_IP = '127.0.0.5';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  const messages: { msg: unknown[]; from?: string }[] = [];
  /** What the gateway received: the outer request's address, and the inner request. */
  const atGateway: { from?: string; url: string; body: string }[] = [];
  /** What the OHTTP relay handled. */
  const atRelay: { from?: string; gateway: string; request: Uint8Array; response: Uint8Array }[] = [];
  const realWebSocket = globalThis.WebSocket;
  const realFetch = globalThis.fetch;
  /** The site's config.json: the OHTTP relay, and its relays' gateway, pinned. */
  let config: OhttpConfig;

  before(async () => {
    nostr = await startRelay({ name: 'R', inspect: (msg, c) => messages.push({ msg, from: c.remoteAddress }) });
    nostr.server.on('connection', (s) => connections.push(s.remoteAddress ?? ''));
    gw = await startNostrGateway({
      relays: [nostr.url],
      inspect: (outer, inner) => void inner.clone().text().then((body) => atGateway.push({ from: outer.remoteAddress, url: inner.url, body })),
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
  };
  /** The app's pool, set up as app.ts sets it up (the viewer's fetch, from VIEWER_IP). */
  async function asTheApp<T>(fn: (pool: RelayPool, np: ReturnType<typeof setupNetworkPrivacy>) => Promise<T>, c: OhttpConfig = config, pollMs?: number): Promise<T> {
    globalThis.fetch = viewerFetch;
    const np = setupNetworkPrivacy(c, [], [], [nostr.url]);
    const pool = relayPools(np, { pollMs })([nostr.url]);
    try {
      return await fn(pool, np);
    } finally {
      pool.close();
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
    for (let i = 0; i < 100 && !offers.length; i++) await sleep(20);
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
      await sleep(50); // (its last CLOSE arrives before the next test)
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

  it('answers are padded to size classes, requests too: a video\'s offers, its comments and an empty answer look alike to the OHTTP relay', async () => {
    reset();
    await asTheApp(async (pool) => {
      await pool.query([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }]);
      await pool.query([{ kinds: [KIND.comment], '#A': [addr('b')], limit: 200 }]);
      await pool.query([{ kinds: [KIND.comment], '#A': [addr('nothing here')], limit: 200 }]);
      await pool.query([{ kinds: [KIND.keyRelease], authors: [creator], '#d': ['0'.repeat(32)] }]);
    });
    const reads = atRelay.filter((r) => r.gateway === gw.gateway);
    assert.equal(reads.length, 4);
    assert.equal(new Set(reads.map((r) => r.response.length)).size, 1, `one answer size: ${reads.map((r) => r.response.length).join(', ')}`);
    assert.ok(reads[0]!.response.length >= RESPONSE_FLOOR, 'at least the floor');
    assert.equal(new Set(reads.map((r) => r.request.length)).size, 1, `one request size: ${reads.map((r) => r.request.length).join(', ')}`);
    assert.equal(nostrPadding(RESPONSE_FLOOR + 1), 2 * RESPONSE_FLOOR, 'above the floor, powers of two');
  });

  it('Required (the default): a relay with no pinned gateway key is not contacted at all; Preferred reaches it over WebSocket and says so', async () => {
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
      const pool = new ObliviousRelayPool([nostr.url], { fetch: (u, i) => client.fetch(u, i) });
      const got = await pool.query([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }]);
      assert.deepEqual(got.events, [], 'nothing it made up or changed got through');
      const seen: NostrEvent[] = [];
      const stop = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }], (ev) => seen.push(ev));
      await sleep(300);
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

  it('writes go the same way: a comment is posted through the gateway, and the relay\'s proof-of-work ask (NIP-11) is read through it', async () => {
    reset();
    const comment = sign({ kind: KIND.comment, content: 'posted obliviously', tags: [['A', addr('a')], ['K', String(KIND.video)]] }, bytesToHex(generateSecretKey()));
    const { results, pow } = await asTheApp(async (pool) => ({ results: await pool.publish(comment), pow: await relayPow(nostr.url) }));
    assert.deepEqual([...results.values()], [{ ok: true, message: '' }]);
    assert.ok(nostr.events().some((e) => e.id === comment.id), 'the relay stored it');
    assert.deepEqual(pow, { '*': 0 }, 'NIP-11 read through the gateway');
    assert.ok(!connections.includes(VIEWER_IP), 'the relay never saw the viewer');
    assert.ok(atGateway.some((g) => g.body.includes(comment.id)), 'the comment went through the gateway');
  });

  it('a subscription polls at a fixed interval from its start, the same for every viewer, and stops when stopped', async () => {
    reset();
    const late = sign({ kind: KIND.seedOffer, content: '', tags: [['d', manifestOf('c')], ['url', 'http://late.example']] }, bytesToHex(generateSecretKey()));
    const POLL = 250;
    const times = await asTheApp(
      async (pool) => {
        const seen: NostrEvent[] = [];
        const stop = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('c')] }], (ev) => seen.push(ev));
        await sleep(POLL * 1.5);
        assert.equal(seen.length, 0);
        const pub = new RelayPool([nostr.url]);
        await pub.publish(late);
        pub.close();
        for (let i = 0; i < 40 && !seen.length; i++) await sleep(25);
        assert.deepEqual(seen.map((e) => e.id), [late.id], 'a new event is seen at the next poll');
        await sleep(POLL * 2.2);
        assert.equal(seen.length, 1, 'and passed on once');
        stop();
        await sleep(50); // (a poll already on its way when stopped still arrives)
        const n = atGateway.length;
        await sleep(POLL * 2);
        assert.equal(atGateway.length, n, 'no poll after stop');
        return atGateway.map((g) => g.body).filter((b) => b.includes(manifestOf('c')));
      },
      config,
      POLL,
    );
    assert.ok(times.length >= 4, `polled ${times.length} times`);
    assert.equal(new Set(times).size, 1, 'every poll the same request (no "since", nothing of this viewer\'s)');
  });
});
