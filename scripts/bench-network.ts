/**
 * The player under real network conditions: latency, a bandwidth limit and
 * packet loss, applied by the kernel (netem), not emulated in the browser.
 *
 *   tsx scripts/bench-network.ts [--profiles broadband,4g,3g] [--buffers 8,16] [--starts=default,0,-1] [--runs 2] [--browser /usr/bin/brave]
 *
 * (`--starts=-1` needs the `=`: parseArgs reads a bare `-1` as an option.)
 *
 * No root needed. The browser runs in its own network namespace
 * (`unshare -rn`, an unprivileged user namespace) whose loopback has a netem
 * qdisc (delay each way, rate, loss; MTU 1500 and offloads off, so it sees
 * real packet sizes). Its only way out is socat relays, one per port, over
 * UNIX sockets to the key server, file server and mint on the host, which
 * stay unimpaired as server-side links would be. Nothing else is reachable
 * from the namespace: not the internet, not other local services.
 *
 * Measured per run (single-video player, `online` mode, the app's default):
 * time from pressing play to the first frame; stalls after it (`waiting`
 * events, and the time until playback resumed); key-server and mint requests
 * per key; wall time against the clip's length; and, per run, the median
 * key-purchase and segment-fetch times, segment size and which quality levels
 * were fetched. Needs ffmpeg, socat, tc
 * and ethtool, and the FakeWallet test mint on :3338.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

/** First of the ports used on the host (PPK_BENCH_PORT, so that two runs can go side by side). */
const PORT = Number(process.env.PPK_BENCH_PORT ?? 7450);
const { values: a } = parseArgs({
  options: {
    profiles: { type: 'string', default: 'broadband,4g,3g' },
    buffers: { type: 'string', default: '8' },
    /** hls.js start levels to try ('default' = the player's own setting; 0 = lowest bitrate; -1 = by bandwidth estimate). */
    starts: { type: 'string', default: 'default' },
    runs: { type: 'string', default: '2' },
    seconds: { type: 'string', default: '40' },
    browser: { type: 'string', default: '/usr/bin/brave' },
    mint: { type: 'string', default: 'http://127.0.0.1:3338' },
    // internal: the browser side, run inside the namespace
    inside: { type: 'boolean', default: false },
    url: { type: 'string' },
  },
});

/** One-way delay (ms; RTT is twice this), rate (shared by both directions), loss per packet. */
const PROFILES: Record<string, { delay: number; rate: string; loss: number; note: string }> = {
  broadband: { delay: 10, rate: '50mbit', loss: 0.1, note: 'home broadband: 20 ms RTT, 50 Mbit/s, 0.1% loss' },
  '4g': { delay: 35, rate: '12mbit', loss: 0.5, note: '4G: 70 ms RTT, 12 Mbit/s, 0.5% loss' },
  '3g': { delay: 200, rate: '750kbit', loss: 2, note: 'poor 3G: 400 ms RTT, 750 kbit/s, 2% loss' },
};

interface RunResult { detail?: object; firstFrameMs: number; stalls: number; stallMs: number; wallMs: number; clipMs: number; keys: number; segments: number; keyRequests: number; mintRequests: number; level?: string; error?: string }

