/**
 * Linkability (test/linkability-model.ts) with the Nostr relay, its OHTTP
 * gateway and the OHTTP relay as observers: does reading Nostr through OHTTP
 * (src/tube/nostr-ohttp.ts) link anything that reading it over WebSocket did
 * not? It may be the default only if it links nothing more (docs/TUBE.md,
 * "Network privacy").
 *
 * A device opens the home page (the listing, profiles, live streams), then
 * watches video A and video B (each: its comments, its release terms, and its
 * seed offers, a subscription that polls). Every activity also fetches a
 * thumbnail through the OHTTP relay, as the app does today, so the OHTTP
 * relay's view is today's. A crowd of devices does the same first, as in
 * test/linkability.test.ts: what they share with the device under test (the
 * creator's key, the video's addresses, the gateway's address) is no link.
 *
 * Unlike test/linkability.test.ts, addresses are the subject here: each
 * device connects from its own loopback address, and an observer that sees a
 * device's address, or one connection carrying several reads, has that as an
 * identifier (`addr:…`, `conn:…`).
 *
 * Timing is not identifiers; what it shows is checked separately below (the
 * polls' schedule, and that every device's reads look alike).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { WebSocket as WsWebSocket } from 'ws';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { attachOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH, OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, PPK_TAG, RelayPool, pubkeyOf, sign } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { NOSTR_ANSWER_MS, startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { relayHttpUrl } from '../src/tube/nostr-ohttp.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';
import type { NetworkPrivacy } from '../src/web/network-privacy.ts';
import { idsOf, links, state, type Ev, type Observer, type View } from './linkability-model.ts';

const DEVICES = { c1: '127.0.0.6', c2: '127.0.0.7', me: '127.0.0.5' } as const;
type Name = keyof typeof DEVICES;
/** Well above a read's fixed 250 ms at the gateway, as the app's 15 s is: at 400 ms, a loaded machine fitted one more poll between two reads. */
const POLL_MS = 1200;
const VIEWS: View[] = ['nostr', 'nostrgw', 'nostr+nostrgw', 'ohttp', 'ohttp+nostrgw', 'ohttp+nostr', 'ohttp+nostr+nostrgw'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A fetch from this address. */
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
      r.end(body);
    });
  };
/** The browser's WebSocket, from this address. */
const webSocketFrom = (ip: string) =>
  class extends WsWebSocket {
    constructor(url: string) {
      super(url, { localAddress: ip });
    }
  } as unknown as typeof WebSocket;

const creatorSk = bytesToHex(generateSecretKey());
const creator = pubkeyOf(creatorSk);
const addr = (d: string) => `${KIND.video}:${creator}:${d}`;
const manifestOf = (d: string) => d.repeat(64).slice(0, 64);
const contentOf = (d: string) => d.repeat(32).slice(0, 32);

/** The activity running now ("c1:A", or "A" for the device under test): everything an observer receives meanwhile is its. */
let current: string | undefined;
let strays = 0;
function record(to: Observer, what: string, ids: string[], shape: string, tag = current) {
  if (!tag) return void strays++;
  state.events.push({ to, by: 'viewer', tag, t: performance.now(), what, ids, features: [], shape });
}

