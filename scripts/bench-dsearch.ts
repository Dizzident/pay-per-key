/**
 * Distributed search at scale (docs/DISTRIBUTED_SEARCH.md): the index and its
 * shards at 10k, 100k and 1M videos, and each way of searching it through an
 * OHTTP relay, against today's on-device search.
 *
 * For each catalogue size it:
 *   1. makes a synthetic catalogue of signed video events
 *      (scripts/lib/dsearch-synth.ts) and builds the index, or loads the one
 *      built before (out/dsearch-bench/<n>/);
 *   2. reports the index: entries, shards and their sizes (and padded),
 *      packs, the manifest, the largest entries, the build time;
 *   3. runs the 'bucket' intersection check offline: from the shards a
 *      search fetched, how many words could it have been? (The mode is no
 *      longer offered; this measurement is why, kept as the record.)
 *   4. starts a search node and an OHTTP relay, each in its own process (so
 *      their CPU is their own), places the index on the node, and searches
 *      through the relay in each mode at each latency: time per search,
 *      requests, bytes either way, sats paid, the node's and relay's CPU;
 *   5. for comparison, today's on-device search (LocalIndex) over the same
 *      events: what it must download, and its time per search.
 *
 * With --update 0.01, the catalogue has 1% more videos, newer than the rest:
 * version 1 indexes the others, version 2 appends those (one new segment),
 * and the network run also updates a 'full' copy from version 1 to 2 with
 * the packs it holds: what the update fetches, against the whole index.
 *
 * Usage: tsx scripts/bench-dsearch.ts [--sizes 10000,100000,1000000] [--latency 0,50]
 *          [--queries 20] [--modes query,full] [--stats-only] [--no-full-above 2000000]
 *          [--doc-only] (also: which words fit the document shards alone; slow at 1M)
 *          [--free] (nodes charge nothing: their CPU without the payments)
 *          [--update 0.01] (also version 2 with 1% newer videos appended)
 * Needs the test mint on :3338 (or PPK_MINT). Node needs a big heap at 1M:
 *   NODE_OPTIONS=--max-old-space-size=16384
 */
import { fork, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  IndexBuilder, decodeEntry, entryTerm, indexEvent, parseQuery, shardOf, splitRecords,
  type BuiltIndex, type Manifest,
} from '../src/tube/dsearch/index.ts';
import type { VideoInfo } from '../src/tube/nostr.ts';
import { synthCatalogue, rng } from './lib/dsearch-synth.ts';
import { bucketCandidates, docShardSignature } from '../src/tube/dsearch/inference.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const OUT = join(HERE, '..', 'out', 'dsearch-bench');
const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
/** Packs are cut below one OHTTP message (16 MiB) so a full copy can go through the relay. */
const PACK_BYTES = 8 * 1024 * 1024;

const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};
const med = (xs: number[]) => pct(xs, 50);
const mb = (b: number) => `${(b / 1e6).toFixed(b < 1e7 ? 2 : 1)} MB`;
const kb = (b: number) => (b < 1e6 ? `${(b / 1e3).toFixed(1)} KB` : mb(b));

// ------------------------------------------------------------------ building (or loading) an index

interface Stored {
  n: number;
  buildMs: number;
  manifestSha: string;
  eventJson: string;
  publisherSk: string;
  /** Queries for this catalogue (sampled from the same word distribution as the text). */
  queries: string[];
  /** Raw event bytes (what on-device search must download: every listing). */
  eventBytes: number;
  /** With --update: version 2, the newest `m` videos appended. */
  next?: { m: number; buildMs: number; manifestSha: string; eventJson: string; eventBytes: number };
}

/** An index from its manifest and its packs (stored by sha256). */
async function loadIndex(dir: string, file: string, sha: string): Promise<BuiltIndex> {
  const manifest = JSON.parse(await readFile(join(dir, file), 'utf8')) as Manifest;
  const packs: Uint8Array[] = [];
  for (const p of manifest.packs) packs.push(new Uint8Array(await readFile(join(dir, 'packs', `${p[0]}.bin`))));
  const slice = (r: Manifest['segments'][number]['termShards'][number]) => packs[r[4]]!.subarray(r[5], r[5] + r[3]);
  return { manifest, manifestSha: sha, segments: manifest.segments.map((g) => ({ termShards: g.termShards.map(slice), docShards: g.docShards.map(slice) })), packs };
}
async function saveIndex(dir: string, file: string, index: BuiltIndex) {
  await mkdir(join(dir, 'packs'), { recursive: true });
  await writeFile(join(dir, file), JSON.stringify(index.manifest));
  for (let i = 0; i < index.packs.length; i++) {
    const f = join(dir, 'packs', `${index.manifest.packs[i]![0]}.bin`);
    if (!existsSync(f)) await writeFile(f, index.packs[i]!);
  }
}

