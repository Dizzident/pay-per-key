/**
 * Review, round 4, of the Nostr post side of 90dfc4f: a post goes only on its
 * relay's poll slot, beside NOTHING, and waits across newPage; a NIP-11 read
 * that failed is read again on the next slot.
 *
 * (nostrohttp, after the fix: a post still waiting at newPage is not sent,
 * and its answer says so (notSent); the app keeps it with its own page. The
 * first two tests now assert that: no request after newPage carries it. If
 * one does, the reviewer's analysis of where it went is the message.)
 *
 * Each test asserts what should hold; a failure is the finding. Judged on
 * what the pool sent (its onSent schedule: anchors and slots) and on what the
 * gateway received, in order. The one test that uses the gateway's clock
 * gives every page its own phase, 667 ms apart, far beyond any jitter here.
 *
 *   node --import tsx --test --test-concurrency=1 test/review-dec4-nostr-posts.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, PPK_TAG, RelayPool, commentEvent, pubkeyOf, sign, type NostrEvent, type VideoInfo } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { notSent, relayHttpUrl, type PoolSent } from '../src/tube/nostr-ohttp.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';
import { powFor } from '../src/web/tube/pow-client.ts';
import type { NetworkPrivacy } from '../src/web/network-privacy.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until `ok()` holds, or `bound` ms (a generous bound: these tests judge what was sent, not how fast). */
async function until(ok: () => boolean, bound = 30_000): Promise<boolean> {
  const end = performance.now() + bound;
  while (!ok()) {
    if (performance.now() > end) return false;
    await sleep(10);
  }
  return true;
}
/** Waits until performance.now() reaches `t`. */
const at = (t: number) => sleep(Math.max(0, t - performance.now()));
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
/** A video's manifest hash (what its seed-offer subscription names: '#d'). */
const manifestOf = (d: string) => Buffer.from(d).toString('hex').padEnd(64, '0').slice(0, 64);
const nonce = (bits: number) => ['nonce', String(1_000_000 + Math.floor(Math.random() * 9_000_000)), String(bits)];
const video = (d: string) => ({ address: addr(d), pubkey: creator, event: { kind: KIND.video, id: 'e'.repeat(64) } }) as unknown as VideoInfo;
/** A viewer's comment, signed with its lasting key (app.ts: tube:viewer-sk). */
const comment = (d: string, text: string, sk: string): NostrEvent => {
  const t = commentEvent(video(d), text);
  return sign({ ...t, tags: [...t.tags, nonce(20)] }, sk);
};

