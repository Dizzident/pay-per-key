/**
 * Timing correlation by an operator who runs both the OHTTP relay and the
 * search node (docs/DISTRIBUTED_SEARCH.md, "Timing"). Several searchers, each
 * from its own address, search at once through one relay to one node; the
 * relay records when each encrypted request arrived and from where, the node
 * when each decrypted request reached it and what it asked. Joining the two
 * by time, how often does the pair attach the right address to the words?
 *
 * Searches come at random (Poisson) times, from searchers picked at random,
 * at several rates. Each searcher searches made-up words of its own, so the
 * right answer is known. Two joins: each node request to the latest relay
 * request that arrived before it; and the n-th node request to the n-th relay
 * request (the relay forwards in order). This is a passive pair: an active
 * relay could simply forward one request at a time. Nodes charge nothing here.
 *
 * Usage: tsx scripts/dsearch-timing.ts [--searchers 32] [--rates 1,10,100,400] [--seconds 10]
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '@noble/hashes/utils.js';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH, OhttpClient, pinScope, pinsFromTags } from '../src/lib/ohttp.ts';
import { buildIndex, indexEvent, parseIndexEvent } from '../src/tube/dsearch/index.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { DSearchClient, parseNodeOffer } from '../src/tube/dsearch/client.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import { rng, synthCatalogue } from './lib/dsearch-synth.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const { values: a } = parseArgs({
  options: { searchers: { type: 'string', default: '32' }, rates: { type: 'string', default: '1,10,100,400' }, seconds: { type: 'string', default: '10' }, max: { type: 'string', default: '2000' } },
});
const newSk = () => bytesToHex(generateSecretKey());

const fetchFrom =
  (address: string): typeof fetch =>
  async (input, init) => {
    const req = new Request(input, init);
    const body = req.method === 'POST' ? Buffer.from(await req.arrayBuffer()) : undefined;
    return new Promise<Response>((resolve, reject) => {
      const r = httpRequest(req.url, { method: req.method, headers: Object.fromEntries(req.headers), localAddress: address }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers as Record<string, string> })));
      });
      r.on('error', reject);
      r.end(body);
    });
  };

const root = await mkdtemp(join(tmpdir(), 'ppk-dsearch-timing-'));
const syn = synthCatalogue(2000);
const videos = Array.from({ length: 2000 }, (_, i) => syn.video(i));
const index = buildIndex(videos, syn.names);
const event = indexEvent('videos', index.manifest, newSk());
const nodeRecs: { at: number; body: string }[] = [];
const relayRecs: { arrived: number; done: number; from?: string }[] = [];
const node = await startSearchNode({
  name: 'n', dir: join(root, 'n'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 0, pack: 0 }, storage: { pricePerGBMonth: 10, periodSec: 3600 },
  // (Measured here: what the relay can join at these rates, not how many lookups a node holds at once.)
  maxHeld: 1 << 20,
  inspect: (q) => nodeRecs.push({ at: performance.now(), body: q.body }),
});
const relay = await startOhttpRelay({ inspect: (e) => relayRecs.push({ arrived: e.arrived, done: performance.now(), from: e.remoteAddress }) });
const funder = await ViewerWallet.open(MINT);
await funder.topUp(50);
await new IndexFunder({ payer: await ChannelPayer.load(funder), index, event }).place(node.url);
const offer = parseNodeOffer(await node.offer())!;
const pins = pinsFromTags(offer.event.tags, pinScope(offer.event)).get(node.url)!;
const free = { pay: async () => ({ token: '', refund: async () => false }) };

const clients = await Promise.all(
  Array.from({ length: Number(a.searchers) }, async (_, c) => {
    const addr = `127.0.0.${40 + c}`;
    const ohttp = new OhttpClient({ relay: relay.url, fetch: fetchFrom(addr), keys: { [`${node.url}${GATEWAY_PATH}`]: pins }, check: 'off' });
    const client = new DSearchClient({ commitment: parseIndexEvent(event)!, nodes: [offer], wallet: free, mode: 'query', fetch: ohttp.fetch.bind(ohttp) });
    await client.load();
    return client;
  }),
);
const r = rng(5);
console.log(`${clients.length} searchers, each from its own address, searching at random (Poisson) times.\n`);
console.log('| searches/s at the node | searches | joined right: latest arrival before | joined right: in order | relay arrival to node, median |');
console.log('|---|---|---|---|---|');
for (const rate of a.rates!.split(',').map(Number)) {
  nodeRecs.length = relayRecs.length = 0;
  const count = Math.min(Number(a.max), Math.max(40, Math.round(rate * Number(a.seconds))));
  const running: Promise<unknown>[] = [];
  let t = performance.now();
  for (let i = 0; i < count; i++) {
    t += -Math.log(1 - r()) * (1000 / rate);
    const wait = t - performance.now();
    if (wait > 0) await new Promise((res) => setTimeout(res, wait));
    const c = Math.floor(r() * clients.length);
    running.push(clients[c]!.search(`zq${c}q${i}`));
  }
  await Promise.all(running);
  // Ground truth: each lookup carries its searcher's own made-up word.
  const truth = (body: string) => `127.0.0.${40 + Number(/zq(\d+)q/.exec(body)?.[1])}`;
  const rel = [...relayRecs].sort((x, y) => x.arrived - y.arrived);
  const nod = [...nodeRecs].sort((x, y) => x.at - y.at);
  let latest = 0;
  let inOrder = 0;
  let lookups = 0;
  const delays: number[] = [];
  nod.forEach((n, i) => {
    if (!/zq\d+q/.test(n.body)) return;
    lookups++;
    const before = rel.filter((x) => x.arrived <= n.at).at(-1);
    if (before?.from === truth(n.body)) latest++;
    if (rel.length === nod.length && rel[i]!.from === truth(n.body)) inOrder++;
    if (before) delays.push(n.at - before.arrived);
  });
  delays.sort((x, y) => x - y);
  const pct = (x: number) => `${((100 * x) / Math.max(1, lookups)).toFixed(1)}%`;
  console.log(`| ${rate} | ${lookups} | ${pct(latest)} | ${rel.length === nod.length ? pct(inOrder) : 'counts differ'} | ${(delays[Math.floor(delays.length / 2)] ?? 0).toFixed(2)} ms |`);
}
await node.close();
await relay.close();
await rm(root, { recursive: true, force: true });
process.exit(0);