async function buildOrLoad(n: number, update = 0): Promise<{ index: BuiltIndex; next?: BuiltIndex; meta: Stored; dir: string }> {
  const m = Math.round(n * update);
  const dir = join(OUT, m ? `${n}-u${m}` : String(n));
  const metaFile = join(dir, 'meta.json');
  if (existsSync(metaFile)) {
    const meta = JSON.parse(await readFile(metaFile, 'utf8')) as Stored;
    const index = await loadIndex(dir, 'manifest.json', meta.manifestSha);
    const next = meta.next ? await loadIndex(dir, 'manifest-2.json', meta.next.manifestSha) : undefined;
    return { index, next, meta, dir };
  }
  await mkdir(dir, { recursive: true });
  // n + m videos, newest first: the newest m arrive in version 2, the other n are version 1.
  const syn = synthCatalogue(n + m);
  const fresh: VideoInfo[] = [];
  for (let i = 0; i < m; i++) fresh.push(syn.video(i));
  const b = new IndexBuilder({ packBytes: PACK_BYTES, createdAt: 1_790_000_000 });
  const t0 = performance.now();
  let eventBytes = 0;
  for (let i = m; i < n + m; i++) {
    const v = syn.video(i);
    eventBytes += JSON.stringify(v.event).length;
    b.add(v, syn.names.get(v.pubkey) ?? '');
    if (i && i % 100_000 === 0) console.error(`  ${n}: ${i} added (${((performance.now() - t0) / 1000).toFixed(0)} s)`);
  }
  const index = b.finish();
  const buildMs = performance.now() - t0;
  // Queries: one to three words from the text's own distribution (popular words are searched more), plus a few prefixes.
  const r = rng(99);
  const queries: string[] = [];
  while (queries.length < 60) {
    const k = r() < 0.5 ? 1 : r() < 0.7 ? 2 : 3;
    const ws = Array.from({ length: k }, () => syn.sampleWord());
    if (r() < 0.2) ws[ws.length - 1] = ws.at(-1)!.slice(0, Math.max(2, ws.at(-1)!.length - 2));
    queries.push(ws.join(' '));
  }
  const publisherSk = bytesToHex(generateSecretKey());
  const ev = indexEvent('videos', index.manifest, publisherSk, 1_790_000_100);
  const meta: Stored = { n, buildMs, manifestSha: index.manifestSha, eventJson: JSON.stringify(ev), publisherSk, queries, eventBytes };
  await saveIndex(dir, 'manifest.json', index);
  let next: BuiltIndex | undefined;
  if (m) {
    const t1 = performance.now();
    const u = new IndexBuilder({ packBytes: PACK_BYTES, createdAt: 1_790_001_000, previous: index });
    for (const v of fresh) u.add(v, syn.names.get(v.pubkey) ?? '');
    next = u.finish();
    const ev2 = indexEvent('videos', next.manifest, publisherSk, 1_790_001_100);
    meta.next = { m, buildMs: performance.now() - t1, manifestSha: next.manifestSha, eventJson: JSON.stringify(ev2), eventBytes: fresh.reduce((t, v) => t + JSON.stringify(v.event).length, 0) };
    await saveIndex(dir, 'manifest-2.json', next);
  }
  await writeFile(metaFile, JSON.stringify(meta));
  return { index, next, meta, dir };
}

// ------------------------------------------------------------------ the index itself

