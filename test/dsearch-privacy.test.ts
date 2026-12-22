/**
 * Distributed search (docs/DISTRIBUTED_SEARCH.md): what each way of searching
 * reveals, and to whom, measured from what a search node and the OHTTP relay
 * actually receive.
 *
 * The node is recorded at its own handler (every request it gets, after its
 * gateway decrypted it: path, headers, body, the address it came from). The
 * relay is recorded at its forwarding step (the viewer's address, the
 * gateway, and the encrypted sizes either way).
 *
 * Today's default is on-device search: the query goes nowhere. A distributed
 * mode may be offered only opt-in unless it reveals nothing more, so:
 * - 'full' must send the node the same requests whatever is searched (and
 *   the same as a viewer who searches nothing);
 * - 'bucket' and 'query' reveal more, and the label must say exactly what.
 * The relay sees the viewer's address, so it must not be able to tell
 * searches apart by the sizes it sees either.
 *
 * Needs the local test mint (npm run mint:start).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH, OhttpClient, pinScope, pinsFromTags } from '../src/lib/ohttp.ts';
import { buildIndex, indexEvent, parseIndexEvent, parseQuery, shardOf, type BuiltIndex } from '../src/tube/dsearch/index.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { DSearchClient, REVEALS, parseNodeOffer, type Mode, type NodeOffer } from '../src/tube/dsearch/client.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import { catalogue } from './lib/dsearch-fixture.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());
/** The viewer's own address: a loopback address no server uses, recognisable wherever it turns up. */
const VIEWER_IP = '127.0.0.5';

/** A fetch that connects from VIEWER_IP: the viewer's side of the relay hop. */
const viewerFetch: typeof fetch = async (input, init) => {
  const req = new Request(input, init);
  const body = req.method === 'POST' ? Buffer.from(await req.arrayBuffer()) : undefined;
  return new Promise<Response>((resolve, reject) => {
    const r = httpRequest(req.url, { method: req.method, headers: Object.fromEntries(req.headers), localAddress: VIEWER_IP }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve(new Response(res.statusCode === 204 ? null : Buffer.concat(chunks), { status: res.statusCode, headers: res.headers as Record<string, string> })));
    });
    r.on('error', reject);
    r.end(body);
  });
};

interface Seen {
  node: { what: string; address?: string; text: string }[];
  relay: { up: number; down: number; from?: string }[];
}

