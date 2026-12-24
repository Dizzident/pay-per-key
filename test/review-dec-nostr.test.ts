/**
 * Review of the `nostrohttp` change (Nostr reads and writes through OHTTP):
 * what the OHTTP relay, which already knows the viewer's address, can now
 * learn about the viewer's Nostr activity that it could not before (over
 * WebSocket it saw none of it).
 *
 * Each test asserts what should hold; a failure is the finding.
 *
 *   node --import tsx --test --test-concurrency=1 test/review-dec-nostr.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, PPK_TAG, RelayPool, commentEvent, pubkeyOf, sign, wantTemplate, type NostrEvent, type VideoInfo } from '../src/tube/nostr.ts';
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

const creatorSk = bytesToHex(generateSecretKey());
const creator = pubkeyOf(creatorSk);
const addr = (d: string) => `${KIND.video}:${creator}:${d}`;
const manifestOf = (d: string) => d.repeat(64).slice(0, 64);
/** A NIP-13 nonce tag as the app's miner leaves it (pow-client.ts signWithWork): the size of a mined event. */
const nonce = (bits: number) => ['nonce', String(1_000_000 + Math.floor(Math.random() * 9_000_000)), String(bits)];

describe('review-dec nostrohttp: what the OHTTP relay learns of Nostr activity', () => {
  let nostr: Awaited<ReturnType<typeof startRelay>>;
  let gw: Awaited<ReturnType<typeof startNostrGateway>>;
  let ohttp: Awaited<ReturnType<typeof startOhttpRelay>>;
  /** Everything the OHTTP relay handled: the address, which gateway, the sizes, when it arrived. */
  const atRelay: { from?: string; gateway: string; req: number; res: number; arrived: number }[] = [];
  let keys: Record<string, Awaited<ReturnType<typeof gw.pins>>>;
  let video: NostrEvent;

  before(async () => {
    nostr = await startRelay({ name: 'R' });
    gw = await startNostrGateway({ relays: [nostr.url] });
    ohttp = await startOhttpRelay({ inspect: (e) => atRelay.push({ from: e.remoteAddress, gateway: e.gateway, req: e.request.length, res: e.response.length, arrived: e.arrived }) });
    keys = { [gw.gateway]: await gw.pins() };
    const pub = new RelayPool([nostr.url]);
    video = sign({ kind: KIND.video, content: '', tags: [['d', 'a'], ['t', PPK_TAG], ['title', 'Video a'], ['x', manifestOf('a')]] }, creatorSk);
    await pub.publish(video);
    await pub.publish(sign({ kind: KIND.video, content: '', tags: [['d', 'b'], ['t', PPK_TAG], ['title', 'Video b']] }, creatorSk));
    // Video A is popular: 40 comments (as the app posts them, mined). Video B has one.
    for (let i = 0; i < 40; i++) await pub.publish(sign({ kind: KIND.comment, content: `comment ${i} on a: nice video, thanks for making it`, tags: [['A', addr('a'), ''], ['K', String(KIND.video)], ['P', creator], ['a', addr('a'), ''], ['e', video.id, ''], ['k', String(KIND.video)], ['p', creator], nonce(20)] }, bytesToHex(generateSecretKey())));
    await pub.publish(sign({ kind: KIND.comment, content: 'comment on b: nice video, thanks for making it', tags: [['A', addr('b'), ''], ['K', String(KIND.video)], ['P', creator], ['a', addr('b'), ''], ['e', video.id, ''], ['k', String(KIND.video)], ['p', creator], nonce(20)] }, bytesToHex(generateSecretKey())));
    pub.close();
  });
  after(async () => {
    await ohttp.close();
    await gw.close();
    await nostr.close();
  });

  /** A device as app.ts sets it up: its OHTTP client (from its own address) and the app's pool (Required, gateway pinned). */
  function device(ip: string, pollMs?: number) {
    const client = new OhttpClient({ relay: ohttp.url, fetch: fetchFrom(ip), gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys, check: 'first' });
    const np = { client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy;
    return { client, pool: relayPools(np, { pollMs })([nostr.url]) };
  }
  const toGateway = () => atRelay.filter((r) => r.gateway === gw.gateway);

  it('a posted comment is told apart from every read by its request size: the OHTTP relay sees which address posts, then reads the public comment (the viewer\'s lasting pubkey, the video) on the relay', async () => {
    const { client, pool } = device(ME);
    const sizes: Record<string, number[]> = {};
    const note = async (what: string, fn: () => Promise<unknown>) => {
      const n = toGateway().length;
      await fn();
      await sleep(20);
      sizes[what] = [...new Set(toGateway().slice(n).map((r) => r.req))];
    };
    try {
      // The reads a video page makes (app.ts: seed offers, release terms, comments), and the home page's listing.
      await note('read: seed offers', () => pool.query([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }]));
      await note('read: release terms', () => pool.query([{ kinds: [KIND.keyRelease], authors: [creator], '#d': ['0'.repeat(32)] }]));
      await note('read: comments', () => pool.query([{ kinds: [KIND.comment], '#A': [addr('a')], limit: 200 }]));
      await note('read: listing', () => pool.query([{ kinds: [KIND.video], '#t': [PPK_TAG], limit: 200 }]));
      // powFor -> relayPow: the relay's NIP-11, fetched through the page's fetch wrapper (i.e. client.fetch) before the first post.
      await note('NIP-11 before a post', () => client.fetch(relayHttpUrl(nostr.url), { headers: { Accept: 'application/nostr+json' } }).then((r) => r.arrayBuffer()));
      // A wanted note (automatic when free mirrors are busy) and a comment, signed and mined as the app does.
      const want = sign({ ...wantTemplate(manifestOf('a'), ['http://127.0.0.1:7002', 'http://127.0.0.1:7003']), tags: [...wantTemplate(manifestOf('a'), ['http://127.0.0.1:7002', 'http://127.0.0.1:7003']).tags, nonce(18)] }, bytesToHex(generateSecretKey()));
      await note('post: wanted note', () => pool.publish(want));
      const tmpl = commentEvent({ address: addr('a'), pubkey: creator, event: video } as unknown as VideoInfo, 'Great video!');
      const comment = sign({ ...tmpl, tags: [...tmpl.tags, nonce(20)] }, bytesToHex(generateSecretKey()));
      await note('post: a short comment', () => pool.publish(comment));
    } finally {
      pool.close();
    }
    const reads = new Set(Object.entries(sizes).filter(([k]) => k.startsWith('read')).flatMap(([, v]) => v));
    assert.equal(reads.size, 1, `the reads are one size (the change's own claim): ${JSON.stringify(sizes)}`);
    const apart = Object.entries(sizes).filter(([k, v]) => !k.startsWith('read') && v.some((s) => !reads.has(s)));
    assert.deepEqual(apart.map(([k]) => k), [], `request sizes to the Nostr gateway, as the OHTTP relay sees them: ${JSON.stringify(sizes)}`);
  });

  it('a video\'s comment count shows in the answer size the OHTTP relay sees (40 comments against 1), which narrows the video it already knows the address for', async () => {
    const { pool } = device(ME);
    try {
      const n = toGateway().length;
      await pool.query([{ kinds: [KIND.comment], '#A': [addr('a')], limit: 200 }]);
      await sleep(20);
      const popular = toGateway().slice(n).map((r) => r.res);
      const m = toGateway().length;
      await pool.query([{ kinds: [KIND.comment], '#A': [addr('b')], limit: 200 }]);
      await sleep(20);
      const quiet = toGateway().slice(m).map((r) => r.res);
      assert.deepEqual(popular, quiet, `answer sizes for one comment read: video with 40 comments ${popular.join(',')} bytes, with 1 comment ${quiet.join(',')} bytes`);
    } finally {
      pool.close();
    }
  });

  it('timing: among a crowd polling seed offers, the OHTTP relay links a public wanted note (it names the video) to the address that posted it', async () => {
    const POLL = 300;
    const crowd = CROWD.map((ip) => device(ip, POLL));
    const me = device(ME, POLL);
    // Anyone can read the relay (seeders subscribe to wanted notes): the OHTTP relay's operator too.
    const reader = new RelayPool([nostr.url]);
    const arrivals: { id: string; t: number }[] = [];
    const stopReader = reader.subscribe([{ kinds: [KIND.want] }], (ev) => arrivals.push({ id: ev.id, t: performance.now() }));
    await sleep(200);
    const stops: (() => void)[] = [];
    const TRIALS = 10;
    const posted: string[] = [];
    try {
      // Every device has a video page open: seed offers polled at the fixed interval, each from its own page's start.
      for (const d of [...crowd, me]) {
        await sleep(Math.random() * POLL);
        stops.push(d.pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('a')] }], () => undefined));
      }
      await sleep(POLL);
      for (let i = 0; i < TRIALS; i++) {
        await sleep(POLL * (0.5 + Math.random()));
        const t = wantTemplate(manifestOf('a'), ['http://127.0.0.1:7002']);
        const ev = sign({ ...t, tags: [...t.tags, nonce(18)] }, bytesToHex(generateSecretKey()));
        posted.push(ev.id);
        await me.pool.publish(ev);
      }
      // (nostrohttp fix: a post is held at the gateway, one to eight poll intervals, before it reaches the relay.
      // The review's version waited 200 ms here, which assumed a note appears at once. Wait for them, the crowd still polling.)
      for (let i = 0; i < 120 && !posted.every((id) => arrivals.some((a) => a.id === id)); i++) await sleep(100);
      await sleep(200);
    } finally {
      for (const s of stops) s();
      stopReader();
      reader.close();
      for (const d of [...crowd, me]) d.pool.close();
    }
    // The OHTTP relay's guess for each public note: the last request towards the Nostr gateway before it appeared.
    let hits = 0;
    const per: string[] = [];
    for (const id of posted) {
      const a = arrivals.find((x) => x.id === id);
      assert.ok(a, 'the reader saw the note (so the test is real)');
      const before_ = toGateway().filter((r) => r.arrived <= a.t);
      const guess = before_[before_.length - 1];
      per.push(`${guess?.from === ME ? 'me' : guess?.from}(${(a.t - (guess?.arrived ?? 0)).toFixed(1)}ms)`);
      if (guess?.from === ME) hits++;
    }
    const rate = (toGateway().filter((r) => r.from !== ME).length / ((performance.now() - toGateway()[0]!.arrived) / 1000)).toFixed(1);
    // A relay that learned nothing from timing would guess among the 7 devices: about 1 in 7.
    assert.ok(hits <= TRIALS / 2, `the OHTTP relay named the poster's address for ${hits} of ${TRIALS} public wanted notes (crowd of ${CROWD.length} polling, ~${rate} crowd requests/s to the gateway): ${per.join(' ')}`);
  });
});
