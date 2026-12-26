/**
 * Network privacy cost (GAPS V1, D9): the player's work, direct and through
 * an Oblivious HTTP relay, at a simulated latency per request.
 *
 * Runs its own small network (not the demo): a Blossom mirror and a key
 * server with their own gateways, a gateway in front of the test mint, and
 * the relay in a separate process (so its CPU can be measured on its own).
 * The viewer runs in a worker thread with its own fetch: the KeySession the
 * browser uses, buying keys per segment with fresh ecash (the default mode).
 * It publishes two of the demo's videos the first time: "Conway's Game of
 * Life" (1.4–4.3 MB segments) and "Why I publish without a platform" (71 KB).
 *
 * What it reports, medians over the runs:
 *   - first key: from the click (manifest, the key server's terms, segment 0
 *     fetched and checked, paid, key checked) to the first key, the browser
 *     player's first frame without the decoder;
 *   - each key request and each segment request (request to answer);
 *   - each segment fetched, paid and checked (the player's own figure);
 *   - the relay's CPU and bytes per run, read from its /stats.
 *
 * Three ways through the relay are compared with direct: gateway keys
 * fetched through the relay on first contact ("fetched", unauthenticated, as
 * before GAPS V1's pinning), pinned in the signed records read before the
 * click ("pinned", the default; the consistency check runs alongside), and
 * pinned with the first request to each gateway waiting for its check
 * ("pinned-first").
 *
 * Usage: tsx scripts/bench-ohttp.ts [--runs 5] [--latency 0,50] [--hop 0] [--batch 1] [--paced]
 *   --hop: extra ms on the relay-to-gateway hop (the browser emulation adds latency only to the viewer's own requests)
 *   --batch: buy each key with the next ones (n keys per burst), to blur the timing the key server sees
 *   --only direct,fetched,pinned,pinned-first (default: the first three), --video <part of a title>: run less
 *   --paced: ask for keys when a player keeping 8 s buffered would, and print when the key server saw them
 * Needs the test mint (npm run mint:start) and ffmpeg.
 */
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { Manifest, SignedManifest } from '../src/lib/manifest.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';

type Via = 'direct' | 'fetched' | 'pinned' | 'pinned-first';
type Job = { manifestUrl: string; mint: string; mintGateway: string; relay?: string; via: Via; keys: Record<string, { config: string; expires: number }[]>; latency: number; batch: number; paced: boolean };
type RunResult = { firstKeyMs: number; keyReqMs: number[]; paidReqMs: number[]; segReqMs: number[]; segMs: number[]; keyTimes: number[]; viaRelay: number; bytesDown: number; direct: number; keyFetches: number; keys: number; spent: number };

