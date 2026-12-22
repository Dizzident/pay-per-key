/**
 * The network half of scripts/bench-dsearch.ts: a search node and an OHTTP
 * relay in their own processes, the client here, through the relay, with a
 * delay added to each of its requests (as the browser's network emulation
 * does). Also today's on-device search over the same events.
 */
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { GATEWAY_PATH, OhttpClient, pinScope, pinsFromTags, directFetch } from '../src/lib/ohttp.ts';
import { DSearchClient, parseNodeOffer, type Mode } from '../src/tube/dsearch/client.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import { decodeDoc, parseIndexEvent, splitRecords, type BuiltIndex } from '../src/tube/dsearch/index.ts';
import { LocalIndex } from '../src/tube/search-index.ts';
import { parseVideo, type VideoInfo } from '../src/tube/nostr.ts';
import type { Child, Stored } from './bench-dsearch.ts';

const PRICES = { lookup: 1, docs: 1, shard: 1, pack: 1 };
const med = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : 0);
const p90 = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.9))]! : 0);

export async function runNetwork(a: {
  n: number; index: BuiltIndex; meta: Stored; dir: string; latencies: number[]; queries: number; modes: Mode[]; full: boolean; hop: number; mint: string;
  startChild: (role: 'node' | 'relay', o: Record<string, unknown>) => Promise<Child>;
  free?: boolean;
}) {
  const out: Record<string, unknown> = {};
  const nodeDir = join(a.dir, 'node-run');
  await rm(nodeDir, { recursive: true, force: true });
  await mkdir(nodeDir, { recursive: true });
  const node = await a.startChild('node', { dir: nodeDir, mint: a.mint, prices: a.free ? { lookup: 0, docs: 0, shard: 0, pack: 0 } : PRICES });
  const relay = await a.startChild('relay', { hop: a.hop });
  try {
    const event = JSON.parse(a.meta.eventJson);
    const t0 = performance.now();
    const fw = await ViewerWallet.open(a.mint);
    await new IndexFunder({ payer: await ChannelPayer.load(fw), index: a.index, event }).place(node.url);
    out.placeS = (performance.now() - t0) / 1000;
    const offer = parseNodeOffer(await node.ask('offer'))!;
    const pins = pinsFromTags(offer.event.tags, pinScope(offer.event)).get(node.url)!;
    const commitment = parseIndexEvent(event)!;
    const cpu = async () => {
      const [x, y] = [await node.ask('cpu'), await relay.ask('cpu')];
      return { node: x.cpuMs as number, nodeRss: x.rss as number, relay: (y.cpuUserMs + y.cpuSystemMs) as number, relayIn: y.bytesIn as number, relayOut: y.bytesOut as number };
    };
    const queries = a.meta.queries.slice(0, a.queries);
    for (const latency of a.latencies) {
      const slow: typeof fetch = latency ? async (i, init) => (await new Promise((r) => setTimeout(r, latency)), directFetch(i, init)) : directFetch;
      for (const mode of a.modes) {
        if (mode === 'full' && !a.full) continue;
        const wallet = await ViewerWallet.open(a.mint);
        await wallet.topUp(mode === 'full' ? a.index.manifest.packs.length * 3 + 50 : 4000);
        const ohttp = new OhttpClient({ relay: relay.url, fetch: slow, keys: { [`${node.url}${GATEWAY_PATH}`]: pins }, check: 'off' });
        const c = new DSearchClient({ commitment, nodes: [offer], wallet, mode, fetch: ohttp.fetch.bind(ohttp) });
        const r: Record<string, unknown> = {};
        // The session's start: the manifest (the same for everyone).
        let c0 = await cpu();
        let s0 = { ...c.stats };
        let t = performance.now();
        await c.load();
        r.manifest = { ms: performance.now() - t, bytes: c.stats.bytesDown - s0.bytesDown };
        if (mode === 'full') {
          c0 = await cpu();
          s0 = { ...c.stats };
          t = performance.now();
          const { bytes } = await c.sync();
          const c1 = await cpu();
          r.sync = { s: (performance.now() - t) / 1000, bytes, requests: c.stats.requests - s0.requests, paid: c.stats.paid - s0.paid, nodeCpuMs: c1.node - c0.node, relayCpuMs: c1.relay - c0.relay, relayBytes: c1.relayIn - c0.relayIn + c1.relayOut - c0.relayOut };
        }
        const per: { ms: number; requests: number; up: number; down: number; paid: number; nodeCpuMs: number; relayCpuMs: number; relayBytes: number; hits: number }[] = [];
        for (const q of queries) {
          c0 = await cpu();
          s0 = { ...c.stats };
          t = performance.now();
          const res = await c.search(q);
          const ms = performance.now() - t;
          const c1 = await cpu();
          per.push({ ms, requests: c.stats.requests - s0.requests, up: c.stats.bytesUp - s0.bytesUp, down: c.stats.bytesDown - s0.bytesDown, paid: c.stats.paid - s0.paid, nodeCpuMs: c1.node - c0.node, relayCpuMs: c1.relay - c0.relay, relayBytes: c1.relayIn - c0.relayIn + c1.relayOut - c0.relayOut, hits: res.hits.length });
        }
        const col = (k: keyof (typeof per)[number]) => per.map((x) => x[k]);
        r.search = Object.fromEntries((['ms', 'requests', 'up', 'down', 'paid', 'nodeCpuMs', 'relayCpuMs', 'relayBytes', 'hits'] as const).map((k) => [k, { med: med(col(k)), p90: p90(col(k)), max: Math.max(...col(k)) }]));
        out[`${mode}@${latency}`] = r;
        console.log(JSON.stringify({ n: a.n, mode, latency, ...r }));
      }
    }
    out.nodeFinal = await cpu();
  } finally {
    await node.ask('close');
    await relay.ask('close');
    node.proc.kill();
    relay.proc.kill();
  }
  // Today's on-device search, over the same events (its index grows with every listing).
  out.onDevice = onDevice(a.index, a.meta, a.queries);
  console.log(JSON.stringify({ n: a.n, onDevice: out.onDevice }));
  return out;
}

function onDevice(index: BuiltIndex, meta: Stored, q: number) {
  const t0 = performance.now();
  const local = new LocalIndex(Number.MAX_SAFE_INTEGER);
  // Creators' names first (setting one rescans every document), then the documents.
  const names = new Map<string, string>();
  for (const f of index.docShards) for (const rec of splitRecords(f)) {
    const d = decodeDoc(rec);
    if (d.n) names.set(d.e.pubkey, d.n);
  }
  for (const [pk, name] of names) local.setName(pk, name);
  let batch: VideoInfo[] = [];
  for (const f of index.docShards)
    for (const rec of splitRecords(f)) {
      batch.push(parseVideo(decodeDoc(rec).e)!);
      if (batch.length >= 10_000) local.add(batch), (batch = []);
    }
  local.add(batch);
  const loadS = (performance.now() - t0) / 1000;
  const ms: number[] = [];
  for (const query of meta.queries.slice(0, q)) {
    const t = performance.now();
    local.search(query, 20);
    ms.push(performance.now() - t);
  }
  return { download: meta.eventBytes, loadS, searchMs: { med: med(ms), p90: p90(ms), max: Math.max(...ms) }, heapMB: Math.round(process.memoryUsage().heapUsed / 1e6) };
}