function indexStats(index: BuiltIndex, meta: Stored) {
  const m = index.manifest;
  const tsz = m.segments.flatMap((g) => g.termShards.map((r) => r[3]));
  const dsz = m.segments.flatMap((g) => g.docShards.map((r) => r[3]));
  const total = m.packs.reduce((t, p) => t + p[1], 0);
  // The largest entries (they decide the padded term-shard size).
  const big: { term: string; bytes: number; docs: number }[] = [];
  for (const f of index.segments.flatMap((g) => g.termShards))
    for (const rec of splitRecords(f))
      if (big.length < 5 || rec.length > big.at(-1)!.bytes) {
        big.push({ term: entryTerm(rec), bytes: rec.length, docs: decodeEntry(rec).docs.length });
        big.sort((a, b) => b.bytes - a.bytes);
        big.length = Math.min(big.length, 5);
      }
  return {
    docs: m.docs,
    terms: m.terms,
    segments: m.segments.length,
    termShards: tsz.length,
    termShardBytes: { p50: med(tsz), p90: pct(tsz, 90), p99: pct(tsz, 99), max: Math.max(...tsz) },
    docShards: dsz.length,
    docShardBytes: { p50: med(dsz), max: Math.max(...dsz) },
    pad: { term: Math.max(...tsz), doc: Math.max(...dsz) },
    termBytes: tsz.reduce((a, b) => a + b, 0),
    docBytes: dsz.reduce((a, b) => a + b, 0),
    /** What every term shard cost to fetch in the dropped 'bucket' mode: padded to the largest. */
    termShardsPadded: Math.max(...tsz) * tsz.length,
    packs: m.packs.length,
    indexBytes: total,
    manifestBytes: JSON.stringify(m).length,
    eventBytes: meta.eventBytes,
    largest: big,
    buildS: meta.buildMs / 1000,
  };
}

// ------------------------------------------------------------------ the 'bucket' intersection check (offline; the mode is dropped)

/**
 * What a node serving the dropped 'bucket' mode could work out (src/tube/dsearch/inference.ts):
 * it sees which term shard and which document shards a one-word search
 * fetched. `consistent`: the words of that term shard that would have made
 * the client fetch exactly those document shards (1: the node has the word).
 * `docOnly`: the words of the whole index that fit the document shards alone
 * (what a second node serving only document shards could work out).
 */
function intersection(index: BuiltIndex, queries: string[], docOnly: boolean) {
  const m = index.manifest;
  const S = m.segments[0]!.termShards.length;
  const recsOf = (s: number) => splitRecords(index.segments[0]!.termShards[s]!);
  let bySig: Map<string, number> | undefined;
  if (docOnly) {
    bySig = new Map();
    for (let s = 0; s < S; s++)
      for (const r of recsOf(s)) {
        const sig = docShardSignature(m, entryTerm(r), decodeEntry(r));
        bySig.set(sig, (bySig.get(sig) ?? 0) + 1);
      }
  }
  const out: { query: string; candidates: number; consistent: number; docOnly?: number }[] = [];
  for (const query of queries) {
    const q = parseQuery(query);
    if (q.lookups.length !== 1) continue;
    const w = q.lookups[0]!;
    const all = recsOf(shardOf(w, S));
    const own = all.find((r) => entryTerm(r) === w);
    if (!own) continue;
    const sig = docShardSignature(m, w, decodeEntry(own));
    const words = bucketCandidates(m, all, sig ? sig.split(',').map(Number) : []);
    out.push({ query, candidates: all.length, consistent: words.length, ...(bySig && { docOnly: bySig.get(sig) ?? 0 }) });
  }
  return out;
}

// ------------------------------------------------------------------ processes: the node and the relay