describe('linkability with Nostr relays: over WebSocket (main) and through OHTTP', () => {
  let nostr: Awaited<ReturnType<typeof startRelay>>;
  let gw: Awaited<ReturnType<typeof startNostrGateway>>;
  let ohttp: Awaited<ReturnType<typeof startOhttpRelay>>;
  let mirror: Server;
  let mirrorUrl: string;
  let keys: Record<string, Awaited<ReturnType<typeof gw.pins>>>;
  const realWebSocket = globalThis.WebSocket;

  before(async () => {
    nostr = await startRelay({
      name: 'R',
      inspect: (msg, c) => record('nostr', String(msg[0]), [...idsOf(msg.slice(msg[0] === 'REQ' ? 2 : 1)).ids, `addr:${c.remoteAddress}`, `conn:${c.remoteAddress}:${c.remotePort}`], JSON.stringify(msg.slice(msg[0] === 'REQ' ? 2 : 1))),
    });
    gw = await startNostrGateway({
      relays: [nostr.url],
      inspect: (outer, inner) => {
        const tag = current;
        void inner.clone().text().then((body) => record('nostrgw', inner.method, [...idsOf(body).ids, `addr:${outer.remoteAddress}`], body.replace(/"pad":" *"/, '"pad":…'), tag));
      },
    });
    ohttp = await startOhttpRelay({ inspect: (e) => record('ohttp', `POST /relay ${e.gateway}`, [`addr:${e.remoteAddress}`], `${e.gateway} ${e.request.length} ${e.response.length}`) });
    mirror = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(Buffer.alloc(5000, 1)));
    await new Promise<void>((r) => mirror.listen(0, '127.0.0.1', r));
    mirrorUrl = `http://127.0.0.1:${(mirror.address() as { port: number }).port}`;
    const mirrorGw = await attachOhttpGateway(mirror);
    keys = { [gw.gateway]: await gw.pins(), [`${mirrorUrl}${GATEWAY_PATH}`]: await mirrorGw.pins() };
    const pub = new RelayPool([nostr.url]);
    for (const d of ['a', 'b']) {
      for (const ev of [
        sign({ kind: KIND.video, content: '', tags: [['d', d], ['t', PPK_TAG], ['title', `Video ${d}`]] }, creatorSk),
        sign({ kind: KIND.profile, content: JSON.stringify({ name: 'Creator' }), tags: [] }, creatorSk),
        sign({ kind: KIND.comment, content: `nice ${d}`, tags: [['A', addr(d)], ['K', String(KIND.video)]] }, bytesToHex(generateSecretKey())),
        sign({ kind: KIND.seedOffer, content: '', tags: [['d', manifestOf(d)], ['url', 'http://seeder.example']] }, bytesToHex(generateSecretKey())),
      ])
        await pub.publish(ev);
    }
    pub.close();
  });
  after(async () => {
    globalThis.WebSocket = realWebSocket;
    await ohttp.close();
    await gw.close();
    await nostr.close();
    await new Promise<void>((r) => mirror.close(() => r()));
  });

  /** One device: its OHTTP client (as the app's, from its own address) and its Nostr pool, kept for the whole session as app.ts keeps it. */
  function device(name: Name, path: 'websocket' | 'ohttp') {
    const ip = DEVICES[name];
    const client = new OhttpClient({ relay: ohttp.url, fetch: fetchFrom(ip), gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys, check: 'first' });
    globalThis.WebSocket = webSocketFrom(ip);
    const np = { client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy;
    const pool = path === 'websocket' ? new RelayPool([nostr.url]) : relayPools(np, { pollMs: POLL_MS })([nostr.url]);
    const run = async (activity: string, fn: () => Promise<void>) => {
      globalThis.WebSocket = webSocketFrom(ip);
      current = name === 'me' ? activity : `${name}:${activity}`;
      try {
        // What the app fetches through the OHTTP relay anyway (thumbnails, segments, keys): today's view of the OHTTP relay.
        await (await client.fetch(`${mirrorUrl}/thumb.jpg`)).arrayBuffer();
        await fn();
        await sleep(100); // (the last CLOSEs arrive)
      } finally {
        current = undefined;
      }
    };
    const watch = (d: string) =>
      run(d.toUpperCase(), async () => {
        await pool.query([{ kinds: [KIND.comment], '#A': [addr(d)], limit: 200 }]);
        await pool.query([{ kinds: [KIND.keyRelease], authors: [creator], '#d': [contentOf(d)] }]);
        let offers = 0;
        const stop = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf(d)] }], () => offers++);
        await sleep(POLL_MS * 2.5);
        stop();
        assert.equal(offers, 1);
      });
    return {
      day: async () => {
        await run('home', async () => {
          const listing = await pool.query([{ kinds: [KIND.video], '#t': [PPK_TAG], limit: 200 }]);
          assert.equal(listing.events.length, 2, [...listing.errors.values()].join('; '));
          await pool.query([{ kinds: [KIND.profile, KIND.blossomServers], authors: [creator] }]);
          await pool.query([{ kinds: [KIND.live], '#t': [PPK_TAG], limit: 50 }]);
        });
        await watch('a');
        await watch('b');
      },
      close: () => pool.close(),
    };
  }

  async function scenario(path: 'websocket' | 'ohttp') {
    state.events = [];
    strays = 0;
    for (const name of Object.keys(DEVICES) as Name[]) {
      const d = device(name, path);
      await d.day();
      d.close();
      await sleep(100);
    }
    assert.equal(strays, 0, 'everything observed belongs to an activity');
    const r = {} as Record<View, string[]>;
    for (const v of VIEWS) r[v] = [...links(state.events, v).keys()].sort();
    if (process.env.PPK_LOG) console.log(`  ${path}: ${JSON.stringify(r)}`);
    return { r, events: [...state.events] };
  }

  let before_: Awaited<ReturnType<typeof scenario>>;
  let after_: Awaited<ReturnType<typeof scenario>>;
  const ALL = ['A-B', 'A-home', 'B-home'];

  it('over WebSocket (main): the Nostr relay links every activity of a device (its address, and one connection for all its reads)', async () => {
    before_ = await scenario('websocket');
    assert.ok(before_.events.some((e) => e.to === 'nostr' && e.tag === 'A' && e.ids.includes(`addr:${DEVICES.me}`)), 'the relay saw the device (so the test is real)');
    assert.deepEqual(before_.r.nostr, ALL);
    assert.deepEqual(before_.r.ohttp, ALL, 'and the OHTTP relay, by the address its requests come from (thumbnails, keys, segments), as today');
  });

  it('through OHTTP: the Nostr relay and its gateway, alone or together, link nothing; no observer, nor any two, links anything it did not over WebSocket', async () => {
    after_ = await scenario('ohttp');
    assert.ok(after_.events.some((e) => e.to === 'nostrgw' && e.tag === 'A'), 'the gateway was recorded (so the test is real)');
    assert.ok(!after_.events.some((e) => (e.to === 'nostr' || e.to === 'nostrgw') && Object.values(DEVICES).some((ip) => e.ids.includes(`addr:${ip}`))), 'neither ever saw a device\'s address');
    assert.deepEqual(after_.r.nostr, []);
    assert.deepEqual(after_.r.nostrgw, []);
    assert.deepEqual(after_.r['nostr+nostrgw'], []);
    // The gateway learns what the relay learned before (the filters): compare each view with the same view, the gateway counted as the relay.
    for (const v of VIEWS) {
      const was = [...new Set(v.replace('nostrgw', 'nostr').split('+'))].join('+');
      const then = links(before_.events, was);
      for (const l of after_.r[v]!) assert.ok(then.has(l), `${v} links ${l} through OHTTP, which ${was} did not over WebSocket`);
    }
  });

  it('timing: each subscription polls at the same fixed interval for every device, from the start of its own activity, so nothing carries from one activity to the next', () => {
    const polls = (tag: string, d: string) => after_.events.filter((e) => e.to === 'nostrgw' && e.tag === tag && e.shape?.includes(manifestOf(d))).map((e) => e.t);
    const starts = (tag: string) => Math.min(...after_.events.filter((e) => e.to === 'nostrgw' && e.tag === tag).map((e) => e.t));
    for (const name of Object.keys(DEVICES) as Name[]) {
      const tag = (a: string) => (name === 'me' ? a : `${name}:${a}`);
      for (const d of ['a', 'b']) {
        const t = polls(tag(d.toUpperCase()), d);
        assert.equal(t.length, 3, `${name}: three polls of ${d}'s offers in 2.5 intervals`);
        for (let i = 1; i < t.length; i++) assert.ok(Math.abs(t[i]! - t[i - 1]! - POLL_MS) < POLL_MS / 3, `${name}: polls ${POLL_MS} ms apart (${(t[i]! - t[i - 1]!).toFixed(0)})`);
        // The first poll comes with the page's other reads: its phase is the page's opening, which those reads show anyway.
        // (After the two reads before it, each answered at the gateway's fixed time: review-dec4 finding 3.)
        assert.ok(t[0]! - starts(tag(d.toUpperCase())) < POLL_MS / 2 + 2 * NOSTR_ANSWER_MS, `${name}: ${d}'s polls start with its page`);
      }
      // And B's polls do not keep A's rhythm: none of A's are left once B opens.
      assert.ok(Math.max(...polls(tag('A'), 'a')) < starts(tag('B')), `${name}: no poll of A after B opened`);
    }
  });

  it('what the gateway sees asked together, and the sizes the OHTTP relay sees, are the same for every device doing the same thing', () => {
    const seen = (to: Observer, tag: string) => after_.events.filter((e) => e.to === to && e.tag === tag).map((e: Ev) => e.shape).sort();
    for (const a of ['home', 'A', 'B'])
      for (const to of ['nostrgw', 'ohttp'] as Observer[]) {
        assert.deepEqual(seen(to, a), seen(to, `c1:${a}`), `${to}, ${a}: the device under test looks like c1`);
        assert.deepEqual(seen(to, a), seen(to, `c2:${a}`), `${to}, ${a}: and like c2`);
      }
    // One read per request: never two pages' filters together.
    for (const e of after_.events.filter((x) => x.to === 'nostrgw')) assert.ok(!(e.shape!.includes(manifestOf('a')) && e.shape!.includes(manifestOf('b'))));
  });
});
