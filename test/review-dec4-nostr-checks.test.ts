/**
 * Review-dec4 follow-up: no check of what a page read runs between an answer
 * and a request already due (the next page it brings, another read's
 * lookup, a poll slot), so no request leaves later for a page with more to
 * check. At 8e9c947 a first round's second read was encrypted and sent while
 * the first read's events were checked, so it reached the OHTTP relay later
 * for a flooded video than for a quiet one; another read's request sent
 * meanwhile was held up the same way; and a poll slot whose last read-on
 * page was still being checked was skipped.
 *
 * Load-robust: timing is judged by a sign test over interleaved pairs (load
 * is the same for both reads of a pair), failing at 23 of 25 or more; slots by
 * what the pool says it sent; a slow device by making each check slow
 * (onVerified), not by the machine's speed.
 *
 *   node --import tsx --test --test-concurrency=1 test/review-dec4-nostr-checks.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { WebSocketServer, WebSocket as WsWebSocket } from 'ws';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, RelayPool, pubkeyOf, seedOfferEvent, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { relayHttpUrl, type PoolSent } from '../src/tube/nostr-ohttp.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';
import { readComments } from '../src/web/tube/comment-reads.ts';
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
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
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

const manifestOf = (d: string) => d.repeat(64).slice(0, 64);
const offer = (d: string, url: string, created_at: number) => {
  const sk = bytesToHex(generateSecretKey());
  const e = seedOfferEvent({ manifestSha256: manifestOf(d), url, price: 1, unit: 'sat', mint: 'http://mint.example', expires: Math.floor(Date.now() / 1000) + 3600 }, sk);
  return sign({ kind: e.kind, content: e.content, tags: e.tags, created_at }, sk);
};
const offersOf = (d: string) => [{ kinds: [KIND.seedOffer], '#d': [manifestOf(d)] }];
const creator = pubkeyOf(bytesToHex(generateSecretKey()));
const video = `${KIND.video}:${creator}:cv`;
const SLOW = 600_000; // a poll interval no test reaches

/**
 * Between the gateway and the relay (the gateway's connectTo): when each
 * request's REQ reached the relay (the gateway asks it as the request comes,
 * and answers a fixed time after), and what it asked.
 */
