/**
 * Review, round 3, of the Nostr-through-OHTTP fixes (3ad6681, 55b2b60,
 * 30002ee): every page polls one relay per 15 s in turn, posts ride on the
 * next poll or read, a subscription's first round is paged (up to 8 pages,
 * `after` cursor), polls get an 8 KiB answer.
 *
 * Each test asserts what should hold; a failure is the finding. Judged on
 * counts and on what the requests carried, not on wall-clock gaps (waits are
 * generous bounds only).
 *
 *   node --import tsx --test --test-concurrency=1 test/review-dec3-nostr.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, PPK_TAG, RelayPool, commentEvent, pubkeyOf, seedOfferEvent, sign, type NostrEvent, type VideoInfo } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { notSent, relayHttpUrl, type PoolSent } from '../src/tube/nostr-ohttp.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';
import type { NetworkPrivacy } from '../src/web/network-privacy.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until `ok()` holds, or `bound` ms (a generous bound: these tests judge what was sent, not how fast). */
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
const nonce = (bits: number) => ['nonce', String(1_000_000 + Math.floor(Math.random() * 9_000_000)), String(bits)];
const video = (d: string) => ({ address: addr(d), pubkey: creator, event: { kind: KIND.video, id: 'e'.repeat(64) } }) as unknown as VideoInfo;
/** A viewer's comment, signed with its lasting key (app.ts: tube:viewer-sk), mined as the app mines it. */
const mined = (d: string, text: string, sk: string) => {
  const t = commentEvent(video(d), text);
  return sign({ ...t, tags: [...t.tags, nonce(20)] }, sk);
};
const offer = (d: string, url: string, created_at = Math.floor(Date.now() / 1000)) => {
  const sk = bytesToHex(generateSecretKey());
  const e = seedOfferEvent({ manifestSha256: manifestOf(d), url, price: 1, unit: 'sat', mint: 'http://mint.example', expires: Math.floor(Date.now() / 1000) + 3600 }, sk);
  return sign({ kind: e.kind, content: e.content, tags: e.tags, created_at }, sk);
};
const SLOW = 600_000; // a poll interval no test reaches: only the page's own reads go out

