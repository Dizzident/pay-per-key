/**
 * How big should a viewing's channel be? A full viewing in channel mode with
 * channels of 16, 32 and 64 keys, against a slow mint, through OHTTP as the
 * app sends it. Smaller channels leave less behind in a closed tab, but a
 * long video then opens a new channel (a mint swap) every N keys, while the
 * player keeps only 8 s buffered (app.ts: maxBufferLength 8).
 *
 * The network is its own: a test-mint proxy per size that holds every mint
 * request 150–300 ms (the mint as seen from far away, for the viewer and the
 * key server alike), an OHTTP gateway in front of it and of the file server,
 * a key server per size (with its own gateway), and the relay in its own
 * process. The viewer runs in a worker thread with the app's KeySession and
 * ChannelPayer, and a player model: it loads one segment at a time (fetched,
 * paid, key checked) while less than 8 s is buffered, starts playing when
 * segment 0 is ready, and plays at `--rate` × real time; when playback
 * reaches the end of what is buffered, that is a stall (rebuffer).
 *
 * Reported per size (medians over the runs, the sizes run side by side):
 *   - first frame (click to segment 0 playable), rebuffers and stall time;
 *   - mint requests per viewing (the viewer's, through the relay, and the
 *     key server's), the end-of-viewing settle included;
 *   - the most left in channels at any moment (what a closed tab would
 *     leave), and channels opened;
 *   - each key's time (fetched, paid, checked): median and slowest (the
 *     slowest is a key that opens a channel: a swap at the slow mint).
 *
 * Usage: tsx scripts/bench-channel-size.ts [--sizes 16,32,64] [--runs 3] [--segments 64] [--rate 1] [--delay 150-300]
 * Needs the test mint (npm run mint:start) and ffmpeg.
 */
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { SignedManifest } from '../src/lib/manifest.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const SEGMENT_SECONDS = 4;
const BUFFER_SECONDS = 8;

type Job = { size: number; manifestUrl: string; keyServer: string; mint: string; gateways: Record<string, string>; relay: string; keys: Record<string, { config: string; expires: number }[]>; rate: number };
type RunResult = { size: number; firstFrameMs: number; stalls: number; stallMs: number; viewerMint: number; keys: number; channels: number; maxLeftover: number; spent: number; settleMs: number; keyMsMax: number; keyMsP50: number };