async function timingProxy(target: string) {
  const server = createServer((req, res) => {
    void fetch(relayHttpUrl(target), { headers: { Accept: 'application/nostr+json' } })
      .then(async (r) => res.writeHead(r.status, { 'Content-Type': 'application/nostr+json' }).end(Buffer.from(await r.arrayBuffer())))
      .catch(() => res.writeHead(502).end());
  });
  const wss = new WebSocketServer({ server });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const reqs: { at: number; req: string }[] = [];
  wss.on('connection', (down) => {
    const up = new WsWebSocket(target);
    const queue: string[] = [];
    up.on('open', () => {
      for (const m of queue.splice(0)) up.send(m);
    });
    down.on('message', (m) => {
      const s = String(m);
      if (s.startsWith('["REQ"')) reqs.push({ at: performance.now(), req: s });
      if (up.readyState === up.OPEN) up.send(s);
      else queue.push(s);
    });
    up.on('message', (m) => down.readyState === down.OPEN && down.send(String(m)));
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
    reqs,
    close: async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe('review-dec4 nostrohttp: nothing is checked while a request is due', () => {
  let nostr: Awaited<ReturnType<typeof startRelay>>;
  let proxy: Awaited<ReturnType<typeof timingProxy>>;
  let gw: Awaited<ReturnType<typeof startNostrGateway>>;
  let ohttp: Awaited<ReturnType<typeof startOhttpRelay>>;
  /** What the OHTTP relay saw: from whom, when each request arrived and when its answer went back. */
  const atRelay: { from?: string; arrived: number; done: number }[] = [];
  let keys: Record<string, Awaited<ReturnType<typeof gw.pins>>>;

  before(async () => {
    nostr = await startRelay({ name: 'R' });
    proxy = await timingProxy(nostr.url);
    gw = await startNostrGateway({ relays: [nostr.url], connectTo: { [nostr.url]: proxy.url } });
    ohttp = await startOhttpRelay({ inspect: (e) => atRelay.push({ from: e.remoteAddress, arrived: e.arrived, done: performance.now() }) });
    keys = { [gw.gateway]: await gw.pins() };
    const pub = new RelayPool([nostr.url]);
    // Video q: quiet, one offer. Video f: flooded, 300 offers (more than one read holds). Video g: 600 (its
    // first round leaves pages for the poll slots to read on). Kind 30065 asks no proof of work.
    const T = Math.floor(Date.now() / 1000) - 3600;
    const all = [offer('q', 'http://q.example', T), ...Array.from({ length: 300 }, (_, i) => offer('f', `http://f-${i}.example`, T - i)), ...Array.from({ length: 600 }, (_, i) => offer('g', `http://g-${i}.example`, T - i))];
    for (let i = 0; i < all.length; i += 50) await Promise.all(all.slice(i, i + 50).map((e) => pub.publish(e)));
    // Three comments on a video, from three keys.
    for (let i = 0; i < 3; i++) {
      const sk = bytesToHex(generateSecretKey());
      const e = sign({ kind: KIND.comment, content: `comment ${i}`, tags: [['A', video, ''], ['K', String(KIND.video)], ['P', creator]], created_at: T + i }, sk);
      assert.ok([...(await pub.publish(e)).values()][0]!.ok);
    }
    pub.close();
  });
  after(async () => {
    await ohttp.close();
    await gw.close();
    await proxy.close();
    await nostr.close();
  });

  /** A device as app.ts sets it up (Required, the gateway pinned), from this address, its page open, its NIP-11 read done. */
  async function device(ip: string, pollMs = SLOW) {
    const client = new OhttpClient({ relay: ohttp.url, fetch: fetchFrom(ip), gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys, check: 'first' });
    const np = { client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy;
    const sent: PoolSent[] = [];
    const pool = relayPools(np, { pollMs, onSent: (x: PoolSent) => sent.push(x) })([nostr.url]);
    const n0 = atRelay.filter((r) => r.from === ip).length;
    pool.newPage();
    assert.ok(await until(() => atRelay.filter((r) => r.from === ip).length > n0), 'the page read its NIP-11 document');
    return { sent, pool };
  }

  it("a first round's second read reaches the OHTTP relay as soon after the first one's answer for a flooded video as for a quiet one", async (t) => {
    // Pairs, interleaved, each from fresh pools (a pool keeps the events it checked). Gap: from the OHTTP relay
    // passing the first read's answer back to the second read arriving from that address.
    const PAIRS = 25;
    const ipOf = { q: '127.0.0.71', f: '127.0.0.72' };
    const gaps = { q: [] as number[], f: [] as number[] };
    for (let i = 0; i < PAIRS; i++) {
      const devs = { q: await device(ipOf.q), f: await device(ipOf.f) };
      try {
        for (const d of (i % 2 ? ['q', 'f'] : ['f', 'q']) as ('q' | 'f')[]) {
          const from = atRelay.length;
          const got = new Set<string>();
          const stop = devs[d].pool.subscribe(offersOf(d), (ev) => got.add(ev.id));
          try {
            assert.ok(await until(() => atRelay.slice(from).filter((r) => r.from === ipOf[d]).length >= 2 && got.size > 0), `video ${d}: the first round came`);
          } finally {
            stop();
          }
          const mine = atRelay.slice(from).filter((r) => r.from === ipOf[d]);
          gaps[d].push(mine[1]!.arrived - mine[0]!.done);
        }
      } finally {
        devs.q.pool.close();
        devs.f.pool.close();
      }
    }
    const later = gaps.f.filter((g, i) => g > gaps.q[i]!).length;
    const text = `the second read came a median ${median(gaps.f).toFixed(1)} ms after the first one's answer for the flooded video, ${median(gaps.q).toFixed(1)} ms for the quiet one; later for the flooded one in ${later} of ${PAIRS} interleaved pairs`;
    t.diagnostic(text);
    // Binomial(25, 1/2): P(X >= 23) is 1e-5, so with no difference this fails by chance about once in 100,000 runs.
    assert.ok(later < 23, `the second read waits on the first one's check: ${text}`);
  });

  it("a read's lookup leaves as soon after its answer whether the page's subscription brought a flood to check or not", async (t) => {
    // A video page: its seed offers' subscription and its comments read at once (app.ts). The comments' authors'
    // lookup goes as their answer comes (comment-reads.ts); the offers' first answer comes at the same time, and
    // a flood of them is checked. Gap: from the comments' REQ to the lookup's REQ at the relay (the gateway asks
    // the relay as a request comes, and answers a fixed time after, so this is the answer-to-lookup gap plus that).
    const PAIRS = 25;
    const gaps = { q: [] as number[], f: [] as number[] };
    for (let i = 0; i < PAIRS; i++) {
      for (const d of (i % 2 ? ['q', 'f'] : ['f', 'q']) as ('q' | 'f')[]) {
        const dev = await device(d === 'q' ? '127.0.0.73' : '127.0.0.74');
        const from = proxy.reqs.length;
        const stop = dev.pool.subscribe(offersOf(d), () => undefined);
        try {
          // (The comments read just after the offers' first read is out, so the offers' answer comes first.)
          assert.ok(await until(() => dev.sent.some((x) => x.kind === 'read')));
          const got = await readComments(dev.pool, { kinds: [KIND.comment], '#A': [video], limit: 200 }, () => true);
          assert.equal(got.comments.length, 3);
          const reqs = proxy.reqs.slice(from);
          const c = reqs.find((r) => r.req.includes(`"kinds":[${KIND.comment}]`));
          const l = reqs.find((r) => r.req.includes(`"kinds":[${KIND.profile},`));
          assert.ok(c && l, 'the comments, then their authors');
          gaps[d].push(l.at - c.at);
        } finally {
          stop();
          dev.pool.close();
        }
      }
    }
    const later = gaps.f.filter((g, i) => g > gaps.q[i]!).length;
    const text = `the lookup reached the relay a median ${median(gaps.f).toFixed(1)} ms after the comments' read beside a flood of offers, ${median(gaps.q).toFixed(1)} ms beside one offer; later beside the flood in ${later} of ${PAIRS} interleaved pairs`;
    t.diagnostic(text);
    assert.ok(later < 23, `the lookup waits on the offers' check: ${text}`);
  });

  it('a slow device keeps every poll slot while it checks the pages its slots read on', async (t) => {
    // Each check made slow (6 ms, as on a slow phone): the first round's 280-odd offers, and each read-on page's
    // 140-odd, take longer to check than a poll interval. The pool must still send a poll on every slot, on time:
    // a slot skipped, or sent late, while a flooded video's pages are checked would tell it from a quiet one.
    const POLL = 800;
    const dev = await device('127.0.0.75', POLL);
    const checkedAt: number[] = [];
    dev.pool.onVerified = () => {
      const end = performance.now() + 6;
      while (performance.now() < end);
      checkedAt.push(performance.now());
    };
    const got = new Set<string>();
    const polls = () => dev.sent.filter((x): x is Poll => x.kind === 'poll');
    const stop = dev.pool.subscribe(offersOf('g'), (ev: NostrEvent) => got.add(ev.id));
    try {
      assert.ok(await until(() => polls().some((p) => p.page === 'deep') && polls().length >= 8, 60_000), `the slots went on: ${polls().map((p) => `${p.slot}${p.page ? `:${p.page}` : ''}`).join(',')}`);
    } finally {
      stop();
      dev.pool.close();
    }
    const ps = polls();
    const slots = ps.map((p) => p.slot);
    // (Shown, not judged, as they depend on the machine's load: checks run while a poll was due and not yet sent,
    // from its planned time to its request, and how late each was sent.)
    const during = ps.map((p) => checkedAt.filter((c) => c > p.anchoredAt + p.planned && c < p.sentAt).length);
    const late = ps.map((p) => p.sentAt - (p.anchoredAt + p.planned));
    const text = `slots ${ps.map((p) => `${p.slot}${p.page ? `:${p.page}` : ''}`).join(',')}; checks run while a poll was due: ${during.join(',')}; sent after its time by ${late.map((l) => l.toFixed(0)).join(',')} ms; ${got.size} offers checked`;
    t.diagnostic(text);
    assert.deepEqual(
      slots,
      slots.map((_, i) => slots[0]! + i),
      `poll slots skipped while the page's offers were checked: ${text}`,
    );
  });
});
