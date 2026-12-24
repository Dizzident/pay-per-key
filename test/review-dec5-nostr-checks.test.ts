/**
 * Review, round 5: checks wait until the pool is quiet (merge 94eb9d1). What
 * can keep it from ever being quiet? Judged by order and counts.
 *
 *   node --import tsx --test --test-concurrency=1 test/review-dec5-nostr-checks.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, RelayPool, seedOfferEvent, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { relayHttpUrl, type PoolSent } from '../src/tube/nostr-ohttp.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';
import type { NetworkPrivacy } from '../src/web/network-privacy.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until `ok()` holds, or `bound` ms (generous: these tests judge what was sent and shown, not how fast). */
async function until(ok: () => boolean, bound = 30_000): Promise<boolean> {
  const end = performance.now() + bound;
  while (!ok()) {
    if (performance.now() > end) return false;
    await sleep(10);
  }
  return true;
}
const manifestOf = (d: string) => d.repeat(64).slice(0, 64);
const nowS = () => Math.floor(Date.now() / 1000);
/** A valid seed offer from a fresh key: free to post (kind 30065 asks no proof of work). `filler`: bytes of content. */
const offer = (d: string, url: string, created_at: number, filler = 0): NostrEvent => {
  const sk = bytesToHex(generateSecretKey());
  const e = seedOfferEvent({ manifestSha256: manifestOf(d), url, price: 1, unit: 'sat', mint: 'http://mint.example', expires: nowS() + 3600 }, sk);
  return sign({ kind: e.kind, content: filler ? 'x'.repeat(filler) : e.content, tags: e.tags, created_at }, sk);
};
const offersOf = (d: string) => [{ kinds: [KIND.seedOffer], '#d': [manifestOf(d)] }];
const polls = (sent: PoolSent[]) => sent.filter((x) => x.kind === 'poll');
const originOf = (ws: string) => new URL(relayHttpUrl(ws)).origin;
async function publishAll(url: string, events: NostrEvent[]) {
  const pub = new RelayPool([url]);
  try {
    for (let i = 0; i < events.length; i += 50) for (const r of await Promise.all(events.slice(i, i + 50).map((e) => pub.publish(e)))) assert.ok([...r.values()][0]!.ok, 'the relay took it');
  } finally {
    pub.close();
  }
}

describe('review-dec5 nostr: what holds up the checks', () => {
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
    // Relay B's gateway takes requests and answers none within the pool's 10 s: a relay that hangs.
    gwB = await startNostrGateway({ relays: [b.url], answerMs: 60_000 });
    ohttp = await startOhttpRelay();
    keys = { [gwA.gateway]: await gwA.pins(), [gwB.gateway]: await gwB.pins() };
    await publishAll(a.url, [offer('a', 'http://honest.example', nowS() - 60)]);
  });
  after(async () => {
    ohttp.server.closeAllConnections();
    await ohttp.close();
    await gwA.close();
    await gwB.close();
    await a.close();
    await b.close();
  });

  it("one relay that hangs does not hold up the offers another relay has already answered with", async (t) => {
    const client = new OhttpClient({ relay: ohttp.url, gateways: { [originOf(a.url)]: gwA.gateway, [originOf(b.url)]: gwB.gateway }, keys, check: 'first' });
    const sent: PoolSent[] = [];
    const pool = relayPools({ client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy, { pollMs: 600_000, onSent: (x: PoolSent) => sent.push(x) })([a.url, b.url]);
    const readsToB = () => sent.filter((x) => x.kind === 'read' && x.url === b.url).length;
    let atFirst: number | undefined;
    const t0 = performance.now();
    const stop = pool.subscribe(offersOf('a'), () => (atFirst ??= readsToB()));
    try {
      assert.ok(await until(() => atFirst !== undefined, 40_000), 'relay A\'s offer came at all');
      t.diagnostic(`shown after ${((performance.now() - t0) / 1000).toFixed(1)} s`);
      // B's second read goes only when its first has timed out (10 s). Judged by that order, not by the clock.
      assert.equal(atFirst, 1, `relay A's offer was shown only after hanging relay B had been sent ${atFirst} reads, one after the other's 10 s timeout: every relay's answers wait, unchecked, for the slowest one's whole first round`);
    } finally {
      stop();
      pool.close();
    }
  });

  it('a segment still downloading through the OHTTP relay does not keep the page from showing any offer', async () => {
    // The app's one OhttpClient carries segments too. A mirror or a seeder (anyone may post an offer to be one)
    // whose answer trickles, or a slow line: the answer has begun and is not finished.
    const mirror = 'http://mirror.example';
    let finish!: () => void;
    let began = false;
    const f: typeof fetch = async (input, init) => {
      if (!String(input).includes(encodeURIComponent('http://mirror-gateway.example/'))) return fetch(input, init);
      began = true;
      return new Response(new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array(1000)), (finish = () => c.close())) }), { headers: { 'content-type': 'message/ohttp-res' } });
    };
    const client = new OhttpClient({ relay: ohttp.url, fetch: f, gateways: { [originOf(a.url)]: gwA.gateway, [mirror]: 'http://mirror-gateway.example/' }, keys: { ...keys, 'http://mirror-gateway.example/': keys[gwA.gateway]!.map((k) => ({ ...k, requestSize: undefined })) }, check: 'off' });
    const sent: PoolSent[] = [];
    const pool = relayPools({ client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy, { pollMs: 400, onSent: (x: PoolSent) => sent.push(x) })([a.url]);
    const segment = client.fetch(`${mirror}/segment`).catch(() => undefined);
    assert.ok(await until(() => began), 'the segment began');
    const got = new Set<string>();
    const stop = pool.subscribe(offersOf('a'), (ev) => got.add(ev.id));
    try {
      assert.ok(await until(() => polls(sent).length >= 12), 'the polls went on');
      const during = got.size;
      finish(); // (what came cannot be decrypted: the segment fails, and no longer counts)
      await segment;
      assert.ok(await until(() => got.size === 1), 'the offer is shown once the segment is done');
      assert.equal(during, 1, `after a first round and ${polls(sent).length} polls, all answered, ${during} offers were shown while one segment was still arriving; the offer came as soon as it ended: OhttpClient.idle() counts any answer's body, for as long as it lasts`);
    } finally {
      stop();
      pool.close();
    }
  });
});
