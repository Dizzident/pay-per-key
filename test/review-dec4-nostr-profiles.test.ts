/**
 * Review-dec4 cross-check, follow-up: a video page's lookup of its
 * commenters' names (src/web/tube/comment-reads.ts, as app.ts loadComments
 * reads them) leaves as soon as the comments' answer arrives, from the
 * authors in it as they came, before any signature is checked. At be15427 it
 * left only once every comment had been checked, so the gap the OHTTP relay
 * sees between passing the comments' answer back and the next request from
 * that address grew with how many comments the video has; a page with none
 * sent its read of NOTHING at once.
 *
 * Load-robust: timing is judged by a sign test over interleaved triples (load
 * is the same for every read of a triple), never by a wall-clock gap; the
 * order of the lookup and the first check is judged on one clock, and holds
 * whatever the load.
 *
 *   node --import tsx --test --test-concurrency=1 test/review-dec4-nostr-profiles.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, RelayPool, pubkeyOf, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { relayHttpUrl, unpackFilter, type PoolSent } from '../src/tube/nostr-ohttp.ts';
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

const creator = pubkeyOf(bytesToHex(generateSecretKey()));
const addressOf = (name: string) => `${KIND.video}:${creator}:${name}`;
const filterOf = (name: string) => ({ kinds: [KIND.comment], '#A': [addressOf(name)], limit: 200 });
const comment = (name: string, sk: string, text: string, created_at: number) =>
  sign({ kind: KIND.comment, content: text, tags: [['A', addressOf(name), ''], ['K', String(KIND.video)], ['P', creator], ['a', addressOf(name), ''], ['k', String(KIND.video)], ['p', creator]], created_at }, sk);
const profile = (sk: string, name: string) => sign({ kind: KIND.profile, content: JSON.stringify({ name }), tags: [], created_at: Math.floor(Date.now() / 1000) - 60 }, sk);
const SLOW = 600_000; // a poll interval no test reaches

describe('review-dec4 nostrohttp: the commenters’ names are asked for as the comments arrive', () => {
  let nostr: Awaited<ReturnType<typeof startRelay>>;
  let gw: Awaited<ReturnType<typeof startNostrGateway>>;
  let ohttp: Awaited<ReturnType<typeof startOhttpRelay>>;
  /** What the OHTTP relay saw: from whom, the sizes, when each request arrived and when its answer went back. */
  const atRelay: { from?: string; req: number; res: number; arrived: number; done: number }[] = [];
  let keys: Record<string, Awaited<ReturnType<typeof gw.pins>>>;
  /** Comments per video: none, a few, many (each from a key of its own, as a flood from fresh keys would be). */
  const COUNTS = [0, 25, 100] as const;
  const T = Math.floor(Date.now() / 1000) - 600;
  const honest = bytesToHex(generateSecretKey());
  const forger = bytesToHex(generateSecretKey());

  before(async () => {
    nostr = await startRelay({ name: 'R' });
    gw = await startNostrGateway({ relays: [nostr.url] });
    ohttp = await startOhttpRelay({ inspect: (e) => atRelay.push({ from: e.remoteAddress, req: e.request.length, res: e.response.length, arrived: e.arrived, done: performance.now() }) });
    keys = { [gw.gateway]: await gw.pins() };
    const pub = new RelayPool([nostr.url]);
    for (const n of COUNTS) {
      const all = Array.from({ length: n }, (_, i) => comment(`c${n}`, bytesToHex(generateSecretKey()), `comment ${i} of ${n}`, T - i));
      for (let i = 0; i < all.length; i += 25) await Promise.all(all.slice(i, i + 25).map((e) => pub.publish(e)));
    }
    // Video "forged": one honest comment; the forger's profile is real, its comment is not (test 2).
    for (const e of [comment('forged', honest, 'a real comment', T), profile(honest, 'Honest'), profile(forger, 'Forger')]) {
      assert.ok([...(await pub.publish(e)).values()][0]!.ok);
    }
    pub.close();
  });
  after(async () => {
    await ohttp.close();
    await gw.close();
    await nostr.close();
  });

  /** A device as app.ts sets it up (Required, the gateway pinned), from this address, its page open, its NIP-11 read done. */
  async function device(ip: string) {
    const client = new OhttpClient({ relay: ohttp.url, fetch: fetchFrom(ip), gateways: { [new URL(relayHttpUrl(nostr.url)).origin]: gw.gateway }, keys, check: 'first' });
    const np = { client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy;
    const sent: PoolSent[] = [];
    const pool = relayPools(np, { pollMs: SLOW, onSent: (x: PoolSent) => sent.push(x) })([nostr.url]);
    const n0 = atRelay.filter((r) => r.from === ip).length;
    pool.newPage();
    assert.ok(await until(() => atRelay.filter((r) => r.from === ip).length > n0), 'the page read its NIP-11 document');
    return { client, sent, pool };
  }

  it('the lookup of a video’s commenters leaves the same time after its comments’ answer whatever their number, and before any of them is checked', async (t) => {
    // Triples, interleaved (the order rotates), each read from a fresh pool: a pool keeps the events it checked, and
    // a second read of the same comments would check nothing. Gap: from the OHTTP relay passing the comments' answer
    // back to the next request from that address arriving (the names, or a read of NOTHING), as the relay sees it.
    const TRIPLES = 25;
    const ipOf = (n: number) => `127.0.0.${41 + COUNTS.indexOf(n as (typeof COUNTS)[number])}`;
    const gaps: Record<number, number[]> = { 0: [], 25: [], 100: [] };
    const late: string[] = [];
    const sizes = new Set<string>();
    for (let i = 0; i < TRIPLES; i++) {
      const order = [...COUNTS.slice(i % 3), ...COUNTS.slice(0, i % 3)];
      const devs = await Promise.all(COUNTS.map((n) => device(ipOf(n))));
      try {
        for (const n of order) {
          const ip = ipOf(n);
          const d = devs[COUNTS.indexOf(n)]!;
          let checked: number | undefined;
          d.pool.onVerified = (ev) => void (ev.kind === KIND.comment && (checked ??= performance.now()));
          const from = atRelay.length;
          const got = await readComments(d.pool, filterOf(`c${n}`), () => true);
          assert.ok(n ? got.comments.length > 0 : got.comments.length === 0, `video c${n}: ${got.comments.length} comments read`);
          assert.ok(await until(() => atRelay.slice(from).filter((r) => r.from === ip).length >= 2));
          const mine = atRelay.slice(from).filter((r) => r.from === ip);
          // Two requests, always: the comments, then the names (or NOTHING in their place).
          assert.equal(mine.length, 2, `video c${n}: ${mine.length} requests`);
          for (const r of mine) sizes.add(`${r.req}/${r.res}`);
          gaps[n]!.push(mine[1]!.arrived - mine[0]!.done);
          // One clock: the lookup reached the OHTTP relay before the first comment was checked.
          if (n && !(checked! > mine[1]!.arrived)) late.push(`c${n}: the lookup arrived ${(mine[1]!.arrived - checked!).toFixed(1)} ms after the first comment was checked`);
        }
      } finally {
        for (const d of devs) d.pool.close();
      }
    }
    const slower = (a: number, b: number) => gaps[b]!.filter((g, i) => g > gaps[a]![i]!).length;
    const text = `gap from the comments' answer to the next request, median: ${COUNTS.map((n) => `${n} comments ${median(gaps[n]!).toFixed(1)} ms`).join(', ')}; 100 later than 0 in ${slower(0, 100)} of ${TRIPLES} triples, 100 later than 25 in ${slower(25, 100)}, 25 later than 0 in ${slower(0, 25)}; sizes at the relay ${[...sizes].join(', ')}`;
    t.diagnostic(text);
    // Binomial(25, 1/2): P(X = 25) is 3e-8, so with no difference these fail by chance about once in 33 million runs each.
    assert.ok(slower(0, 100) < TRIPLES && slower(25, 100) < TRIPLES, `the lookup waits on the comments' check, so its gap grows with their number: ${text}`);
    assert.deepEqual(late, [], `the lookup waited for the check: ${late.slice(0, 3).join('; ')} (${text})`);
    assert.equal(sizes.size, 1, `requests or answers of more than one size: ${text}`);
  });

  it('verification still decides what is shown: an author whose comment fails the check is asked for, but gets no name', async () => {
    // Whoever answers (the gateway, or the relay) puts a comment the forger never signed into the answer. Its
    // author goes into the lookup unchecked (as would a validly signed comment from a fresh key); the comment
    // is not shown, and nor is the forger's profile, though it came back.
    const d = await device('127.0.0.44');
    const real = d.client.fetch.bind(d.client);
    const forged = comment('forged', forger, 'the original', T - 1);
    forged.content = 'words the forger never signed';
    d.client.fetch = async (input, init) => {
      const res = await real(input, init);
      const body = typeof init?.body === 'string' ? init.body : '';
      if (!body.includes(`"kinds":[${KIND.comment}]`)) return res;
      const a = (await res.json()) as { events: unknown[] };
      a.events = [...a.events.filter((e) => (e as NostrEvent).pubkey !== pubkeyOf(forger)), forged];
      return new Response(JSON.stringify(a), { status: res.status, headers: res.headers });
    };
    const fromForger: NostrEvent[] = [];
    d.pool.onVerified = (ev) => void (ev.pubkey === pubkeyOf(forger) && fromForger.push(ev));
    try {
      const got = await readComments(d.pool, filterOf('forged'), () => true);
      const reads = d.sent.filter((x) => x.kind === 'read');
      assert.equal(reads.length, 2, 'the comments, then the names');
      const asked = (JSON.parse(reads[1]!.body) as { req: Record<string, unknown>[] }).req.map((f) => unpackFilter(f)!);
      const authors = asked.flatMap((f) => (f.authors as string[] | undefined) ?? []);
      assert.ok(authors.includes(pubkeyOf(forger)) && authors.includes(pubkeyOf(honest)), `the lookup asked for ${authors.length} authors`);
      assert.deepEqual(
        got.comments.map((e) => e.pubkey),
        [pubkeyOf(honest)],
        'only the comment that checks is shown',
      );
      assert.ok(fromForger.some((e) => e.kind === KIND.profile), "the forger's profile came back (checked: it is the forger's own)");
      assert.deepEqual(
        got.profiles.map((e) => e.pubkey),
        [pubkeyOf(honest)],
        "only the names of authors of comments shown: none for the forger's",
      );
    } finally {
      d.pool.close();
    }
  });
});
