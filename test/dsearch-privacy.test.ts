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
import { buildIndex, indexEvent, parseIndexEvent, parseQuery, shardOf, splitRecords, type BuiltIndex } from '../src/tube/dsearch/index.ts';
import { bucketCandidates } from '../src/tube/dsearch/inference.ts';
import { sign, videoEvent, parseVideo } from '../src/tube/nostr.ts';
import { padJson, startSearchNode } from '../src/tube/dsearch/node.ts';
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
  /** Where each search's requests start in `node` (searches after a sync or a first one). */
  marks: number[];
}

describe('distributed search: what each mode reveals, and to whom (needs a local test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  const cat = catalogue(60, 3);
  let index: BuiltIndex;
  let event: ReturnType<typeof indexEvent>;
  let node: Awaited<ReturnType<typeof startSearchNode>>;
  let relay: Awaited<ReturnType<typeof startOhttpRelay>>;
  let offer: NodeOffer;
  let seen: Seen = { node: [], relay: [], marks: [] };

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
    seen = { node: [], relay: [], marks: [] };
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(60);
    // The gateway's keys come from the node's signed offer, as in the app (never from the relay on trust).
    const pins = pinsFromTags(offer.event.tags, pinScope(offer.event)).get(node.url)!;
    const ohttp = new OhttpClient({ relay: relay.url, fetch: viewerFetch, keys: { [`${node.url}${GATEWAY_PATH}`]: pins }, check: 'off' });
    const c = new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: [offer], wallet, mode, fetch: ohttp.fetch.bind(ohttp) });
    if (o.syncOnly) await c.sync();
    for (const q of queries) {
      seen.marks.push(seen.node.length);
      const r = await c.search(q);
      if (q === 'fractal') assert.ok(r.hits.length > 0, 'it finds the fractal video');
    }
    return seen;
  }
  /** The node's view of search `k` of a viewer: its requests, in order. */
  const search = (s: Seen, k: number) => s.node.slice(s.marks[k], s.marks[k + 1] ?? s.node.length).map((r) => r.what);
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

  it("'bucket' reveals which shards hold the words and the results, and nothing else", async () => {
    const q = 'drifting across';
    const a = await viewer('bucket', [q]);
    const b = await viewer('bucket', ['piano lesson']);
    assert.notDeepEqual(a.node.map((r) => r.what), b.node.map((r) => r.what), 'different searches, different requests: more than on-device search reveals');
    const S = index.manifest.termShards.length;
    const asked = a.node.map((r) => /\/shard\/t\/(\d+)/.exec(r.what)?.[1]).filter(Boolean).map(Number);
    assert.deepEqual(new Set(asked), new Set(parseQuery(q).lookups.map((w) => shardOf(w, S))), 'exactly the shards of its words');
    for (const w of words([q])) assert.ok(!a.node.some((r) => r.text.includes(w)), `"${w}" itself never reaches the node`);
    assert.ok(a.node.every((r) => r.what.startsWith('GET ')), 'nothing but shard (and manifest) downloads');
  });

  it("'bucket': the node works out the word from the shards it served, and the label says so (opt-in)", async () => {
    // A node holds the whole index: for each word of the term shard fetched, it can compute which
    // document shards a search for it fetches, and keep the words that match what was fetched.
    let identified = 0;
    const tried = ['chess', 'drifting', 'math', 'politics', 'fractal'];
    for (const w of tried) {
      const s = await viewer('bucket', [w]);
      const term = s.node.map((r) => /\/shard\/t\/(\d+)/.exec(r.what)?.[1]).filter(Boolean).map(Number);
      const docs = s.node.map((r) => /\/shard\/d\/(\d+)/.exec(r.what)?.[1]).filter(Boolean).map(Number);
      assert.equal(term.length, 1);
      const shardWords = splitRecords(index.termShards[term[0]!]!);
      const words = bucketCandidates(index.manifest, shardWords, docs);
      assert.ok(words.includes(w), `the real word is among the candidates for "${w}"`);
      assert.ok(words.length * 3 <= shardWords.length, `"${w}": ${words.length} of the shard's ${shardWords.length} words fit what was fetched`);
      // Only the word, or prefixes of it that find the same videos.
      if (words.every((x) => w.startsWith(x) || x.startsWith(w))) identified++;
    }
    assert.ok(identified >= 3, `the node worked out ${identified} of ${tried.length} words exactly`);
    assert.match(REVEALS.bucket, /work out your search words/, 'the label says the node can work out the words');
    assert.match(REVEALS.bucket, /Not your address/);
  });

  it("'bucket': a search's requests depend only on its own words, not on the order typed or on what this session searched before", async () => {
    // 'fractal' and 'drifting across' share a result (video 0), so they share a document shard.
    const after = await viewer('bucket', ['fractal', 'drifting across']);
    const alone = await viewer('bucket', ['drifting across']);
    const swapped = await viewer('bucket', ['across drifting']);
    // (A session's first search also fetches the manifest and the node's info page, the same for everyone.)
    const shards = (s: Seen, k: number) => search(s, k).filter((w) => w.includes('/shard/'));
    assert.deepEqual(shards(after, 1), shards(alone, 0), 'the same requests as a viewer who searched only that');
    assert.deepEqual(shards(swapped, 0), shards(alone, 0), 'word order does not show');
    for (const kind of ['t', 'd']) {
      const nums = shards(alone, 0).map((w) => w.split('/shard/')[1]!).filter((x) => x.startsWith(kind));
      assert.deepEqual(nums, [...nums].sort(), `${kind} shards in order of their numbers, not of the words or of the ranking`);
    }
  });

  it("'query': two ways of typing the same search send the node the same request, and never the text as typed", async () => {
    const a = await viewer('query', ['Piano  LESSON!']);
    const b = await viewer('query', ['piano lesson']);
    assert.deepEqual(search(a, 0), search(b, 0));
    assert.ok(!a.node.some((r) => /LESSON|Piano|!/.test(r.text)), 'nothing of how it was typed');
  });

  it("'full' works through the relay when the index is larger than one OHTTP message (16 MiB)", async () => {
    // 700 videos with long descriptions: an index of about 20 MB, built with the default options.
    const sk = newSk();
    const filler = Array.from({ length: 3000 }, (_, i) => `w${(i * 7919) % 5000}`).join(' ');
    const big = Array.from({ length: 700 }, (_, i) =>
      parseVideo(sign(videoEvent({ contentId: `big-${i}`, title: `Long video ${i}`, summary: `${filler} item${i}`, hashtags: ['long'], duration: 20, manifestSha256: '0'.repeat(63) + (i % 10), manifestUrls: [`http://127.0.0.1:7999/b${i}`], thumbnailUrls: [], dim: '640x360', price: { amount: 1, unit: 'sat', perSeconds: 4 }, keyServer: 'http://127.0.0.1:7998', mint: MINT, publishedAt: 1_760_000_000 + i }), sk))!,
    );
    const bigIndex = buildIndex(big, new Map(), { createdAt: 1_760_000_000 });
    assert.ok(bigIndex.manifest.packs.reduce((t, p) => t + p[1], 0) > 16 * 1024 * 1024, 'larger than one OHTTP message');
    const bigEvent = indexEvent('big', bigIndex.manifest, newSk());
    const n = await startSearchNode({ name: 'big', dir: join(root, 'big'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, docs: 1, shard: 1, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600 } });
    try {
      const w = await ViewerWallet.open(MINT);
      await w.topUp(50);
      await new IndexFunder({ payer: await ChannelPayer.load(w), index: bigIndex, event: bigEvent }).place(n.url);
      const o = parseNodeOffer(await n.offer())!;
      const pins = pinsFromTags(o.event.tags, pinScope(o.event)).get(n.url)!;
      const ohttp = new OhttpClient({ relay: relay.url, fetch: viewerFetch, keys: { [`${n.url}${GATEWAY_PATH}`]: pins }, check: 'off' });
      const c = new DSearchClient({ commitment: parseIndexEvent(bigEvent)!, nodes: [o], wallet: w, mode: 'full', fetch: ohttp.fetch.bind(ohttp) });
      const r = await c.search('item42');
      assert.equal(r.hits[0]?.v.d, 'big-42');
    } finally {
      await n.close();
    }
  });

  it("'query' reveals the words to the node: as its label says, so it stays opt-in", async () => {
    const a = await viewer('query', ['piano lesson']);
    assert.ok(a.node.some((r) => r.text.includes('piano') && r.text.includes('lesson')), 'the node reads the words');
    assert.match(REVEALS.query, /search words/);
    assert.match(REVEALS.query, /Not your address/);
  });

  it("'query': the relay, which knows the address, learns how common the words were from the answer's size class, and the label says so", async () => {
    // At this fixture's size every answer fits the 16 KiB floor. At scale it does not: a word in most
    // of a million videos has an entry of 1.8 MB, a rare one a few bytes, so the answer's power-of-two
    // class (16 KiB to 4 MiB, measured by scripts/bench-dsearch.ts) tells the relay roughly how common
    // the searched words were. The label must say so, and to whom.
    const common = '{"terms":[],"docs":[]' + ' '.repeat(40_000) + '}';
    assert.ok(padJson(common).length > padJson('{}').length, 'a larger answer goes to a larger class');
    assert.match(REVEALS.query, /how common your search words are/);
    assert.match(REVEALS.query, /relay/);
  });
});