describe('review-dec3 nostrohttp: the round-2 fixes', () => {
  let nostr: Awaited<ReturnType<typeof startRelay>>;
  let gw: Awaited<ReturnType<typeof startNostrGateway>>;
  let ohttp: Awaited<ReturnType<typeof startOhttpRelay>>;
  const atRelay: { from?: string; gateway: string; req: number; res: number }[] = [];
  /** What the gateway received, decrypted: each request's body. */
  const atGateway: string[] = [];
  let keys: Record<string, Awaited<ReturnType<typeof gw.pins>>>;

  before(async () => {
    nostr = await startRelay({ name: 'R' });
    gw = await startNostrGateway({ relays: [nostr.url], inspect: (_outer, inner) => void inner.clone().text().then((b) => atGateway.push(b)) });
    ohttp = await startOhttpRelay({ inspect: (e) => atRelay.push({ from: e.remoteAddress, gateway: e.gateway, req: e.request.length, res: e.response.length }) });
    keys = { [gw.gateway]: await gw.pins() };
    const pub = new RelayPool([nostr.url]);
    for (const d of ['a', 'b', 'q', 'f', 'g']) await pub.publish(sign({ kind: KIND.video, content: '', tags: [['d', d], ['t', PPK_TAG], ['title', `Video ${d}`], ['x', manifestOf(d)]] }, creatorSk));
    pub.close();
  });
  after(async () => {
    await ohttp.close();
    await gw.close();
    await nostr.close();
  });

  /** A device as app.ts sets it up (Required, the gateway pinned), from its own address, and what its pool sent. */
  function device(ip: string, o: { pollMs?: number } = {}) {
    const client = new OhttpClient({ relay: ohttp.url, fetch: fetchFrom(ip), gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys, check: 'first' });
    const np = { client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy;
    const sent: PoolSent[] = [];
    return { client, sent, pool: relayPools(np, { ...o, onSent: (x: PoolSent) => sent.push(x) })([nostr.url]) };
  }
  const fromAddr = (ip: string, n0: number) => atRelay.slice(n0).filter((r) => r.gateway === gw.gateway && r.from === ip).length;

  it("a video page's first requests are as many whatever the video: the seed-offer subscription's paged first round does not tell the OHTTP relay which video (a flood of free offers on one video names its viewers)", async () => {
    // Anyone (the OHTTP relay's operator too) can post seed offers: kind 30065 asks no proof of work. One quiet
    // video with one offer; one the attacker flooded with 160 (fresh keys, ordinary times), more than one 64 KiB
    // answer holds (about 107).
    const pub = new RelayPool([nostr.url]);
    assert.ok([...(await pub.publish(offer('q', 'http://honest-q.example'))).values()][0]!.ok);
    const T = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 160; i++) assert.ok([...(await pub.publish(offer('f', `http://flood-${i}.example`, T - (i % 50)))).values()][0]!.ok);
    pub.close();
    const QUIET = '127.0.0.21';
    const TARGET = '127.0.0.22';
    const n0 = atRelay.length;
    const quiet = device(QUIET, { pollMs: SLOW });
    const target = device(TARGET, { pollMs: SLOW });
    const got = { q: new Set<string>(), f: new Set<string>() };
    // app.ts route(): pool.newPage(); then the video page (app.ts:999) subscribes to its seed offers.
    quiet.pool.newPage();
    target.pool.newPage();
    const stops = [
      quiet.pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('q')] }], (ev) => got.q.add(ev.id)),
      target.pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('f')] }], (ev) => got.f.add(ev.id)),
    ];
    try {
      assert.ok(await until(() => got.q.size >= 1 && got.f.size >= 160), `the first rounds came (${got.q.size}, ${got.f.size})`);
      // Everything each page sent has reached the OHTTP relay (no poll in this test: pollMs is 10 min).
      assert.ok(await until(() => fromAddr(QUIET, n0) >= quiet.sent.length && fromAddr(TARGET, n0) >= target.sent.length));
    } finally {
      for (const s of stops) s();
      quiet.pool.close();
      target.pool.close();
    }
    const kinds = (s: PoolSent[]) => s.map((x) => x.kind).join(',');
    const q = fromAddr(QUIET, n0);
    const f = fromAddr(TARGET, n0);
    assert.equal(
      f,
      q,
      `requests to the Nostr gateway the OHTTP relay saw at a video page's start: quiet video ${q} (${kinds(quiet.sent)}), flooded video ${f} (${kinds(target.sent)}): the extra pages of the subscription's first round name the addresses that opened the flooded video`,
    );
  });

  it("a post waiting for its relay's next request does not ride on the next page's reads: the gateway does not see the poster's lasting key beside another page's video", async () => {
    // A viewer comments on video a (its lasting key), then moves on to video b before its relay's next poll (with
    // three relays polled in turn, up to 45 s; here 1.5 s, well after page b's first reads). app.ts route() calls
    // newPage(), not close(), so the post still waited, and before the fix went with page b's first read. (The fix
    // sent it on a poll, so the poll must come: 1.5 s, not SLOW. Since review-dec4 finding 2, it is not sent at all
    // once the page changes: on page b's polls the gateway lined it up with page b's reads. Its answer says so.)
    const viewerSk = bytesToHex(generateSecretKey());
    const me = device('127.0.0.23', { pollMs: 1500 });
    const post = mined('a', 'Great video!', viewerSk);
    let answer: Promise<Map<string, { ok: boolean; message: string }>> | undefined;
    const stops: (() => void)[] = [];
    try {
      // Page a: its load (comments), then the comment.
      me.pool.newPage();
      await me.pool.query([{ kinds: [KIND.comment], '#A': [addr('a')], limit: 200 }]);
      answer = me.pool.publish(post);
      await sleep(50);
      // Page b: what app.ts asks as a video page opens: its seed offers (subscribe) and its comments.
      me.pool.newPage();
      stops.push(me.pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf('b')] }], () => undefined));
      await me.pool.query([{ kinds: [KIND.comment], '#A': [addr('b')], limit: 200 }]);
      let res: Map<string, { ok: boolean; message: string }> | undefined;
      void answer.then((r) => (res = r));
      assert.ok(await until(() => res !== undefined), 'the post was answered');
      const a = [...res!.values()][0]!;
      assert.ok(!a.ok && notSent(a.message), `not sent, and said so: ${JSON.stringify(a)}`);
      // Two of page b's polls after it.
      const n = atGateway.length;
      assert.ok(await until(() => atGateway.slice(n).filter((b) => b.includes(manifestOf('b'))).length >= 2), "page b's polls came");
    } finally {
      for (const s of stops) s();
      me.pool.close();
    }
    const carrier = atGateway.filter((b) => b.includes(post.id));
    assert.ok(carrier.length <= 1, 'the post reached the gateway at most once');
    if (!carrier.length) return;
    const page = carrier[0]!;
    const named = [manifestOf('b'), addr('b')].filter((x) => page.includes(x));
    assert.deepEqual(
      named,
      [],
      `the request that carried the comment (signed with the viewer's lasting key ${pubkeyOf(viewerSk).slice(0, 12)}…) also asked for page b: ${named.map((x) => x.slice(0, 24) + '…').join(', ')} (the gateway, i.e. the relay's operator, ties that key to watching video b)`,
    );
  });

  it("a seeder's offer that appears while a video page is open is not hidden from its polls by a dozen newer offers (polls keep only the newest that fit 8 KiB, and never page)", async () => {
    const POLL = 200;
    const d = 'g';
    const me = device('127.0.0.24', { pollMs: POLL });
    const seen = new Set<string>();
    const pub = new RelayPool([nostr.url]);
    const first = offer(d, 'http://first.example', Math.floor(Date.now() / 1000) - 120);
    assert.ok([...(await pub.publish(first)).values()][0]!.ok);
    me.pool.newPage();
    const stop = me.pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf(d)] }], (ev) => seen.add(ev.id));
    try {
      assert.ok(await until(() => seen.size >= 1 && pollsOf(me.sent).length >= 2), 'the first round and two polls');
      // A new honest seeder starts selling, and 20 offers newer than its (fresh keys, free to post, re-posted each
      // second with the current time: replaceable, NIP-40; or simply 20 seeders refreshing their offers). The newer
      // ones are stored first here, so no poll falls between the two (the relay orders by time, not arrival).
      const now = Math.floor(Date.now() / 1000);
      const honest = offer(d, 'http://honest-new.example', now - 1);
      for (let i = 0; i < 20; i++) assert.ok([...(await pub.publish(offer(d, `http://newer-${i}.example`, now))).values()][0]!.ok);
      assert.ok([...(await pub.publish(honest)).values()][0]!.ok);
      // Six polls more (counted): one relay, so each is sent only once the one before was answered and passed on.
      const k = pollsOf(me.sent).length;
      assert.ok(await until(() => pollsOf(me.sent).length >= k + 6 || seen.has(honest.id)), 'the poll went on');
      const newer = [...seen].filter((id) => id !== first.id).length;
      assert.ok(seen.has(honest.id), `after ${pollsOf(me.sent).length - k} polls the honest new offer never came (${newer} newer offers did): a poll's 8 KiB answer holds about a dozen offers, newest first, and polls never page`);
    } finally {
      stop();
      me.pool.close();
      pub.close();
    }
  });
});