describe('review-dec4 nostrohttp: posts on poll slots, kept across newPage', () => {
  let nostr: Awaited<ReturnType<typeof startRelay>>;
  let gw: Awaited<ReturnType<typeof startNostrGateway>>;
  let ohttp: Awaited<ReturnType<typeof startOhttpRelay>>;
  /** What the gateway received, decrypted, and when (its own clock). */
  const atGateway: { t: number; body: string }[] = [];
  /** What the OHTTP relay passed on: from which address, to which gateway. */
  const atRelay: { from?: string; gateway: string }[] = [];
  let keys: Record<string, Awaited<ReturnType<typeof gw.pins>>>;

  before(async () => {
    nostr = await startRelay({ name: 'R' });
    gw = await startNostrGateway({ relays: [nostr.url], inspect: (_outer, inner) => {
      const t = performance.now();
      void inner.clone().text().then((body) => atGateway.push({ t, body }));
    } });
    ohttp = await startOhttpRelay({ inspect: (e) => atRelay.push({ from: e.remoteAddress, gateway: e.gateway }) });
    keys = { [gw.gateway]: await gw.pins() };
    const pub = new RelayPool([nostr.url]);
    for (const d of ['a', 'b']) await pub.publish(sign({ kind: KIND.video, content: '', tags: [['d', d], ['t', PPK_TAG], ['title', `Video ${d}`], ['x', manifestOf(d)]] }, creatorSk));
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
  /** A video page as app.ts opens it: route() calls newPage(), then the page subscribes to its seed offers and reads its comments. */
  function openVideo(pool: RelayPool, d: string): () => void {
    pool.newPage();
    const stop = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf(d)] }], () => undefined);
    void pool.query([{ kinds: [KIND.comment], '#A': [addr(d)], limit: 200 }]).catch(() => undefined);
    return stop;
  }

  it("a comment still waiting at newPage is not sent on the next page's poll schedule (that schedule is anchored at the next page's reads, which name its video): it is not sent at all, and its answer says so", async () => {
    const viewerSk = bytesToHex(generateSecretKey());
    const me = device('127.0.0.31', { pollMs: 1000 });
    const post = comment('a', 'Great video!', viewerSk);
    let res: Map<string, { ok: boolean; message: string }> | undefined;
    const stops: (() => void)[] = [];
    try {
      // Page a, then the comment (it waits for the relay's next poll slot), then page b before that slot comes.
      stops.push(openVideo(me.pool, 'a'));
      await until(() => me.sent.some((x) => x.kind === 'read' && x.body.includes(addr('a'))));
      void me.pool.publish(post).then((r) => (res = r));
      await sleep(50);
      stops.push(openVideo(me.pool, 'b'));
      assert.ok(await until(() => res !== undefined), 'the post was answered');
      // Two of page b's own polls after it (counted).
      assert.ok(await until(() => pollsOf(me.sent).filter((p) => p.body.includes(manifestOf('b'))).length >= 2), "page b's polls came");
    } finally {
      for (const s of stops) s();
      me.pool.close();
    }
    const answer = [...res!.values()][0]!;
    const carrier = me.sent.find((x) => x.body.includes(post.id));
    if (!carrier) {
      assert.ok(!answer.ok && notSent(answer.message), `answered as not sent: ${JSON.stringify(answer)}`);
      assert.equal(atGateway.filter((x) => x.body.includes(post.id)).length, 0, 'the gateway never saw it');
      return;
    }
    const bPolls = pollsOf(me.sent).filter((p) => p.body.includes(manifestOf('b')));
    const bReads = me.sent.filter((x) => x.kind === 'read' && (x.body.includes(manifestOf('b')) || x.body.includes(addr('b'))));
    const anchorB = bPolls[0]!.anchoredAt;
    assert.ok(bPolls.every((p) => p.anchoredAt === anchorB), "page b's polls share one anchor");
    const postSlot = carrier.kind === 'poll' ? carrier : undefined;
    // What the gateway, which decrypts every request, can line up: page b's reads (naming b) at its anchor, its polls
    // (naming b) at anchor + k x pollMs, and the post at anchor + j x pollMs, in the one slot b's polls skip.
    const lastRead = Math.max(...bReads.map((x) => x.sentAt));
    assert.ok(
      !carrier.body.includes(manifestOf('b')) && !carrier.body.includes(addr('b')) && !(postSlot && postSlot.anchoredAt === anchorB),
      `the comment (on video a, signed with the viewer's lasting key ${pubkeyOf(viewerSk).slice(0, 12)}…) went on page b's schedule: slot ${postSlot?.slot} of the anchor page b's polls use (they name b, at slots ${bPolls.map((p) => p.slot).join(',')}; slot ${postSlot?.slot} has no poll of b's: the post took its place); that anchor is ${(anchorB - lastRead).toFixed(1)} ms after page b's last read went (it names b). The gateway lines the post up with page b's requests: key K, on video b's page`,
    );
  });

  it("the gateway cannot tell, from when it comes, which open page a comment still waiting at newPage came from (six video pages, three of them posting): none of them comes", async () => {
    // Six devices each open a video page (v0..v5), each at its own phase of the poll interval. Three of them commented
    // on another video a moment before (their lasting keys), and moved on before their relay's next slot: the comment
    // waits across newPage and goes on the new page's slot 1. The gateway sees every request decrypted, with its own
    // clock. Its guess: the open page whose requests (naming its video) are on the grid the comment came on.
    // (After the fix, the comment is not sent at newPage: the app keeps it with its own page.)
    const P = 4000;
    const N = 6;
    const posters = [1, 3, 4];
    const devices = Array.from({ length: N }, (_, i) => device(`127.0.0.${40 + i}`, { pollMs: P }));
    const keysOf = posters.map(() => bytesToHex(generateSecretKey()));
    const posts = posters.map((i, k) => comment(`pa${i}`, `comment ${k}`, keysOf[k]!));
    const answered: ({ ok: boolean; message: string } | undefined)[] = posters.map(() => undefined);
    const stops: (() => void)[] = [];
    const g0 = atGateway.length;
    try {
      // Warm each device's route (its gateway key's first check), so each page's anchor is where it is opened.
      for (const d of devices) d.pool.newPage();
      await until(() => devices.every((d) => d.sent.some((x) => x.kind === 'info')));
      await sleep(300);
      const T = performance.now() + 500;
      for (let i = 0; i < N; i++) {
        const k = posters.indexOf(i);
        if (k >= 0) {
          await at(T + (i * P) / N - 300);
          stops.push(openVideo(devices[i]!.pool, `pa${i}`));
          void devices[i]!.pool.publish(posts[k]!).then((r) => (answered[k] = [...r.values()][0]!));
        }
        await at(T + (i * P) / N);
        stops.push(openVideo(devices[i]!.pool, `v${i}`));
      }
      assert.ok(await until(() => answered.every(Boolean), 40_000), 'every comment was answered');
      // Two polls of every page's own after that (counted), so the gateway has each page's grid.
      assert.ok(await until(() => devices.every((d, i) => pollsOf(d.sent).filter((p) => p.body.includes(manifestOf(`v${i}`))).length >= 2), 40_000), 'every page polled twice');
    } finally {
      for (const s of stops) s();
      for (const d of devices) d.pool.close();
    }
    const seen = atGateway.slice(g0);
    const came = posts.filter((post) => seen.some((x) => x.body.includes(post.id)));
    if (!came.length) {
      for (const a of answered) assert.ok(!a!.ok && notSent(a!.message), `answered as not sent: ${JSON.stringify(a)}`);
      return;
    }
    // The gateway's view: per open page (its video's manifest in the body), when its requests came.
    const pageTimes = Array.from({ length: N }, (_, i) => seen.filter((x) => x.body.includes(manifestOf(`v${i}`))).map((x) => x.t));
    const lines: string[] = [];
    let named = 0;
    posts.forEach((post, k) => {
      const at = seen.find((x) => x.body.includes(post.id));
      if (!at) return void lines.push(`comment ${k}: never came`);
      const tp = at.t;
      // How far the comment's arrival is from each page's grid (start: its first request naming its video).
      const off = pageTimes.map((ts) => {
        const d = (tp - Math.min(...ts)) / P;
        return Math.abs(d - Math.round(d)) * P;
      });
      const guess = off.indexOf(Math.min(...off));
      if (guess === posters[k]) named++;
      lines.push(`comment by key ${pubkeyOf(keysOf[k]!).slice(0, 8)}… (on video pa${posters[k]}): nearest grid v${guess} (${off.map((o, i) => `v${i} ${o.toFixed(0)} ms`).join(', ')}); its page was v${posters[k]}`);
    });
    // (Before the fix: with nothing learned from timing, the gateway names the page for each comment 1 time in 6; 3 of 3 by chance is 1 in 216.)
    assert.fail(`${came.length} of ${posters.length} comments still waiting at newPage reached the gateway, on the next page's poll slots; it named the open page of ${named} of ${posters.length} commenters (chance alone: 1 in 216 for all three), so it ties each lasting key to the video its viewer moved on to:\n  ${lines.join('\n  ')}`);
  });

  it("a post's proof-of-work ask, after the page's NIP-11 read failed, gets the relay's ask (the last one read well, with no request of its own, not cut short by relayPow's 2 s)", async () => {
    // A relay that asks 22 bits for comments (NIP-11 limitation.min_pow_by_kind; the app's own default is 20).
    const strict = await startRelay({ name: 'S', minPow: { [KIND.comment]: 22 } });
    const sgw = await startNostrGateway({ relays: [strict.url] });
    const ip = '127.0.0.51';
    let failNext = false;
    let failed = 0;
    const base = fetchFrom(ip);
    // The page's NIP-11 read is lost on its way back (it reached the gateway; its answer did not come).
    const lossy: typeof fetch = async (input, init) => {
      const r = await base(input, init);
      if (failNext && new Request(input, init).url.includes('/relay')) {
        failNext = false;
        failed++;
        throw new Error('answer lost');
      }
      return r;
    };
    const client = new OhttpClient({ relay: ohttp.url, fetch: lossy, gateways: { [new URL(relayHttpUrl(strict.url)).origin]: sgw.gateway }, keys: { [sgw.gateway]: await sgw.pins() }, check: 'first' });
    const np = { client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy;
    const sent: PoolSent[] = [];
    const pool = relayPools(np, { pollMs: 10_000, onSent: (x: PoolSent) => sent.push(x) })([strict.url]);
    const realFetch = globalThis.fetch;
    // As installOhttp does in the app: relayPow's fetch goes through the OHTTP client.
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => client.fetch(input, init)) as typeof fetch;
    const r0 = atRelay.length;
    let bits = -1;
    let asked = 0;
    try {
      // Warm the route, then a new page whose NIP-11 read is lost.
      pool.newPage();
      assert.ok(await until(() => sent.some((x) => x.kind === 'info')));
      await sleep(300);
      failNext = true;
      const n0 = sent.length;
      pool.newPage();
      assert.ok(await until(() => failed === 1 && sent.length > n0), "the page's NIP-11 read was lost");
      // The viewer posts a comment before the relay's next slot (10 s away): app.ts asks powFor first.
      const t = performance.now();
      bits = await powFor(KIND.comment, [strict.url]);
      asked = performance.now() - t;
      // The relay's next slot reads NIP-11 again (counted), and nothing else went from this address.
      assert.ok(await until(() => sent.some((x) => x.kind === 'info' && 'slot' in x && x.slot !== undefined), 30_000), 'the next slot read NIP-11 again');
      await sleep(500);
      const fromMe = atRelay.slice(r0).filter((x) => x.from === ip && x.gateway === sgw.gateway).length;
      assert.equal(fromMe, sent.length, `requests from this address at the OHTTP relay (${fromMe}) are the page's own (${sent.length}: ${sent.map((x) => x.kind).join(',')}): the ask added none`);
    } finally {
      globalThis.fetch = realFetch;
      pool.close();
      await sgw.close();
      await strict.close();
    }
    assert.ok(
      bits >= 22,
      `powFor gave ${bits} bits after ${(asked / 1000).toFixed(1)} s (relayPow's 2 s bound ran out while its ask waited for the next slot, ~10 s away; up to relays x 15 s in the app), against the relay's 22: the comment is mined short, the gateway answers "held", and the relay refuses it after the hold, unseen`,
    );
  });
});