interface Child {
  proc: ChildProcess;
  url: string;
  ask: (cmd: string, arg?: unknown) => Promise<any>;
}
async function startChild(role: 'node' | 'relay', opts: Record<string, unknown>): Promise<Child> {
  const proc = fork(fileURLToPath(import.meta.url), ['--child', role, JSON.stringify(opts)], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  let seq = 0;
  const waiting = new Map<number, (v: unknown) => void>();
  proc.on('message', (m: { id: number; value: unknown }) => waiting.get(m.id)?.(m.value));
  const ask = (cmd: string, arg?: unknown) =>
    new Promise<any>((resolve) => {
      const id = ++seq;
      waiting.set(id, resolve);
      proc.send({ id, cmd, arg });
    });
  const url = (await ask('url')) as string;
  return { proc, url, ask };
}

async function childMain(role: string, opts: Record<string, any>) {
  let url = '';
  let close: () => Promise<void> = async () => {};
  let extra: () => unknown = () => ({});
  if (role === 'relay') {
    const { startOhttpRelay } = await import('../src/lib/ohttp-relay.ts');
    const r = await startOhttpRelay({ port: opts.port ?? 0, hopDelayMs: opts.hop || undefined });
    url = r.url;
    close = r.close;
    extra = () => r.stats();
  } else {
    const { startSearchNode } = await import('../src/tube/dsearch/node.ts');
    const { newSecpKey } = await import('../src/lib/locked.ts');
    const n = await startSearchNode({
      name: 'bench-node', dir: opts.dir, nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, mintUrl: opts.mint,
      prices: opts.prices, storage: { pricePerGBMonth: 10, periodSec: 86_400, capacityBytes: 64e9, maxBytes: 64e9 },
    });
    url = n.url;
    close = n.close;
    extra = () => ({ stats: n.stats });
    (globalThis as any).__offer = n.offer;
  }
  process.on('message', async (m: { id: number; cmd: string; arg: unknown }) => {
    let value: unknown;
    if (m.cmd === 'url') value = url;
    else if (m.cmd === 'cpu') {
      const c = process.cpuUsage();
      value = { cpuMs: (c.user + c.system) / 1000, rss: process.memoryUsage().rss, ...(extra() as object) };
    } else if (m.cmd === 'offer') value = await (globalThis as any).__offer();
    else if (m.cmd === 'close') {
      await close();
      value = true;
      setTimeout(() => process.exit(0), 50);
    }
    process.send!({ id: m.id, value });
  });
}

// ------------------------------------------------------------------ main

if (process.argv[2] === '--child') {
  await childMain(process.argv[3]!, JSON.parse(process.argv[4]!));
} else {
  const { values: a } = parseArgs({
    options: {
      sizes: { type: 'string', default: '10000,100000,1000000' },
      latency: { type: 'string', default: '0,50' },
      queries: { type: 'string', default: '20' },
      modes: { type: 'string', default: 'query,full' },
      'stats-only': { type: 'boolean', default: false },
      'doc-only': { type: 'boolean', default: false },
      free: { type: 'boolean', default: false },
      'no-full-above': { type: 'string', default: '2000000' },
      hop: { type: 'string', default: '0' },
      update: { type: 'string', default: '0' },
    },
  });
  const report: Record<string, unknown> = {};
  for (const n of a.sizes!.split(',').map(Number)) {
    console.error(`== ${n} videos`);
    const { index, next, meta, dir } = await buildOrLoad(n, Number(a.update));
    const stats = indexStats(index, meta);
    console.log(JSON.stringify({ n, index: stats }));
    if (next) {
      // The update: which packs version 2 adds, against the whole index.
      const had = new Set(index.manifest.packs.map((p) => p[0]));
      const added = next.manifest.packs.filter((p) => !had.has(p[0]));
      const update = {
        videos: meta.next!.m, buildS: meta.next!.buildMs / 1000, segments: next.manifest.segments.length,
        kept: next.manifest.packs.length - added.length, packsAdded: added.length, bytesAdded: added.reduce((t, p) => t + p[1], 0),
        indexBytes: next.manifest.packs.reduce((t, p) => t + p[1], 0), manifestBytes: JSON.stringify(next.manifest).length,
      };
      console.log(JSON.stringify({ n, update }));
      report[`${n}-update`] = update;
    }
    const inter = intersection(index, meta.queries, a['doc-only']!);
    const uniq = inter.filter((x) => x.consistent === 1).length;
    const docOnly = inter.filter((x) => x.docOnly !== undefined);
    console.log(JSON.stringify({ n, intersection: { oneWordQueries: inter.length, identified: uniq, medianCandidates: med(inter.map((x) => x.candidates)), medianConsistent: med(inter.map((x) => x.consistent)), ...(docOnly.length && { docOnlyIdentified: docOnly.filter((x) => x.docOnly === 1).length, docOnlyMedian: med(docOnly.map((x) => x.docOnly!)), docOnlyWithin5: docOnly.filter((x) => x.docOnly! <= 5).length }) } }));
    report[n] = { index: stats, intersection: inter };
    if (a['stats-only']) continue;
    const { runNetwork } = await import('./bench-dsearch-net.ts');
    report[`${n}-net`] = await runNetwork({ n, index, next, meta, dir, latencies: a.latency!.split(',').map(Number), queries: Number(a.queries), modes: a.modes!.split(',') as never, full: n <= Number(a['no-full-above']), hop: Number(a.hop), mint: MINT, startChild, free: a.free! });
  }
  await mkdir(OUT, { recursive: true });
  await writeFile(join(OUT, `report-${Date.now()}.json`), JSON.stringify(report, null, 1));
}

export { mb, kb, med, pct };
export type { Child, Stored };