if (a.inside) {
  // ---------------- browser side (inside the namespace) ----------------
  const { chromium } = await import('playwright-core');
  const step = (m: string) => process.env.PPK_LOG && console.error(`  [browser] ${m}`);
  const browser = await chromium.launch({ executablePath: a.browser, headless: true, args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'] });
  const page = await browser.newPage();
  let keyRequests = 0;
  let mintRequests = 0;
  let counting = false;
  page.on('request', (r) => {
    if (!counting) return;
    if (/\/key\/\d+$/.test(r.url())) keyRequests++;
    if (r.url().startsWith(a.mint!)) mintRequests++;
  });
  // Per request: what, when, how long, how big (for where the time goes).
  const reqs: { kind: string; path: string; start: number; ms: number; bytes: number; status: number }[] = [];
  page.on('requestfinished', async (r) => {
    if (!counting) return;
    const u = new URL(r.url());
    const t = r.timing();
    const res = await r.response();
    const kind = /\/key\/\d+$/.test(u.pathname) ? 'key' : /\.(ts|m4s|mp4)$/.test(u.pathname) ? 'segment' : r.url().startsWith(a.mint!) ? 'mint' : 'other';
    const sizes = await r.sizes().catch(() => ({ responseBodySize: 0 }));
    reqs.push({ kind, path: u.pathname, start: t.startTime, ms: Math.round(t.responseEnd), bytes: sizes.responseBodySize, status: res?.status() ?? 0 });
  });
  const out: RunResult = { firstFrameMs: NaN, stalls: 0, stallMs: 0, wallMs: NaN, clipMs: NaN, keys: 0, segments: 0, keyRequests: 0, mintRequests: 0 };
  try {
    step('opening the player');
    await page.goto(a.url!, { timeout: 120_000 });
    await page.evaluate(() => localStorage.clear());
    await page.reload({ timeout: 120_000 });
    await page.waitForFunction(() => document.querySelector('#status')?.textContent?.startsWith('Ready'), null, { timeout: 180_000 });
    step('ready; topping up');
    // Money first (not measured): a top-up through the same slow link.
    await page.click('#topup');
    await page.waitForFunction(() => Number(document.querySelector('#balance')?.textContent) >= 50, null, { timeout: 180_000 });
    await page.fill('#budget', '100');
    await page.evaluate(() => {
      const v = document.querySelector('video')!;
      const w = window as unknown as { ppkBench: { first?: number; stalls: number; stallMs: number; since?: number; t0: number; end?: number } };
      w.ppkBench = { stalls: 0, stallMs: 0, t0: 0 };
      const b = w.ppkBench;
      v.addEventListener('playing', () => {
        if (b.since !== undefined) b.stallMs += performance.now() - b.since;
        b.since = undefined;
      });
      v.addEventListener('timeupdate', () => {
        if (b.first === undefined && v.currentTime > 0 && v.readyState >= 2) b.first = performance.now() - b.t0;
      });
      v.addEventListener('waiting', () => {
        if (b.first === undefined || v.ended) return; // startup is counted as time to first frame
        b.stalls++;
        b.since = performance.now();
      });
      v.addEventListener('ended', () => (b.end = performance.now()));
    });
    step('playing');
    counting = true;
    await page.evaluate(() => {
      const v = document.querySelector('video')!;
      v.muted = true;
      (window as unknown as { ppkBench: { t0: number } }).ppkBench.t0 = performance.now();
      void v.play();
    });
    await page.waitForFunction(() => (window as unknown as { ppkBench: { end?: number } }).ppkBench.end !== undefined, null, { timeout: 600_000, polling: 500 });
    const r = await page.evaluate(() => {
      const b = (window as unknown as { ppkBench: { first: number; stalls: number; stallMs: number; t0: number; end: number } }).ppkBench;
      const v = document.querySelector('video')!;
      return { first: b.first, stalls: b.stalls, stallMs: b.stallMs, wall: b.end - b.t0, clip: v.duration * 1000, keys: document.querySelectorAll('#strip .cell.verified').length, segments: document.querySelectorAll('#strip .cell').length };
    });
    const keyPaid = reqs.filter((q) => q.kind === 'key' && q.status === 200).map((q) => q.ms).sort((x, y) => x - y);
    const keyAll = reqs.filter((q) => q.kind === 'key').map((q) => q.ms).sort((x, y) => x - y);
    const segs = reqs.filter((q) => q.kind === 'segment');
    const levels: Record<string, number> = {};
    for (const q of segs) {
      const l = q.path.replace(/\/[^/]*$/, '').split('/').pop() + '/' + q.path.split('/').pop()!.replace(/\d+\.\w+$/, '');
      levels[l] = (levels[l] ?? 0) + 1;
    }
    const med = (xs: number[]) => xs[Math.floor(xs.length / 2)] ?? NaN;
    Object.assign(out, {
      detail: {
        keyMsP50: med(keyAll), paidKeyMsP50: med(keyPaid),
        segMsP50: med(segs.map((q) => q.ms).sort((x, y) => x - y)), segKBP50: Math.round(med(segs.map((q) => q.bytes).sort((x, y) => x - y)) / 1024),
        segFetches: segs.length, levels,
      },
    });
    Object.assign(out, { firstFrameMs: Math.round(r.first), stalls: r.stalls, stallMs: Math.round(r.stallMs), wallMs: Math.round(r.wall), clipMs: Math.round(r.clip), keys: r.keys, segments: r.segments, keyRequests, mintRequests });
  } catch (e) {
    out.error = (e as Error).message.split('\n')[0];
    out.keyRequests = keyRequests;
  }
  await browser.close();
  console.log(`RESULT ${JSON.stringify(out)}`);
  process.exit(0);
}

// ---------------- host side ----------------
const { startKeyServer } = await import('../src/lib/keyserver.ts');
const { startSeeder } = await import('../src/lib/seeder.ts');
const { packageContent } = await import('../src/lib/packager.ts');
const { generateCreatorKeys } = await import('../src/lib/crypto.ts');
const { buildWeb } = await import('../src/web/build.ts');

const dir = await mkdtemp(join(tmpdir(), 'ppk-net-'));
const KS_PORT = PORT + 1;
const WEB_PORT = PORT + 2;
const mintPort = Number(new URL(a.mint!).port);
const children: ChildProcess[] = [];
const cleanup = async () => {
  for (const c of children) c.kill('SIGTERM');
  await rm(dir, { recursive: true, force: true });
};
process.on('SIGINT', () => void cleanup().then(() => process.exit(1)));

const ks = await startKeyServer({ outDir: dir, mintUrl: a.mint!, port: KS_PORT });
const creator = generateCreatorKeys();
const pkg = await packageContent({
  segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [a.mint!], creator, outDir: dir,
  generateSeconds: Number(a.seconds), generateSource: 'testsrc2=size=640x360:rate=25', title: 'network bench', pricePerSegment: 1,
  renditions: [{ height: 240, videoKbps: 300 }, { height: 144, videoKbps: 120 }],
});
const { player } = await buildWeb();
const web = await startSeeder({ port: WEB_PORT, roots: { '/content': join(dir, 'public'), '/player': player } });
// Host ends of the relays: UNIX socket -> 127.0.0.1:port.
for (const port of [KS_PORT, WEB_PORT, mintPort]) {
  const c = spawn('socat', [`UNIX-LISTEN:${dir}/${port}.sock,fork,unlink-early`, `TCP:127.0.0.1:${port}`], { stdio: 'ignore' });
  children.push(c);
}
await new Promise((r) => setTimeout(r, 300));
const self = fileURLToPath(import.meta.url);

async function run(profile: string, buffer: number, start: string): Promise<RunResult> {
  const p = PROFILES[profile]!;
  const url = `http://127.0.0.1:${WEB_PORT}/player/?manifest=${encodeURIComponent(`/content/${pkg.contentId}/manifest.json`)}&buffer=${buffer}${start === 'default' ? '' : `&start=${start}`}`;
  const relays = [KS_PORT, WEB_PORT, mintPort].map((port) => `socat TCP-LISTEN:${port},bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:${dir}/${port}.sock &`).join(' ');
  const script = [
    'set -e',
    'ip link set lo up',
    'ip link set lo mtu 1500',
    'ethtool -K lo tso off gso off gro off >/dev/null 2>&1 || true',
    `tc qdisc add dev lo root netem delay ${p.delay}ms rate ${p.rate} loss ${p.loss}% limit 10000`,
    relays,
    'sleep 0.3',
    `"${process.execPath}" --import tsx "${self}" --inside --url '${url}' --browser '${a.browser}' --mint '${a.mint}' || true`,
    'kill $(jobs -p) 2>/dev/null || true',
  ].join('\n');
  const child = spawn('unshare', ['-rn', 'sh', '-c', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  let outText = '';
  child.stdout!.on('data', (d) => (outText += d));
  await new Promise((r) => child.on('exit', r));
  const line = outText.split('\n').find((l) => l.startsWith('RESULT '));
  return line ? JSON.parse(line.slice(7)) : { error: `no result: ${outText.slice(-300)}` } as RunResult;
}

const rows: object[] = [];
console.log(`clip: ${a.seconds} s in 4 s segments, 360p + 240p + 144p renditions, online mode, mint ${a.mint}`);
for (const profile of a.profiles!.split(',')) {
  console.log(PROFILES[profile]!.note);
  for (const buffer of a.buffers!.split(',').map(Number)) for (const start of a.starts!.split(',')) {
    const rs: RunResult[] = [];
    for (let i = 0; i < Number(a.runs); i++) {
      const r = await run(profile, buffer, start);
      console.log(`  buffer ${buffer} s, start ${start}, run ${i + 1}: ${JSON.stringify(r)}`);
      rs.push(r);
    }
    const ok = rs.filter((r) => !r.error);
    const med = (f: (r: RunResult) => number) => (ok.length ? ok.map(f).sort((x, y) => x - y)[Math.floor(ok.length / 2)]! : NaN);
    rows.push({
      profile,
      'buffer s': buffer,
      start,
      runs: `${ok.length}/${rs.length}`,
      'first frame ms': med((r) => r.firstFrameMs),
      stalls: med((r) => r.stalls),
      'stalled ms': med((r) => r.stallMs),
      'wall / clip': +med((r) => r.wallMs / r.clipMs).toFixed(2),
      'key reqs per key': +med((r) => r.keyRequests / Math.max(1, r.keys)).toFixed(2),
      'mint reqs per key': +med((r) => r.mintRequests / Math.max(1, r.keys)).toFixed(2),
      'keys / segments': `${med((r) => r.keys)}/${med((r) => r.segments)}`,
    });
  }
}
console.table(rows);
web.server.closeAllConnections();
ks.server.closeAllConnections();
await cleanup();
process.exit(0);
