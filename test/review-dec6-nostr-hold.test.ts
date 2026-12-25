/**
 * Review of the six Nostr fixes (9b41f85): checks no longer wait for a request
 * past HOLD_CHECKS_MS (2 s). The OHTTP relay decides when an answer passes, so
 * it can hold one until the checks run, then pass it: does the request that
 * answer brings leave later where there is a flood to check?
 *
 * The relay here uses only what it has: which gateway a request goes to, when
 * each request comes, and when it lets each answer go. The events are checked
 * as the app does it, on a thread of their own, each check 3 ms slower, as on
 * a phone. (On the page's thread, PPK_CHECK_HERE=1, this fails: 10 of 10.)
 * Judged by a count: visits where events came out of the check between the
 * held answer and the request it brings.
 *
 *   node --import tsx --test --test-concurrency=1 test/review-dec6-nostr-hold.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, RelayPool, seedOfferEvent, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { threadChecker } from './check-thread.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { relayHttpUrl } from '../src/tube/nostr-ohttp.ts';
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
const manifestOf = (d: string) => d.repeat(64).slice(0, 64);
const offer = (d: string, i: number, created_at: number): NostrEvent => {
  const sk = bytesToHex(generateSecretKey());
  const e = seedOfferEvent({ manifestSha256: manifestOf(d), url: `http://${d}-${i}.example`, price: 1, unit: 'sat', mint: 'http://mint.example', expires: Math.floor(Date.now() / 1000) + 3600 }, sk);
  return sign({ kind: e.kind, content: e.content, tags: e.tags, created_at }, sk);
};
const originOf = (ws: string) => new URL(relayHttpUrl(ws)).origin;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const PAIRS = 10;
/** How long the OHTTP relay holds relay B's first answers: a little past the pool's 2 s. */
const HELD_MS = 2150;
const SLOW_CHECK_MS = 3;

describe('review-dec6 nostr: an answer the OHTTP relay holds past the checks\' wait', () => {
  const thread = threadChecker(SLOW_CHECK_MS);
  let a: Awaited<ReturnType<typeof startRelay>>;
  let b: Awaited<ReturnType<typeof startRelay>>;
  let gwA: Awaited<ReturnType<typeof startNostrGateway>>;
  let gwB: Awaited<ReturnType<typeof startNostrGateway>>;
  let ohttp: Awaited<ReturnType<typeof startOhttpRelay>>;
  let keys: Record<string, Awaited<ReturnType<typeof gwA.pins>>>;
  before(async () => {
    a = await startRelay({ name: 'A' });
    b = await startRelay({ name: 'B' });
    gwA = await startNostrGateway({ relays: [a.url] });
    gwB = await startNostrGateway({ relays: [b.url] });
    ohttp = await startOhttpRelay();
    keys = { [gwA.gateway]: await gwA.pins(), [gwB.gateway]: await gwB.pins() };
    const pub = new RelayPool([a.url]);
    const T = Math.floor(Date.now() / 1000) - 3600;
    // Video q: one offer. Video f: flooded with 300, free to post.
    const all = [offer('q', 0, T), ...Array.from({ length: 300 }, (_, i) => offer('f', i, T - i))];
    for (let i = 0; i < all.length; i += 50) await Promise.all(all.slice(i, i + 50).map((e) => pub.publish(e)));
    pub.close();
  });
  after(async () => {
    await thread.close();
    ohttp.server.closeAllConnections();
    await ohttp.close();
    await gwA.close();
    await gwB.close();
    await a.close();
    await b.close();
  });

  /** One visit to video d: how long after the held answer passed B's next request came, and what was checked between. */
  async function visit(d: 'q' | 'f') {
    const toB = `gateway=${encodeURIComponent(gwB.gateway)}`;
    let passed: number | undefined;
    let next: number | undefined;
    let release: number | undefined;
    const checked: number[] = [];
    const viaRelay: typeof fetch = async (input, init) => {
      const url = String(input);
      if (!url.includes('/relay?') || !url.includes(toB)) return fetch(input, init);
      const came = performance.now();
      if (passed !== undefined) {
        next ??= came;
        return fetch(input, init);
      }
      // B's first requests (its NIP-11 read and its first read): both answers held, then passed together.
      release ??= came + HELD_MS;
      const res = await fetch(input, init);
      const body = await res.arrayBuffer();
      while (performance.now() < release) await sleep(release - performance.now());
      // (The relay's own clock: this process may be checking at that moment, which is the point.)
      passed ??= release;
      return new Response(body, { status: res.status, headers: res.headers });
    };
    const client = new OhttpClient({ relay: ohttp.url, fetch: viaRelay, gateways: { [originOf(a.url)]: gwA.gateway, [originOf(b.url)]: gwB.gateway }, keys, check: 'off' });
    const pool = relayPools({ client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy, { pollMs: 600_000, check: process.env.PPK_CHECK_HERE ? undefined : thread.check })([a.url, b.url]);
    pool.onVerified = () => {
      if (process.env.PPK_CHECK_HERE) for (const end = performance.now() + SLOW_CHECK_MS; performance.now() < end; );
      checked.push(performance.now());
    };
    const stop = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [manifestOf(d)] }], () => undefined);
    try {
      assert.ok(await until(() => next !== undefined), "relay B's second read came");
    } finally {
      stop();
      pool.close();
    }
    return { gap: next! - passed!, between: checked.filter((t) => t > passed! && t < next!).length };
  }

  it('the request a held answer brings leaves as soon for a flooded video as for a quiet one', async (t) => {
    const got = { q: [] as Awaited<ReturnType<typeof visit>>[], f: [] as Awaited<ReturnType<typeof visit>>[] };
    for (let i = 0; i < PAIRS; i++) for (const d of (i % 2 ? ['q', 'f'] : ['f', 'q']) as ('q' | 'f')[]) got[d].push(await visit(d));
    const later = got.f.filter((x, i) => x.gap > got.q[i]!.gap).length;
    const withChecks = got.f.filter((x) => x.between > 0).length;
    const text = `the next request came a median ${median(got.f.map((x) => x.gap)).toFixed(1)} ms after the held answer for the flooded video, ${median(got.q.map((x) => x.gap)).toFixed(1)} ms for the quiet one; later for the flooded one in ${later} of ${PAIRS} interleaved pairs; offers checked in between on ${withChecks} of ${PAIRS} flooded visits (${got.f.map((x) => x.between).join(',')}), ${got.q.filter((x) => x.between > 0).length} of ${PAIRS} quiet ones`;
    t.diagnostic(text);
    // Judged by the count (the gaps are shown only: they depend on the machine's load).
    assert.ok(withChecks < PAIRS / 2, `an OHTTP relay that holds one answer past 2 s tells the flooded video's viewers: ${text}`);
  });
});