describe('distributed search: what each mode reveals, and to whom (needs a local test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  const cat = catalogue(60, 3);
  let index: BuiltIndex;
  let event: ReturnType<typeof indexEvent>;
  let node: Awaited<ReturnType<typeof startSearchNode>>;
  let relay: Awaited<ReturnType<typeof startOhttpRelay>>;
  let offer: NodeOffer;
  let seen: Seen = { node: [], relay: [] };

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-dsearch-priv-'));
    index = buildIndex(cat.videos, cat.names, { termShardBytes: 1024, docsPerShard: 8, packBytes: 24 * 1024 });
    event = indexEvent('videos', index.manifest, newSk());
    node = await startSearchNode({
      name: 'node', dir: join(root, 'node'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, docs: 1, shard: 1, pack: 1 },
      storage: { pricePerGBMonth: 10, periodSec: 3600 },
      inspect: (r) => {
        if (!r.path.startsWith('/dsearch/') || r.path === '/dsearch/serve') return;
        // What the node learns: the request with its payment token left out (a fresh token is no identifier, see the linkability test).
        const headers = Object.entries(r.headers).filter(([k]) => !['x-cashu', 'x-ppk-pad', 'content-length', 'host', 'connection'].includes(k));
        seen.node.push({ what: `${r.method} ${r.path} ${r.body.trim()}`, address: r.address, text: JSON.stringify([r.path, headers, r.body]) });
      },
    });
    const funderWallet = await ViewerWallet.open(MINT);
    await funderWallet.topUp(100);
    await new IndexFunder({ payer: await ChannelPayer.load(funderWallet), index, event }).place(node.url);
    offer = parseNodeOffer(await node.offer())!;
    relay = await startOhttpRelay({ inspect: (e) => seen.relay.push({ up: e.request.length, down: e.response.length, from: e.remoteAddress }) });
  });
  after(async () => {
    await relay.close();
    await node.close();
    await rm(root, { recursive: true, force: true });
  });

  /** One viewer (a fresh wallet), through the relay, searching `queries` in `mode`; what the node and relay saw. */
  async function viewer(mode: Mode, queries: string[], o: { syncOnly?: boolean } = {}): Promise<Seen> {
    seen = { node: [], relay: [] };
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(60);
    // The gateway's keys come from the node's signed offer, as in the app (never from the relay on trust).
    const pins = pinsFromTags(offer.event.tags, pinScope(offer.event)).get(node.url)!;
    const ohttp = new OhttpClient({ relay: relay.url, fetch: viewerFetch, keys: { [`${node.url}${GATEWAY_PATH}`]: pins }, check: 'off' });
    const c = new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: [offer], wallet, mode, fetch: ohttp.fetch.bind(ohttp) });
    if (o.syncOnly) await c.sync();
    for (const q of queries) {
      const r = await c.search(q);
      if (q === 'fractal') assert.ok(r.hits.length > 0, 'it finds the fractal video');
    }
    return seen;
  }
  const words = (qs: string[]) => qs.flatMap((q) => parseQuery(q).lookups).filter((w) => w.length >= 3);

  it('no node sees the viewer’s address, in any mode; only the relay does', async () => {
    for (const mode of ['full', 'bucket', 'query'] as Mode[]) {
      const s = await viewer(mode, ['fractal']);
      assert.ok(s.node.length > 0 && s.relay.length > 0);
      assert.ok(s.relay.every((r) => r.from === VIEWER_IP), 'the relay saw the viewer (so the test is real)');
      assert.ok(s.node.every((r) => r.address !== VIEWER_IP), `${mode}: the node never sees the viewer's address`);
    }
  });

  it("'full' sends the node the same requests whatever is searched, as for a viewer who searches nothing", async () => {
    const a = await viewer('full', ['fractal', 'piano lesson']);
    const b = await viewer('full', ['#retro speedrun', 'quantum orbit planets', 'cafe']);
    const none = await viewer('full', [], { syncOnly: true });
    assert.deepEqual(a.node.map((r) => r.what), none.node.map((r) => r.what));
    assert.deepEqual(b.node.map((r) => r.what), none.node.map((r) => r.what));
    for (const w of words(['fractal', 'piano lesson', 'retro speedrun', 'quantum orbit planets'])) assert.ok(!a.node.concat(b.node).some((r) => r.text.includes(w)), `"${w}" reaches the node`);
    assert.deepEqual(a.relay.map((r) => [r.up, r.down]), none.relay.map((r) => [r.up, r.down]), 'and the relay sees the same sizes');
  });

  it('the relay, which knows the address, cannot tell which shard was fetched, or which words were sent, from the sizes it sees', async () => {
    const shape = (s: Seen) => [...new Set(s.relay.map((r) => `${r.up}/${r.down}`))].sort();
    // 'bucket': every term shard answer one size, every document shard another; every request one size.
    const a = await viewer('bucket', ['fractal']);
    const b = await viewer('bucket', ['piano lesson']);
    const c = await viewer('bucket', ['#retro speedrun']);
    assert.deepEqual(shape(a), shape(b));
    assert.deepEqual(shape(a), shape(c));
    // 'query': requests of one size whatever the words; answers padded to a power of two (at least 16 KiB),
    // so the relay learns the size class of the answer at most.
    const sizes = new Set<number>();
    const ups = new Set<number>();
    for (const q of ['fractal', 'piano lesson', '#retro speedrun', 'x', 'nothinglikethis']) {
      const s = await viewer('query', [q]);
      const asks = s.relay.slice(2); // after the manifest and the node's info page (the same for everyone)
      for (const r of asks) sizes.add(r.down), ups.add(r.up);
    }
    assert.equal(ups.size, 1, `one request size for every query: ${[...ups]}`);
    const classes = [...new Set([...sizes].map((d) => Math.round(Math.log2(d))))];
    assert.ok(classes.length <= 2 && classes.every((k) => k >= 14), `answers in at most two power-of-two classes from 16 KiB: ${[...sizes]}`);
  });

  it("'bucket' reveals which shards hold the words and the results, and nothing else: as its label says, so it stays opt-in", async () => {
    const q = 'drifting across';
    const a = await viewer('bucket', [q]);
    const b = await viewer('bucket', ['piano lesson']);
    assert.notDeepEqual(a.node.map((r) => r.what), b.node.map((r) => r.what), 'different searches, different requests: more than on-device search reveals');
    const S = index.manifest.termShards.length;
    const asked = a.node.map((r) => /\/shard\/t\/(\d+)/.exec(r.what)?.[1]).filter(Boolean).map(Number);
    assert.deepEqual(new Set(asked), new Set(parseQuery(q).lookups.map((w) => shardOf(w, S))), 'exactly the shards of its words');
    for (const w of words([q])) assert.ok(!a.node.some((r) => r.text.includes(w)), `"${w}" itself never reaches the node`);
    assert.ok(a.node.every((r) => r.what.startsWith('GET ')), 'nothing but shard (and manifest) downloads');
    assert.match(REVEALS.bucket, /shards/);
    assert.match(REVEALS.bucket, /Not your address/);
  });

  it("'query' reveals the words to the node: as its label says, so it stays opt-in", async () => {
    const a = await viewer('query', ['piano lesson']);
    assert.ok(a.node.some((r) => r.text.includes('piano') && r.text.includes('lesson')), 'the node reads the words');
    assert.match(REVEALS.query, /search words/);
    assert.match(REVEALS.query, /Not your address/);
  });
});
