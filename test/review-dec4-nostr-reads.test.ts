/**
 * Review, round 4, of the Nostr read side of 90dfc4f: a subscription's first
 * round is exactly FIRST_ROUND_READS (2) reads per relay, NOTHING in place of
 * a page there is no more of; what it leaves is read on that relay's later
 * poll slots, a page every other slot; catch-up cursors on later slots.
 *
 * Question: can request counts, sizes, slot timing or cursors still tell a
 * video, a poster or a page apart, across pages or across devices? Each test
 * asserts what should hold; a failure is the finding. Judged on counts, on
 * what the requests carried and, for timing, on a paired sign test over
 * interleaved requests (noise from load is the same for both sides of a
 * pair), never on a wall-clock gap.
 *
 * (nostrohttp, after the fix: the timing test asserts that every answer the
 * OHTTP relay waited for took at least the gateway's fixed answer time, and
 * fails its sign test only if 23 or more of 25 pairs are slower, 1 run in 100,000 by
 * chance where 1 in 500 was; the sizes test compares the requests sent
 * together at a page's start as a set, as their order at the relay is the
 * client's scheduling, not the video's.)
 *
 *   node --import tsx --test --test-concurrency=1 test/review-dec4-nostr-reads.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { WebSocketServer, WebSocket as WsWebSocket } from 'ws';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, PPK_TAG, RelayPool, pubkeyOf, seedOfferEvent, sign } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { NOSTR_ANSWER_MS, startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { FIRST_ROUND_READS, NOTHING, relayHttpUrl, unpackFilter, type PoolSent } from '../src/tube/nostr-ohttp.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';
import type { NetworkPrivacy } from '../src/web/network-privacy.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean, bound = 30_000): Promise<boolean> {
  const end = performance.now() + bound;
  while (!ok()) {
    if (performance.now() > end) return false;
    await sleep(10);
  }
  return true;
}
type Poll = Extract<PoolSent, { kind: 'poll' }>;

/** A fetch from this loopback address (each device its own, as in test/nostr-linkability.test.ts). */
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
const manifestOf = (d: string) => d.repeat(64).slice(0, 64);
const offer = (d: string, url: string, created_at = Math.floor(Date.now() / 1000)) => {
  const sk = bytesToHex(generateSecretKey());
  const e = seedOfferEvent({ manifestSha256: manifestOf(d), url, price: 1, unit: 'sat', mint: 'http://mint.example', expires: Math.floor(Date.now() / 1000) + 3600 }, sk);
  return sign({ kind: e.kind, content: e.content, tags: e.tags, created_at }, sk);
};
const offersOf = (d: string) => [{ kinds: [KIND.seedOffer], '#d': [manifestOf(d)] }];
const SLOW = 600_000; // a poll interval no test reaches

/**
 * Between the gateway and the relay (the gateway's connectTo): counts, per
 * connection the gateway opens (one per request), the events the relay sent.
 */