if (!isMainThread) {
  // ------------------------------------------------------------ the viewer (worker thread)
  const job = workerData as Job;
  const { verifyManifest, segmentAt } = await import('../src/lib/manifest.ts');
  const { ViewerWallet } = await import('../src/lib/viewer-wallet.ts');
  const { KeySession } = await import('../src/web/session.ts');
  const { installOhttp } = await import('../src/lib/ohttp.ts');
  const native = globalThis.fetch.bind(globalThis);
  // Emulated latency on every request this viewer makes (like the browser's network emulation).
  const slow: typeof fetch = job.latency ? async (i, init) => (await new Promise((r) => setTimeout(r, job.latency)), native(i, init)) : native;
  globalThis.fetch = slow;
  // 'fetched': gateway keys from the relay on first contact (unauthenticated: before GAPS V1's pinning);
  // 'pinned': from the signed records read before the click (no key fetch; consistency checked in the background);
  // 'pinned-first': pinned, and the first request to each gateway waits for its consistency check.
  const ohttp = job.relay
    ? installOhttp({
        relay: job.relay,
        gateways: { [new URL(job.mint).origin]: job.mintGateway },
        mode: 'require',
        fetch: slow,
        warm: [job.mint, job.manifestUrl],
        ...(job.via === 'fetched' ? { unpinned: 'relay' as const } : { keys: job.keys, check: job.via === 'pinned-first' ? ('first' as const) : ('background' as const) }),
      })
    : undefined;
  // Outermost: time requests as the app makes them (through the relay or not).
  const routed = globalThis.fetch;
  const keyReqMs: number[] = [];
  const paidReqMs: number[] = [];
  const segReqMs: number[] = [];
  const keyTimes: number[] = [];
  let t0 = 0;
  globalThis.fetch = async (i, init) => {
    const url = i instanceof Request ? i.url : String(i);
    const s = performance.now();
    const res = await routed(i, init);
    // A key: its 402 challenge, then the paid request (which waits for the key server's own swap at the mint).
    const paid = new Headers(i instanceof Request ? i.headers : init?.headers).has('X-Cashu');
    if (/\/key\/\d+$/.test(url)) ((paid ? paidReqMs : keyReqMs).push(performance.now() - s), keyTimes.push(Math.round(s - t0)));
    else if (/\/[0-9a-f]{64}$/.test(url)) segReqMs.push(performance.now() - s);
    return res;
  };

  // Before the click: the app has its wallet open (and topped up) when the page loads, and the mint's and mirrors' gateway keys.
  const wallet = await ViewerWallet.open(job.mint);
  await wallet.topUp(30);
  keyReqMs.length = paidReqMs.length = segReqMs.length = 0;
  const before = { ...(ohttp?.client.stats ?? { viaRelay: 0, bytesDown: 0, direct: 0, keyFetches: 0 }) };

  t0 = performance.now();
  const signed = (await (await fetch(job.manifestUrl)).json()) as SignedManifest;
  const check = verifyManifest(signed);
  if (!check.ok) throw new Error(check.reason);
  const m: Manifest = check.manifest;
  // The app asks the key server's terms once (which mints it takes) before playing.
  void (await fetch(`${m.keyServer}/content/${m.contentId}/key/0`)).body?.cancel();
  const segMs: number[] = [];
  const s = new KeySession(m, job.manifestUrl, wallet, {
    budget: 20,
    mode: 'online',
    // Hash-addressed on the mirror, as the app asks for them.
    sources: (i, l) => [new URL(`/${segmentAt(m, l, i)!.cipherSha256}`, job.manifestUrl).href],
    onEvent: (e) => {
      if (e.type === 'segment' && e.state === 'verified' && e.ms !== undefined) segMs.push(e.ms);
    },
  });
  await s.buyKey(0);
  const firstKeyMs = performance.now() - t0;
  // The rest, one after another, as playback asks for them: as fast as they come, or
  // (--paced) when a player keeping 8 s buffered would ask, to show the timing a key server sees.
  const tFirst = performance.now();
  for (let i = 1; i < m.segments.length; i++) {
    if (job.paced) await new Promise((r) => setTimeout(r, Math.max(0, tFirst + (i - 2) * 4000 - performance.now())));
    const batch = job.batch > 1 && (i - 1) % job.batch === 0 ? Array.from({ length: Math.min(job.batch, m.segments.length - i) }, (_, k) => s.buyKey(i + k)) : [s.buyKey(i)];
    await Promise.all(batch);
  }
  const after = ohttp?.client.stats ?? { viaRelay: 0, bytesDown: 0, direct: 0, keyFetches: 0 };
  const r: RunResult = { firstKeyMs, keyReqMs, paidReqMs, segReqMs, segMs, keyTimes, viaRelay: after.viaRelay - before.viaRelay, bytesDown: after.bytesDown - before.bytesDown, direct: after.direct - before.direct, keyFetches: after.keyFetches, keys: s.keys.size, spent: s.spent };
  parentPort!.postMessage(r);
} else {
  // ------------------------------------------------------------ the network (main thread)
  const { values: a } = parseArgs({ options: { runs: { type: 'string', default: '5' }, latency: { type: 'string', default: '0,50' }, hop: { type: 'string', default: '0' }, batch: { type: 'string', default: '1' }, paced: { type: 'boolean', default: false }, only: { type: 'string' }, video: { type: 'string' }, root: { type: 'string', default: 'out/bench-ohttp' } } });
  const { defaultGateway, fetchGatewayPins } = await import('../src/lib/ohttp.ts');
  if (!(await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false))) {
    console.error(`No mint at ${MINT}: npm run mint:start`);
    process.exit(1);
  }
  const { startBlossom } = await import('../src/tube/blossom.ts');
  const { startKeyServer } = await import('../src/lib/keyserver.ts');
  const { startOhttpGateway } = await import('../src/lib/ohttp-gateway.ts');
  const { startRelay } = await import('../src/tube/relay.ts');
  const { RelayPool } = await import('../src/tube/nostr.ts');
  const { creatorDir, loadOrCreateCreator, publishVideo } = await import('../src/tube/publish.ts');
  const { DEMO } = await import('../src/tube/demo-content.ts');

  const root = a.root!;
  await mkdir(root, { recursive: true });
  const mirror = await startBlossom({ name: 'Bench mirror', dir: join(root, 'mirror') });
  const { creator } = await loadOrCreateCreator(root, 'Bench Creator', '', 17481);
  const ks = await startKeyServer({ outDir: creatorDir(root, creator.slug), mintUrl: MINT, port: creator.keyServerPort, locked: { privkey: creator.lockSk } });
  const mintGw = await startOhttpGateway({ targets: [MINT], keyFile: join(root, 'mint-gateway.key') });
  const marker = join(root, 'published.json');
  let videos = await readFile(marker, 'utf8').then((t) => JSON.parse(t) as { title: string; manifestSha256: string }[], () => undefined);
  if (!videos) {
    const nostr = await startRelay({ name: 'bench' });
    const pool = new RelayPool([nostr.url]);
    videos = [];
    const all = DEMO.flatMap((d) => d.videos);
    for (const title of ["Conway's Game of Life, from a random soup", 'Why I publish without a platform']) {
      const v = all.find((x) => x.title === title)!;
      const pub = await publishVideo(creator, { generate: { source: v.source, seconds: v.seconds, tone: v.tone }, title: v.title, summary: '', hashtags: [], pricePerSegment: 1, mint: MINT, blossoms: [mirror.url], relays: pool, root });
      videos.push({ title, manifestSha256: pub.manifestSha256 });
    }
    pool.close();
    await nostr.close();
    await writeFile(marker, JSON.stringify(videos));
  }

  // The relay: a separate process, as a separate operator would run it.
  const relayPort = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const port = (probe.address() as { port: number }).port;
      probe.close(() => resolve(port));
    });
  });
  const relayUrl = `http://127.0.0.1:${relayPort}`;
  const relayProc = spawn(process.execPath, [...process.execArgv, fileURLToPath(new URL('../src/cli/ohttp-relay.ts', import.meta.url)), '--open-stats', '--port', String(relayPort), '--hop-delay-ms', a.hop!], { stdio: 'ignore' });
  process.on('exit', () => relayProc.kill());
  for (let i = 0; i < 100 && !(await fetch(`${relayUrl}/stats`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 100));
  if (relayProc.exitCode !== null) throw new Error('the relay did not start');
  const relayStats = async () => (await (await fetch(`${relayUrl}/stats`)).json()) as { requests: number; bytesIn: number; bytesOut: number; cpuUserMs: number; cpuSystemMs: number };

  const med = (xs: number[]) => {
    const s = [...xs].sort((p, q) => p - q);
    return s.length ? s[Math.floor(s.length / 2)]! : NaN;
  };
  const runs = Number(a.runs);
  const batch = Number(a.batch);
  console.log(`${runs} runs each (medians), online mode (fresh ecash per key)${batch > 1 ? `, keys bought ${batch} at a time` : ''}; relay-to-gateway hop +${a.hop} ms; mirror ${mirror.url}, key server ${ks.url}`);
  for (const v of videos.filter((x) => !a.video || x.title.includes(a.video!))) {
    const manifest = ((await (await fetch(`${mirror.url}/${v.manifestSha256}.json`)).json()) as SignedManifest).manifest;
    const sizes = await Promise.all(manifest.segments.map(async (sg) => Number((await fetch(`${mirror.url}/${sg.cipherSha256}`, { method: 'HEAD' })).headers.get('content-length'))));
    console.log(`\n"${v.title}": ${manifest.segments.length} segments of ${Math.min(...sizes) / 1000 | 0}–${Math.max(...sizes) / 1000 | 0} kB`);
    for (const latency of a.latency!.split(',').map(Number)) {
      const vias = (a.only ? a.only.split(',') : ['direct', 'fetched', 'pinned']) as Via[];
      // What the signed records pin (the video event: key server and mirror; the site: the mint's gateway).
      const keys = Object.fromEntries(await Promise.all([defaultGateway(new URL(ks.url).origin), defaultGateway(new URL(mirror.url).origin), mintGw.gateway].map(async (g) => [g, await fetchGatewayPins(g)] as const)));
      const rs = new Map(vias.map((v) => [v, [] as RunResult[]]));
      const relayRuns = new Map(vias.map((v) => [v, [] as { cpu: number; bytes: number; requests: number; keyFetches: number }[]]));
      // Interleaved (direct, OHTTP, direct, …) so both see the same machine load.
      for (let i = 0; i < runs; i++) {
        for (const via of vias) {
          const r0 = await relayStats();
          const job: Job = { manifestUrl: `${mirror.url}/${v.manifestSha256}.json`, mint: MINT, mintGateway: mintGw.gateway, relay: via === 'direct' ? undefined : relayUrl, via, keys, latency, batch, paced: a.paced! };
          const r = await new Promise<RunResult>((resolve, reject) => {
            const w = new Worker(fileURLToPath(import.meta.url), { workerData: job });
            w.once('message', resolve);
            w.once('error', reject);
          });
          const r1 = await relayStats();
          rs.get(via)!.push(r);
          if (via !== 'direct') relayRuns.get(via)!.push({ cpu: r1.cpuUserMs + r1.cpuSystemMs - r0.cpuUserMs - r0.cpuSystemMs, bytes: r1.bytesIn + r1.bytesOut - r0.bytesIn - r0.bytesOut, requests: r1.requests - r0.requests });
        }
      }
      const segBytes = sizes.reduce((t, x) => t + x, 0);
      for (const via of vias) {
        const xs = rs.get(via)!;
        const rr = relayRuns.get(via)!;
        const relayCpu = med(rr.map((x) => x.cpu));
        const relayBytes = med(rr.map((x) => x.bytes));
        const relayReqs = med(rr.map((x) => x.requests));
        console.log(
          `  ${String(latency).padStart(3)} ms ${via.padEnd(12)}: first key ${med(xs.map((r) => r.firstKeyMs)).toFixed(0)} ms (runs ${xs.map((r) => r.firstKeyMs.toFixed(0)).join(', ')}); ` +
            `key: 402 ${med(xs.flatMap((r) => r.keyReqMs)).toFixed(1)} ms, paid ${med(xs.flatMap((r) => r.paidReqMs)).toFixed(1)} ms; segment request ${med(xs.flatMap((r) => r.segReqMs)).toFixed(1)} ms, segment fetched+paid+checked ${med(xs.flatMap((r) => r.segMs)).toFixed(0)} ms` +
            (via !== 'direct'
              ? `; key fetches ${med(xs.map((r) => r.keyFetches))}; relay: ${relayReqs} requests, ${(relayBytes / 1e6).toFixed(2)} MB (${((relayBytes / segBytes - 1) * 100).toFixed(1)}% over the segments' bytes), CPU ${relayCpu.toFixed(0)} ms per viewing (${(relayCpu / Math.max(1, relayReqs)).toFixed(2)} ms per request, ${(relayCpu / (relayBytes / 1e6) || 0).toFixed(1)} ms per MB)`
              : ''),
        );
        if (a.paced) console.log(`      key requests at (ms after the click): ${xs[0]!.keyTimes.join(', ')}`);
      }
    }
  }
  relayProc.kill();
  await ks.close();
  await mintGw.close();
  await mirror.close();
  process.exit(0);
}