if (!isMainThread) {
  // ------------------------------------------------------------ the viewer (worker thread)
  const job = workerData as Job;
  const { verifyManifest } = await import('../src/lib/manifest.ts');
  const { ViewerWallet } = await import('../src/lib/viewer-wallet.ts');
  const { ChannelPayer } = await import('../src/lib/channel-payer.ts');
  const { KeySession } = await import('../src/web/session.ts');
  const { installOhttp } = await import('../src/lib/ohttp.ts');
  installOhttp({ relay: job.relay, gateways: job.gateways, keys: job.keys, mode: 'require', warm: [job.mint, job.manifestUrl, job.keyServer] });
  // Outermost: count the viewer's requests to the mint (each goes through the relay).
  const routed = globalThis.fetch;
  let viewerMint = 0;
  globalThis.fetch = (i, init) => {
    if (String(i instanceof Request ? i.url : i).startsWith(job.mint)) viewerMint++;
    return routed(i, init);
  };

  // Before the click: the wallet is open and topped up.
  const wallet = await ViewerWallet.open(job.mint);
  await wallet.topUp(300);
  const payer = await ChannelPayer.load(wallet);
  viewerMint = 0;

  const t0 = performance.now();
  const signed = (await (await fetch(job.manifestUrl)).json()) as SignedManifest;
  const check = verifyManifest(signed);
  if (!check.ok) throw new Error(check.reason);
  const m = { ...check.manifest, keyServer: job.keyServer };
  const s = new KeySession(m, job.manifestUrl, wallet, { budget: 10_000, mode: 'channel', channels: payer, channelSegments: job.size, onEvent: () => undefined });

  // The player: one segment at a time while less than 8 s is buffered; plays at `rate` once segment 0 is in.
  const n = m.segments.length;
  const total = n * SEGMENT_SECONDS;
  let buffered = 0; // media seconds loaded
  let pos = 0; // media seconds played
  let playing = false;
  let started = false;
  let last = 0;
  let stallSince = 0;
  let stalls = 0;
  let stallMs = 0;
  let firstFrameMs = NaN;
  let maxLeftover = 0;
  const keyMs: number[] = [];
  const advance = (now: number) => {
    if (playing) {
      const p = pos + ((now - last) / 1000) * job.rate;
      if (p >= buffered && buffered < total) {
        // Ran dry at the moment playback reached the end of the buffer.
        stallSince = last + ((buffered - pos) / job.rate) * 1000;
        pos = buffered;
        playing = false;
      } else pos = Math.min(p, total);
    }
    last = now;
  };
  for (let i = 0; i < n; i++) {
    // hls.js loads the next fragment only while less than maxBufferLength is buffered.
    for (;;) {
      advance(performance.now());
      const ahead = buffered - pos;
      if (ahead < BUFFER_SECONDS || !started) break;
      await new Promise((r) => setTimeout(r, ((ahead - BUFFER_SECONDS) / job.rate) * 1000 + 1));
    }
    const k0 = performance.now();
    await s.buyKey(i);
    keyMs.push(performance.now() - k0);
    maxLeftover = Math.max(maxLeftover, payer.lockedRemaining);
    const now = performance.now();
    advance(now);
    buffered += SEGMENT_SECONDS;
    if (!started) {
      started = playing = true;
      firstFrameMs = now - t0;
      last = now;
    } else if (!playing) {
      stalls++;
      stallMs += now - stallSince;
      playing = true;
      last = now;
    }
  }
  // Play out the rest, then the viewing ends: settle its channels (as app.ts does on `ended`).
  await new Promise((r) => setTimeout(r, Math.max(0, ((total - pos) / job.rate) * 1000)));
  const ts = performance.now();
  await s.settleChannels();
  const r: RunResult = { size: job.size, firstFrameMs, stalls, stallMs, viewerMint, keys: s.keys.size, channels: payer.list().length, maxLeftover, spent: s.spent, settleMs: performance.now() - ts, keyMsMax: Math.max(...keyMs), keyMsP50: [...keyMs].sort((p, q) => p - q)[keyMs.length >> 1]! };
  parentPort!.postMessage(r);
} else {
  // ------------------------------------------------------------ the network (main thread)
  const { values: a } = parseArgs({ options: { sizes: { type: 'string', default: '16,32,64' }, runs: { type: 'string', default: '3' }, segments: { type: 'string', default: '64' }, rate: { type: 'string', default: '1' }, delay: { type: 'string', default: '150-300' }, root: { type: 'string', default: 'out/bench-channel-size' } } });
  if (!(await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false))) {
    console.error(`No mint at ${MINT}: npm run mint:start`);
    process.exit(1);
  }
  const { startKeyServer } = await import('../src/lib/keyserver.ts');
  const { startSeeder: startFiles } = await import('../src/lib/seeder.ts');
  const { startOhttpGateway } = await import('../src/lib/ohttp-gateway.ts');
  const { defaultGateway, fetchGatewayPins } = await import('../src/lib/ohttp.ts');
  const { packageContent } = await import('../src/lib/packager.ts');
  const { generateCreatorKeys } = await import('../src/lib/crypto.ts');
  const { newSecpKey } = await import('../src/lib/locked.ts');
  const [lo, hi] = a.delay!.split('-').map(Number) as [number, number];
  const sizes = a.sizes!.split(',').map(Number);
  const segments = Number(a.segments);

  /** The test mint, every request held lo–hi ms; counts what passes. */
  async function slowMint(): Promise<{ url: string; count: () => number; reset: () => void; close: () => Promise<void> }> {
    const target = new URL(MINT);
    let n = 0;
    const server: Server = createServer((req, res) => {
      n++;
      setTimeout(() => {
        const up = httpRequest({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } }, (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        });
        up.on('error', () => res.writeHead(502).end());
        req.pipe(up);
      }, lo + Math.random() * (hi - lo));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return { url, count: () => n, reset: () => void (n = 0), close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))) };
  }

  const root = a.root!;
  await mkdir(root, { recursive: true });
  const marker = join(root, `video-${segments}.json`);
  let contentId = await readFile(marker, 'utf8').then((t) => (JSON.parse(t) as { contentId: string }).contentId, () => undefined);
  if (!contentId) {
    const pkg = await packageContent({ generateSeconds: segments * SEGMENT_SECONDS, generateSource: 'testsrc2=size=160x90:rate=10', segmentSeconds: SEGMENT_SECONDS, unit: 'sat', keyServer: 'http://placeholder', mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: `bench ${segments}` });
    contentId = pkg.contentId;
    await writeFile(marker, JSON.stringify({ contentId }));
  }
  const files = await startFiles({ roots: { '/content': join(root, 'public') } });
  const manifestUrl = `${files.url}/content/${contentId}/manifest.json`;
  const nSegs = ((await (await fetch(manifestUrl)).json()) as SignedManifest).manifest.segments.length;

  const mints = new Map<number, Awaited<ReturnType<typeof slowMint>>>();
  const servers = new Map<number, Awaited<ReturnType<typeof startKeyServer>>>();
  for (const size of sizes) {
    const mint = await slowMint();
    mints.set(size, mint);
    servers.set(size, await startKeyServer({ outDir: root, mintUrl: mint.url, stateFile: ':memory:', channels: { privkey: newSecpKey().sk } }));
  }
  const gw = await startOhttpGateway({ targets: [files.url, ...[...mints.values()].map((m) => m.url)], keyFile: join(root, 'gateway.key') });

  const relayPort = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const port = (probe.address() as { port: number }).port;
      probe.close(() => resolve(port));
    });
  });
  const relayUrl = `http://127.0.0.1:${relayPort}`;
  const relayProc = spawn(process.execPath, [...process.execArgv, fileURLToPath(new URL('../src/cli/ohttp-relay.ts', import.meta.url)), '--open-stats', '--port', String(relayPort)], { stdio: 'ignore' });
  process.on('exit', () => relayProc.kill());
  for (let i = 0; i < 100 && !(await fetch(`${relayUrl}/stats`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 100));

  const gateways: Record<string, string> = { [new URL(files.url).origin]: gw.gateway };
  for (const m of mints.values()) gateways[new URL(m.url).origin] = gw.gateway;
  // What the signed records would pin: each key server's own gateway, and the site's gateway for the files and the mint.
  const keys = Object.fromEntries(await Promise.all([gw.gateway, ...[...servers.values()].map((k) => defaultGateway(new URL(k.url).origin))].map(async (g) => [g, await fetchGatewayPins(g)] as const)));

  const runs = Number(a.runs);
  const rate = Number(a.rate);
  console.log(`${nSegs} segments of ${SEGMENT_SECONDS} s (1 sat each), player buffer ${BUFFER_SECONDS} s, playback ${rate}× real time; every mint request held ${lo}–${hi} ms; through OHTTP (relay ${relayUrl}); ${runs} runs, sizes side by side`);
  const results = new Map(sizes.map((s) => [s, [] as (RunResult & { ksMint: number })[]]));
  for (let i = 0; i < runs; i++) {
    for (const m of mints.values()) m.reset();
    const rs = await Promise.all(
      sizes.map(
        (size) =>
          new Promise<RunResult>((resolve, reject) => {
            const job: Job = { size, manifestUrl, keyServer: servers.get(size)!.url, mint: mints.get(size)!.url, gateways, relay: relayUrl, keys, rate };
            const w = new Worker(fileURLToPath(import.meta.url), { workerData: job });
            w.once('message', resolve);
            w.once('error', reject);
          }),
      ),
    );
    // Let the key servers finish their closes and sweeps.
    await new Promise((r) => setTimeout(r, 3000));
    for (const r of rs) {
      results.get(r.size)!.push({ ...r, ksMint: mints.get(r.size)!.count() - r.viewerMint });
      console.log(`  run ${i + 1}, ${r.size} keys: first frame ${r.firstFrameMs.toFixed(0)} ms, ${r.stalls} rebuffers (${r.stallMs.toFixed(0)} ms), ${r.channels} channels, mint ${r.viewerMint} + ${mints.get(r.size)!.count() - r.viewerMint}, most left ${r.maxLeftover} sat, ${r.keys} keys, key p50 ${r.keyMsP50.toFixed(0)} ms, slowest ${r.keyMsMax.toFixed(0)} ms`);
    }
  }
  const med = (xs: number[]) => [...xs].sort((p, q) => p - q)[Math.floor(xs.length / 2)]!;
  console.log('\nsize | first frame | rebuffers | stall time | channels | mint requests (viewer + key server) | most left in a closed tab | key p50 / slowest');
  for (const [size, xs] of results)
    console.log(
      `${String(size).padStart(4)} | ${med(xs.map((r) => r.firstFrameMs)).toFixed(0)} ms | ${med(xs.map((r) => r.stalls))} (max ${Math.max(...xs.map((r) => r.stalls))}) | ${med(xs.map((r) => r.stallMs)).toFixed(0)} ms (max ${Math.max(...xs.map((r) => r.stallMs)).toFixed(0)}) | ${med(xs.map((r) => r.channels))} | ${med(xs.map((r) => r.viewerMint))} + ${med(xs.map((r) => r.ksMint))} | ${Math.max(...xs.map((r) => r.maxLeftover))} sat | ${med(xs.map((r) => r.keyMsP50)).toFixed(0)} / ${Math.max(...xs.map((r) => r.keyMsMax)).toFixed(0)} ms`,
    );
  relayProc.kill();
  for (const k of servers.values()) await k.close();
  for (const m of mints.values()) await m.close();
  await gw.close();
  await files.close();
  process.exit(0);
}