async function countingProxy(target: string, o: { nip11?: boolean } = {}) {
  // An HTTP server for the relay's NIP-11 document (unless nip11: false: a relay that speaks only WebSocket), and
  // its WebSocket, passed on to the relay.
  const server = createServer((req, res) => {
    if (o.nip11 === false) return void res.writeHead(404).end();
    void fetch(relayHttpUrl(target), { headers: { Accept: 'application/nostr+json' } })
      .then(async (r) => res.writeHead(r.status, { 'Content-Type': 'application/nostr+json' }).end(Buffer.from(await r.arrayBuffer())))
      .catch(() => res.writeHead(502).end());
  });
  const wss = new WebSocketServer({ server });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const conns: { req: string; events: number }[] = [];
  wss.on('connection', (down) => {
    const rec = { req: '', events: 0 };
    conns.push(rec);
    const up = new WsWebSocket(target);
    const queue: string[] = [];
    up.on('open', () => {
      for (const m of queue.splice(0)) up.send(m);
    });
    down.on('message', (m) => {
      const s = String(m);
      if (s.startsWith('["REQ"')) rec.req = s;
      if (up.readyState === up.OPEN) up.send(s);
      else queue.push(s);
    });
    up.on('message', (m) => {
      const s = String(m);
      if (s.startsWith('["EVENT"')) rec.events++;
      if (down.readyState === down.OPEN) down.send(s);
    });
    const end = () => {
      try {
        up.close();
      } catch {}
      try {
        down.close();
      } catch {}
    };
    down.on('close', end);
    up.on('close', end);
    down.on('error', end);
    up.on('error', end);
  });
  const port = (server.address() as { port: number }).port;
  return {
    url: `ws://127.0.0.1:${port}`,
    conns,
    close: async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe('review-dec4 nostrohttp: the read side of the review-dec3 fixes', () => {
  let nostr: Awaited<ReturnType<typeof startRelay>>;
  let proxy: Awaited<ReturnType<typeof countingProxy>>;
  let gw: Awaited<ReturnType<typeof startNostrGateway>>;
  let ohttp: Awaited<ReturnType<typeof startOhttpRelay>>;
  /** What the OHTTP relay saw: from whom, the bytes each way, and how long it waited for the gateway's answer. */
  const atRelay: { from?: string; req: number; res: number; wait: number }[] = [];
  let keys: Record<string, Awaited<ReturnType<typeof gw.pins>>>;

  before(async () => {
    nostr = await startRelay({ name: 'R' });
    proxy = await countingProxy(nostr.url);
    gw = await startNostrGateway({ relays: [nostr.url], connectTo: { [nostr.url]: proxy.url } });
    ohttp = await startOhttpRelay({ inspect: (e) => atRelay.push({ from: e.remoteAddress, req: e.request.length, res: e.response.length, wait: performance.now() - e.arrived }) });
    keys = { [gw.gateway]: await gw.pins() };
    const pub = new RelayPool([nostr.url]);
    // Video q: quiet, one offer. Videos f and g: flooded, 500 offers each (kind 30065 asks no proof of work:
    // anyone, the OHTTP relay's operator too, can post them from fresh keys), more than two 64 KiB reads hold.
    // Video h: 260, a little more than two reads hold (the rest read on, on a few poll slots: test 2).
    assert.ok([...(await pub.publish(offer('q', 'http://honest-q.example'))).values()][0]!.ok);
    const T = Math.floor(Date.now() / 1000) - 120;
    for (const [d, n] of [['f', 500], ['g', 500], ['h', 260]] as const) {
      const all = Array.from({ length: n }, (_, i) => offer(d, `http://flood-${d}-${i}.example`, T - (i % 90)));
      for (let i = 0; i < all.length; i += 50) await Promise.all(all.slice(i, i + 50).map((e) => pub.publish(e)));
    }
    pub.close();
  });
  after(async () => {
    await ohttp.close();
    await gw.close();
    await proxy.close();
    await nostr.close();
  });

  /** A device as app.ts sets it up (Required, the gateway pinned), from its own address, and what its pool sent. */
  function device(ip: string, o: { pollMs?: number } = {}) {
    const client = new OhttpClient({ relay: ohttp.url, fetch: fetchFrom(ip), gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys, check: 'first' });
    const np = { client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy;
    const sent: PoolSent[] = [];
    return { client, sent, pool: relayPools(np, { ...o, onSent: (x: PoolSent) => sent.push(x) })([nostr.url]) };
  }

  it("a video's offers are answered in the same time whatever the video holds: the OHTTP relay cannot tell a flooded video's reads and polls from a quiet one's by how long the gateway takes (the flood of review-dec3 finding 1, by timing instead of count)", async (t) => {
    // The gateway asks the relay with the page's filters as they are (no limit: app.ts:1005), takes every event
    // the relay sends (the relay's own cap: 500 here, as strfry's default), and only then keeps what fits one
    // answer. So the time it takes, which the OHTTP relay sees between passing a request and its answer, grows
    // with how many offers the video has. Interleaved pairs, from one device: a quiet video's offers (1) and a
    // flooded one's (500), the same read the first round and every poll send (a poll asks the same filters).
    const me = device('127.0.0.31', { pollMs: SLOW });
    me.pool.newPage();
    await sleep(300); // (the page's NIP-11 read; the route, and so the one request size, is set)
    const PAIRS = 25;
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
    /** One request for a video's offers: a read (as the first round sends), or a poll (as every later slot sends). */
    const one = async (d: 'q' | 'f', poll: boolean, ups: number[]) => {
      const n0 = atRelay.length;
      const c0 = proxy.conns.length;
      if (poll) {
        const res = await me.client.fetch(relayHttpUrl(nostr.url), { method: 'POST', headers: { 'Content-Type': 'application/nostr+json' }, body: JSON.stringify({ req: offersOf(d), poll: true }) });
        assert.equal(res.status, 200);
        await res.arrayBuffer();
      } else await me.pool.query(offersOf(d));
      assert.ok(await until(() => atRelay.length > n0));
      ups.push(...proxy.conns.slice(c0).map((c) => c.events));
      return atRelay[atRelay.length - 1]!;
    };
    const run = async (poll: boolean) => {
      const ups = { q: [] as number[], f: [] as number[] };
      for (let i = 0; i < 3; i++) await one(i % 2 ? 'q' : 'f', poll, []); // warm up
      const pairs: { q: number; f: number }[] = [];
      const sizes = new Set<string>();
      for (let i = 0; i < PAIRS; i++) {
        const order: ('q' | 'f')[] = i % 2 ? ['q', 'f'] : ['f', 'q'];
        const w: Record<string, number> = {};
        for (const d of order) {
          const r = await one(d, poll, ups[d]);
          w[d] = r.wait;
          sizes.add(`${r.req}/${r.res}`);
        }
        pairs.push({ q: w.q!, f: w.f! });
      }
      const diffs = pairs.map((p) => p.f - p.q);
      return {
        most: Math.max(...ups.f),
        slower: diffs.filter((d) => d > 0).length,
        text: `${poll ? 'polls' : 'reads'}: the flooded video's answer came later in ${diffs.filter((d) => d > 0).length} of ${PAIRS} interleaved pairs (median ${median(pairs.map((p) => p.f)).toFixed(1)} ms against ${median(pairs.map((p) => p.q)).toFixed(1)} ms, median paired difference ${median(diffs).toFixed(1)} ms; sizes at the relay ${[...sizes].join(', ')}; the gateway took ${median(ups.f)} events from the relay per flooded request, ${median(ups.q)} per quiet one)`,
      };
    };
    let reads: Awaited<ReturnType<typeof run>>;
    let polls: Awaited<ReturnType<typeof run>>;
    try {
      reads = await run(false);
      polls = await run(true);
    } finally {
      me.pool.close();
    }
    t.diagnostic(`${reads.text}; ${polls.text}`);
    // Binomial(25, 1/2): P(X >= 23) is 1e-5, so with no difference this fails by chance about once in 100,000 runs.
    assert.ok(
      reads.slower < 23 && polls.slower < 23,
      `the OHTTP relay times the gateway's answers: ${reads.text}; ${polls.text}. Every request for that video's offers (its first round's two reads, and every poll slot: the same filters, no limit) is slower, so the flood of review-dec3 finding 1 still names the addresses that open the video, by timing instead of count`,
    );
    // Every answer was held to the gateway's answer time (from the OHTTP relay's clock: one-sided, so load cannot fail it).
    const waits = atRelay.filter((r) => r.from === '127.0.0.31').map((r) => r.wait);
    assert.ok(waits.every((w) => w >= NOSTR_ANSWER_MS), `answers the OHTTP relay waited less than ${NOSTR_ANSWER_MS} ms for: ${waits.filter((w) => w < NOSTR_ANSWER_MS).map((w) => w.toFixed(1)).join(', ')} (${reads.text}; ${polls.text})`);
    // The relay was asked with a limit (what one answer can hold, ANSWER_CAP, and the second it cut in): never its own cap, 500.
    assert.ok(reads.most < 500 && polls.most < 500, `the gateway took up to ${reads.most} (reads) and ${polls.most} (polls) events from the relay for one request`);
  });

  it("a flooded video's page and a quiet one's send the same requests, of the same sizes, on the same slots, while the flooded one's first round is read on (deep pages on alternate slots)", async () => {
    // Holds-check of the count fix: two devices, one on a quiet video, one on a flooded video whose first round
    // leaves offers for later slots. The OHTTP relay must see the same number of requests and answers of the same
    // sizes from each, and the pools' polls on the same slots. Judged on what each pool says it sent and what
    // the OHTTP relay passed, as multisets where order is the client's scheduling. (A slot is skipped only if the
    // last poll is still unanswered: at 400 ms, 150 ms past the answer time, load alone skipped one now and then,
    // 3 runs in 10 at load 15-18; a slot whose last read was still being checked was skipped too, until a slot was
    // free once answered. So 1 s: 750 ms past it; and video h, whose first round leaves a few read-on slots.)
    const POLL = 1000;
    const quiet = device('127.0.0.32', { pollMs: POLL });
    const flood = device('127.0.0.33', { pollMs: POLL });
    const n0 = atRelay.length;
    const got = { q: new Set<string>(), f: new Set<string>() };
    quiet.pool.newPage();
    flood.pool.newPage();
    const stops = [quiet.pool.subscribe(offersOf('q'), (ev) => got.q.add(ev.id)), flood.pool.subscribe(offersOf('h'), (ev) => got.f.add(ev.id))];
    const polls = (s: PoolSent[]) => s.filter((x): x is Poll => x.kind === 'poll');
    try {
      assert.ok(await until(() => got.q.size >= 1 && got.f.size >= 260, 60_000), `everything came (${got.q.size}, ${got.f.size}): flooded sent ${flood.sent.map((x) => (x.kind === 'poll' ? `poll${x.page ? `:${x.page}` : ''}` : x.kind)).join(',')}`);
      // Then as many more slots again, for both.
      const k = Math.max(polls(quiet.sent).length, polls(flood.sent).length) + 4;
      assert.ok(await until(() => polls(quiet.sent).length >= k && polls(flood.sent).length >= k), 'the polls went on');
    } finally {
      for (const s of stops) s();
      quiet.pool.close();
      flood.pool.close();
    }
    await sleep(500);
    const seen = atRelay.slice(n0);
    const by = (ip: string) => seen.filter((r) => r.from === ip);
    const q = by('127.0.0.32');
    const f = by('127.0.0.33');
    const k = Math.min(polls(quiet.sent).length, polls(flood.sent).length);
    const kinds = (s: PoolSent[]) =>
      s
        .map((x) => (x.kind === 'poll' ? `poll${x.page ? `:${x.page}` : ''}` : x.kind))
        .join(',');
    // Per slot: one request each, planned at the same slot.
    const slots = (s: PoolSent[]) =>
      polls(s)
        .slice(0, k)
        .map((p) => p.slot);
    assert.deepEqual(slots(flood.sent), slots(quiet.sent), `poll slots differ: quiet ${kinds(quiet.sent)}; flooded ${kinds(flood.sent)}`);
    // The same request and answer sizes, request for request (the first k polls, after the first round's).
    const nonPoll = (s: PoolSent[]) => s.filter((x) => x.kind !== 'poll').length;
    assert.equal(nonPoll(flood.sent), nonPoll(quiet.sent), `requests outside the poll: quiet ${kinds(quiet.sent)}; flooded ${kinds(flood.sent)}`);
    // (As a set: the page's NIP-11 read and its first read go together, and which the OHTTP relay passes first is the
    // client's scheduling, the same for either video; every answer is held the same time, so they come back in that order.)
    const sizes = (rs: typeof q, n: number) => rs.slice(0, n).map((r) => `${r.req}/${r.res}`).sort();
    const n = nonPoll(quiet.sent) + k;
    assert.deepEqual(sizes(f, n), sizes(q, n), `sizes at the OHTTP relay differ (quiet ${kinds(quiet.sent)}; flooded ${kinds(flood.sent)})`);
    // The flooded page did read on, on its slots (else this test checks nothing of the deep pages).
    assert.ok(polls(flood.sent).some((p) => p.page === 'deep'), `the flooded page never read on: ${kinds(flood.sent)}`);
  });

  it("nothing of a page's reading on carries into the next page: a device that was reading on another flooded video asks the same, slot for slot, as a device that opens the page fresh", async () => {
    // The pool keeps, by relay, which of its paging slots read what a first round left (deepTurn), and newPage
    // does not clear it. Device A reads on through video g's offers, then opens video f; device B opens f fresh.
    // The gateway (which reads the requests) must see the same thing from both on f's page, or it can tell A's
    // page from a fresh one by what A's previous page was doing. (A slot long enough for a first round to end
    // before it, as with the app's 15 s.)
    const POLL = 2000;
    const a = device('127.0.0.34', { pollMs: POLL });
    const b = device('127.0.0.35', { pollMs: POLL });
    const pageOf = (s: PoolSent[], from: number) =>
      s
        .slice(from)
        .filter((x): x is Poll => x.kind === 'poll')
        .map((p) => p.page ?? 'poll');
    let aFrom = 0;
    const got = { a: new Set<string>(), b: new Set<string>(), g: new Set<string>() };
    try {
      // A: video g, until it has read on at least once (a deep slot), and its next slot is the first after it.
      a.pool.newPage();
      const stopG = a.pool.subscribe(offersOf('g'), (ev) => got.g.add(ev.id));
      assert.ok(await until(() => a.sent.some((x) => x.kind === 'poll' && x.page === 'deep')), 'A read on on video g');
      stopG();
      // A and B open video f together.
      a.pool.newPage();
      b.pool.newPage();
      aFrom = a.sent.length;
      const stops = [a.pool.subscribe(offersOf('f'), (ev) => got.a.add(ev.id)), b.pool.subscribe(offersOf('f'), (ev) => got.b.add(ev.id))];
      try {
        assert.ok(await until(() => pageOf(a.sent, aFrom).length >= 6 && pageOf(b.sent, 0).length >= 6), 'six slots each on video f');
      } finally {
        for (const s of stops) s();
      }
    } finally {
      a.pool.close();
      b.pool.close();
    }
    const pa = pageOf(a.sent, aFrom).slice(0, 6);
    const pb = pageOf(b.sent, 0).slice(0, 6);
    assert.deepEqual(pa, pb, `on video f's page, what each slot read: A (after reading on through g) ${pa.join(',')}; B (fresh) ${pb.join(',')}: the gateway can tell A's page from a fresh one by its previous page`);
  });

  it('a first round of NOTHING is the same request as a second page, and the gateway runs it at the relay as any read (one connection, one REQ)', async () => {
    // Holds-check: the quiet video's second first-round read is NOTHING; it must be one request through the relay,
    // of the same size, and the gateway must ask the relay for it (so it is not answered without the relay's round
    // trip, which the OHTTP relay would see as a quicker answer). Judged on what the pool says it sent and what the
    // OHTTP relay and the relay saw from this address, after the page's NIP-11 read is known to have passed (it
    // goes with the page's start, and under load it was still on its way when this once began counting).
    const ip = '127.0.0.36';
    const me = device(ip, { pollMs: SLOW });
    const fromMe = () => atRelay.filter((r) => r.from === ip);
    const got = new Set<string>();
    me.pool.newPage();
    assert.ok(await until(() => me.sent.some((x) => x.kind === 'info') && fromMe().length >= 1), "the page's NIP-11 read passed the OHTTP relay");
    const n1 = fromMe().length;
    const c1 = proxy.conns.length;
    const s1 = me.sent.length;
    const stop = me.pool.subscribe(offersOf('q'), (ev) => got.add(ev.id));
    try {
      assert.ok(await until(() => got.size >= 1));
      assert.ok(await until(() => fromMe().length - n1 >= FIRST_ROUND_READS && proxy.conns.length - c1 >= FIRST_ROUND_READS));
    } finally {
      stop();
      me.pool.close();
    }
    const sent = me.sent.slice(s1);
    assert.deepEqual(
      sent.map((x) => x.kind),
      Array(FIRST_ROUND_READS).fill('read'),
      `the first round, as the pool sent it: ${sent.map((x) => x.kind).join(',')}`,
    );
    const asked = (JSON.parse(sent[1]!.body) as { req: Record<string, unknown>[] }).req.map((f) => unpackFilter(f));
    assert.deepEqual(asked, [NOTHING], `the second read asks NOTHING: ${sent[1]!.body.slice(0, 120)}`);
    const reads = fromMe().slice(n1);
    assert.equal(reads.length, FIRST_ROUND_READS, `the first round at the OHTTP relay: ${reads.length} requests`);
    assert.equal(new Set(reads.map((r) => `${r.req}/${r.res}`)).size, 1, `sizes: ${reads.map((r) => `${r.req}/${r.res}`).join(' ')}`);
    const conns = proxy.conns.slice(c1);
    assert.equal(conns.length, FIRST_ROUND_READS, `the gateway's connections to the relay for the first round: ${conns.length} (${conns.map((c) => c.req.slice(0, 80)).join(' | ')})`);
  });

  it("a relay whose NIP-11 document cannot be read is still polled: the page's new seed offers on it arrive (the NIP-11 retry does not take every slot)", async () => {
    // 90dfc4f: a page whose NIP-11 read failed reads it again on that relay's next poll slot, before anything but a
    // post. If it fails again, so does the next slot, and the next: a relay that serves no NIP-11 document (it is
    // optional), or one larger than an answer (the gateway's 502), is never polled again while the page is open.
    const r2 = await startRelay({ name: 'R2' });
    const p2 = await countingProxy(r2.url, { nip11: false });
    const g2 = await startNostrGateway({ relays: [r2.url], connectTo: { [r2.url]: p2.url } });
    const pub = new RelayPool([r2.url]);
    try {
      assert.ok([...(await pub.publish(offer('n', 'http://first-n.example'))).values()][0]!.ok);
      const client = new OhttpClient({ relay: ohttp.url, fetch: fetchFrom('127.0.0.37'), gateways: { [new URL(relayHttpUrl(r2.url)).origin]: g2.gateway }, keys: { [g2.gateway]: await g2.pins() }, check: 'first' });
      const sent: PoolSent[] = [];
      const pool = relayPools({ client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy, { pollMs: 300, onSent: (x: PoolSent) => sent.push(x) })([r2.url]);
      const got = new Set<string>();
      pool.newPage();
      const stop = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('n')] }], (ev) => got.add(ev.id));
      const slots = () => sent.filter((x) => 'slot' in x && typeof x.slot === 'number');
      try {
        assert.ok(await until(() => got.size >= 1), 'the first round came');
        // A seeder posts an offer while the page is open.
        const late = offer('n', 'http://late-n.example');
        assert.ok([...(await pub.publish(late)).values()][0]!.ok);
        const s0 = slots().length;
        assert.ok(await until(() => slots().length >= s0 + 8), 'eight more slots');
        assert.ok(
          got.has(late.id),
          `in 8 poll slots the new offer never came: the slots asked ${slots()
            .slice(s0, s0 + 8)
            .map((x) => x.kind)
            .join(',')} (a NIP-11 read that fails takes the relay's every slot)`,
        );
      } finally {
        stop();
        pool.close();
      }
    } finally {
      pub.close();
      await g2.close();
      await p2.close();
      await r2.close();
    }
  });
});
