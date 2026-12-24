/**
 * Review, round 5: newPage() drops the posts already queued (review-dec4
 * finding 2). One not queued yet (being mined, or its route looked up) is
 * queued after it. Judged by what the gateway received.
 *
 *   node --import tsx --test --test-concurrency=1 test/review-dec5-nostr-posts.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { KIND, commentEvent, type NostrEvent, type VideoInfo } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { relayHttpUrl, type PoolSent } from '../src/tube/nostr-ohttp.ts';
import { relayPools } from '../src/web/tube/nostr-reads.ts';
import { signWithWork } from '../src/web/tube/pow-client.ts';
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
const offersOf = (d: string) => [{ kinds: [KIND.seedOffer], '#d': [manifestOf(d)] }];
const polls = (sent: PoolSent[]) => sent.filter((x) => x.kind === 'poll');
const originOf = (ws: string) => new URL(relayHttpUrl(ws)).origin;

describe('review-dec5 nostr: a post made for one page, sent on the next', () => {
  let nostr: Awaited<ReturnType<typeof startRelay>>;
  let gw: Awaited<ReturnType<typeof startNostrGateway>>;
  let ohttp: Awaited<ReturnType<typeof startOhttpRelay>>;
  let keys: Record<string, Awaited<ReturnType<typeof gw.pins>>>;
  /** What the gateway received, decrypted, in order. */
  const atGateway: string[] = [];
  before(async () => {
    nostr = await startRelay({ name: 'R' });
    gw = await startNostrGateway({ relays: [nostr.url], inspect: (_outer, inner) => void inner.clone().text().then((b) => atGateway.push(b)) });
    ohttp = await startOhttpRelay();
    keys = { [gw.gateway]: await gw.pins() };
  });
  after(async () => {
    ohttp.server.closeAllConnections();
    await ohttp.close();
    await gw.close();
    await nostr.close();
  });

  function device() {
    const client = new OhttpClient({ relay: ohttp.url, gateways: { [originOf(nostr.url)]: gw.gateway }, keys, check: 'first' });
    const sent: PoolSent[] = [];
    return { sent, pool: relayPools({ client, mode: 'require', routes: new Map() } as unknown as NetworkPrivacy, { pollMs: 700, onSent: (x: PoolSent) => sent.push(x) })([nostr.url]) };
  }
  const video = (d: string) => ({ address: `${KIND.video}:${'c'.repeat(64)}:${d}`, pubkey: 'c'.repeat(64), event: { kind: KIND.video, id: 'e'.repeat(64) } }) as unknown as VideoInfo;
  /** Page b's polls (they name its video) and the request that carried the post, as the gateway saw them. */
  async function gatewaySaw(sent: PoolSent[], id: string) {
    const ofB = () => polls(sent).filter((p) => p.body.includes(manifestOf('b'))).length;
    assert.ok(await until(() => ofB() >= 3), "page b's polls came");
    await sleep(300);
    return atGateway.map((b) => (b.includes(id) ? 'POST' : b.includes(manifestOf('b')) ? 'b' : '')).filter(Boolean);
  }

  it('a comment whose proof of work is still being mined when the viewer moves on is not sent on the next page', async () => {
    const { pool, sent } = device();
    const sk = bytesToHex(generateSecretKey());
    let post: NostrEvent | undefined;
    let answer: { ok: boolean; message: string } | undefined;
    pool.newPage();
    // As app.ts loadComments' post.onclick (and announceDemand, for a wanted note): mine, then publish.
    void (async () => {
      const page = pool.pageToken(); // (the fix: taken at the click, as app.ts and discover-ui.ts do)
      post = await signWithWork(commentEvent(video('a'), 'Great video!'), sk, 14);
      answer = [...(await pool.publish(post, undefined, page)).values()][0];
    })();
    // The viewer opens video b meanwhile: app.ts route(), then its subscription.
    pool.newPage();
    assert.equal(post, undefined, 'still mining');
    const stop = pool.subscribe(offersOf('b'), () => undefined);
    try {
      assert.ok(await until(() => answer !== undefined), 'the post was answered');
      const saw = await gatewaySaw(sent, post!.id);
      assert.ok(!saw.includes('POST'), `the comment on video a, signed with the viewer's lasting key, went on video b's page (${JSON.stringify(answer)}); the gateway saw: ${saw.join(', ')}`);
    } finally {
      stop();
      pool.close();
    }
  });

  it("a post whose relay's route is still being looked up when the page changes is not sent on the next page", async () => {
    const { pool, sent } = device();
    const post = await signWithWork(commentEvent(video('a'), 'Another'), bytesToHex(generateSecretKey()), 0);
    let answer: { ok: boolean; message: string } | undefined;
    pool.newPage();
    void pool.publish(post).then((r) => (answer = [...r.values()][0]));
    pool.newPage(); // (publish has not queued the post yet: it awaits routeOf, a key check of up to 10 s)
    const stop = pool.subscribe(offersOf('b'), () => undefined);
    try {
      assert.ok(await until(() => answer !== undefined), 'the post was answered');
      const saw = await gatewaySaw(sent, post.id);
      assert.ok(!saw.includes('POST'), `the comment on video a was queued after newPage and went on video b's page (${JSON.stringify(answer)}); the gateway saw: ${saw.slice(-6).join(', ')}`);
    } finally {
      stop();
      pool.close();
    }
  });
});
