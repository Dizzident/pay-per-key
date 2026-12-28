/**
 * How well a phone plays: the app in Chrome on an Android phone, against a site and a creator on this computer, over adb.
 * The phone needs USB debugging on; nothing is installed on it, and nothing is opened to the network: the phone reaches
 * the servers here through the cable (adb reverse).
 *
 *   node --import tsx scripts/phone.ts                      proof of work, then a playing test for each way to pay
 *   node --import tsx scripts/phone.ts --battery            what playing takes from the battery, against the same video
 *                                                           played plainly, and against the page alone. Only without the
 *                                                           cable: pair by Wi-Fi (Developer options, Wireless debugging,
 *                                                           by QR code), and switch Wireless debugging off afterwards
 *   node --import tsx scripts/phone.ts --desktop <browser>  the same on this computer, to try the script
 *
 * Options: --seconds (played per test, default 30; 300 with --battery), --port (first of ten, default 9400), --height (1080).
 * Needs a test mint (PPK_MINT) and ffmpeg. It talks to the one tab that it opens, and to no other tab of the phone.
 */
import { execFile, spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { WebSocket } from 'ws';
import { KIND, POW } from '../src/tube/nostr.ts';

const run = promisify(execFile);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { values: a } = parseArgs({ options: { battery: { type: 'boolean', default: false }, desktop: { type: 'string' }, seconds: { type: 'string' }, port: { type: 'string', default: '9400' }, height: { type: 'string', default: '1080' } } });
const seconds = Number(a.seconds ?? (a.battery ? 300 : 30));
const port = Number(a.port);
const at = `http://127.0.0.1:${port}`;
const adb = async (...args: string[]) => (await run('adb', args)).stdout.trim();

const root = await mkdtemp(join(tmpdir(), 'ppk-phone-'));
const closers: (() => unknown)[] = [() => rm(root, { recursive: true, force: true })];
async function start(role: string, says: RegExp, ...more: string[]) {
  const p = spawn(process.execPath, ['--import', 'tsx', 'src/cli/start.ts', role, '--dir', join(root, role), ...more]);
  closers.push(async () => (p.kill(), await Promise.race([new Promise((r) => p.once('exit', r)), sleep(15_000)])));
  let said = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => (said += d));
  const wait = async (re: RegExp, ms = 60_000) => {
    for (const end = Date.now() + ms; !re.test(said); await sleep(100)) if (Date.now() > end || p.exitCode !== null) throw new Error(`${role} did not say ${re}:\n${said}`);
  };
  await wait(says);
  return wait;
}

/** The tab we open, by Chrome's own debugging protocol. */
async function tab(debug: string) {
  let target: { webSocketDebuggerUrl: string } | undefined;
  for (const end = Date.now() + 30_000; !target && Date.now() < end; await sleep(200))
    target = ((await fetch(`${debug}/json`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json(), () => [])) as { type: string; url: string; webSocketDebuggerUrl: string }[]).find((t) => t.type === 'page' && t.url.startsWith(at));
  if (!target) throw new Error('Chrome did not open the site (is the phone unlocked?)');
  const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((r, no) => ws.once('open', r).once('error', no));
  closers.push(() => ws.close());
  let n = 0;
  const waiting = new Map<number, (m: { result?: { result?: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text: string } }; error?: { message: string } }) => void>();
  ws.on('message', (d) => {
    const m = JSON.parse(String(d)) as { id?: number };
    if (m.id !== undefined) waiting.get(m.id)?.(m as never), waiting.delete(m.id);
  });
  const send = (method: string, params: object = {}) =>
    new Promise<Parameters<Parameters<typeof waiting.set>[1]>[0]>((r, no) => {
      const late = setTimeout(() => no(new Error(`the phone did not answer for two minutes (${method}): is it unlocked, with Chrome in front?`)), 120_000);
      waiting.set(++n, (m) => (clearTimeout(late), r(m)));
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  /** Runs in the page; may wait for a promise. */
  async function js<T>(code: string): Promise<T> {
    const m = await send('Runtime.evaluate', { expression: `(async () => { ${code} })()`, awaitPromise: true, returnByValue: true, userGesture: true });
    if (m.error || m.result?.exceptionDetails) throw new Error(m.error?.message ?? m.result!.exceptionDetails!.exception?.description ?? m.result!.exceptionDetails!.text);
    return m.result?.result?.value as T;
  }
  const go = async (url: string) => (await send('Page.navigate', { url }), await sleep(1500));
  return { js, go };
}
const until = (cond: string, ms: number, what: string) => `for (const end = performance.now() + ${ms}; !(${cond}); await new Promise((r) => setTimeout(r, 50))) if (performance.now() > end) throw new Error(${JSON.stringify(`${what}: not within ${ms / 1000} s`)});`;

try {
  if (!a.desktop) {
    const devices = (await adb('devices')).split('\n').slice(1).filter((l) => l.trim());
    if (devices.length !== 1 || !/\bdevice$/.test(devices[0]!)) throw new Error(devices.some((d) => /unauthorized/.test(d)) ? 'the phone asks whether to allow USB debugging: say yes there' : devices.length > 1 ? 'more than one device: leave one' : 'no phone: switch USB debugging on (Settings, System, Developer options) and plug it in');
  }
  console.log(`making a video of ${seconds + 20} s in ${a.height}p…`);
  const plain = join(root, 'plain.mp4');
  await run('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${Math.round((Number(a.height) * 16) / 9 / 2) * 2}x${a.height}:rate=30,noise=alls=12:allf=t`, '-f', 'lavfi', '-i', 'sine', '-t', String(seconds + 20), '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '5M', '-maxrate', '6M', '-bufsize', '6M', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', plain]);
  await start('site', /is up: /, '--name', 'Phone test', '--port', String(port), ...(process.env.PPK_MINT ? ['--mint', process.env.PPK_MINT] : []));
  const creator = await start('creator', /Put videos in/, '--name', 'Ada', '--join', at, '--port', String(port + 7));
  const inbox = join(root, 'creator', 'videos', 'Phone.part');
  await run('cp', [plain, inbox]);
  await rename(inbox, inbox.replace('.part', '.mp4'));
  await creator(/published "Phone"/, 60_000 + seconds * 4000);
  // The same video, plainly: what the phone does anyway.
  const files = createServer(async (req, res) => {
    const { size } = await stat(plain);
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const [from, to] = [m ? Number(m[1]) : 0, m?.[2] ? Number(m[2]) : size - 1];
    res.writeHead(m ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': to - from + 1, ...(m && { 'Content-Range': `bytes ${from}-${to}/${size}` }), 'Access-Control-Allow-Origin': '*' });
    createReadStream(plain, { start: from, end: to }).on('error', () => res.destroy()).pipe(res);
  });
  await new Promise<void>((r) => files.listen(port + 9, '127.0.0.1', r));
  closers.push(() => (files.closeAllConnections(), files.close()));

  const debugPort = port + 8;
  const mintPort = new URL(process.env.PPK_MINT ?? 'http://127.0.0.1:3338').port;
  if (a.desktop) {
    const b = spawn(a.desktop, [`--remote-debugging-port=${debugPort}`, '--headless=new', `--user-data-dir=${join(root, 'profile')}`, '--autoplay-policy=no-user-gesture-required', '--window-size=412,915', `${at}/`], { stdio: 'ignore' });
    closers.push(async () => (b.kill(), await sleep(1000)));
  } else {
    const back = [...Array.from({ length: 8 }, (_, i) => port + i), port + 9, Number(mintPort)];
    for (const p of back) await adb('reverse', `tcp:${p}`, `tcp:${p}`);
    closers.push(async () => {
      for (const p of back) await adb('reverse', '--remove', `tcp:${p}`).catch(() => undefined);
      await adb('forward', '--remove', `tcp:${debugPort}`).catch(() => undefined);
    });
    console.log(`${await adb('shell', 'getprop', 'ro.product.model')}, Android ${await adb('shell', 'getprop', 'ro.build.version.release')}`);
    await adb('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', `${at}/`, 'com.android.chrome');
    // (Another app may hold the usual name: Chrome then adds its process id to it.)
    const socket = async () => {
      const [pid, names] = [await adb('shell', 'pidof', 'com.android.chrome').catch(() => ''), await adb('shell', 'cat', '/proc/net/unix')];
      return [`chrome_devtools_remote_${pid}`, 'chrome_devtools_remote'].find((x) => names.split(/\s+/).includes(`@${x}`));
    };
    let name: string | undefined;
    for (let i = 0; i < 50 && !(name = await socket()); i++) await sleep(200);
    if (!name) throw new Error('Chrome on the phone cannot be reached for debugging');
    await adb('forward', `tcp:${debugPort}`, `localabstract:${name}`);
  }
  const t = await tab(`http://127.0.0.1:${debugPort}`);

  /** Set how to pay, from an empty wallet; put enough in; open the video and press play. Resolves at its first picture. */
  const open = async (mode: string, sats: number) => {
    await t.go(`${at}/`);
    await t.js(`localStorage.clear(); localStorage.setItem('tube:mode', JSON.stringify(${JSON.stringify(mode)})); localStorage.setItem('tube:budget', '2000'); location.reload();`).catch(() => undefined);
    await sleep(1500);
    await t.js(`const bal = () => Number(document.querySelector('#balance')?.textContent) || 0; ${until(`document.querySelector('#topup')`, 20_000, 'the page')}
      while (bal() < ${sats}) { const b = bal(); document.querySelector('#topup').click(); ${until('bal() > b', 30_000, 'the top-up')} }`);
    return t.js<number>(`const card = () => [...document.querySelectorAll('.grid .card')].find((c) => c.textContent.includes('Phone')); if (!card()) location.hash = '#/'; ${until('card()', 20_000, 'the video on the page')}
      const t0 = performance.now(); (card().querySelector('a') ?? card()).click(); ${until(`document.querySelector('video[data-ready]')`, 60_000, 'the player')}
      const v = document.querySelector('video'); v.muted = true; window.stalls = { n: 0, ms: 0, at: 0 };
      await v.play(); ${until('v.currentTime > 0 && v.readyState >= 2', 60_000, 'the first picture')}
      v.addEventListener('waiting', () => { stalls.n++; stalls.at = performance.now(); }); v.addEventListener('playing', () => { if (stalls.at) stalls.ms += performance.now() - stalls.at; stalls.at = 0; });
      v.scrollIntoView({ block: 'center' }); return performance.now() - t0;`);
  };

  if (!a.battery) {
    // ---- proof of work: tries a second, one worker and one for each core
    const cores = await t.js<number>('return navigator.hardwareConcurrency');
    for (const workers of [1, cores]) {
      const rate = await t.js<number>(`const ev = { pubkey: 'a'.repeat(64), created_at: 1, kind: 1111, content: 'x'.repeat(80), tags: [['A', '34235:' + 'a'.repeat(64) + ':abc', ''], ['e', 'f'.repeat(64), ''], ['p', 'a'.repeat(64)]] };
        const tried = new Array(${workers}).fill(0); const ws = tried.map((_, i) => { const w = new Worker('/pow-worker.js', { type: 'module' }); w.onmessage = (e) => (tried[i] = e.data.tried); w.postMessage({ ev, difficulty: 256, start: i, stride: ${workers} }); return w; });
        const sum = () => tried.reduce((x, y) => x + y, 0); ${until('tried.every(Boolean)', 10_000, 'the workers')} const [n, t0] = [sum(), performance.now()]; await new Promise((r) => setTimeout(r, 5000)); const got = (sum() - n) / ((performance.now() - t0) / 1000); ws.forEach((w) => w.terminate()); return got;`);
      const secs = (bits: number) => (2 ** bits / rate).toFixed(1);
      console.log(`proof of work, ${workers} worker(s): ${(rate / 1e6).toFixed(2)} million tries a second; a comment (${POW[KIND.comment]} bits) takes ${secs(POW[KIND.comment]!)} s on average, 18 bits ${secs(18)} s`);
    }
    // ---- playing
    const rows: Record<string, string | number>[] = [];
    for (const mode of ['online', 'locked', 'channel']) {
      const first = await open(mode, 200);
      const from = await t.js<{ t: number; d: number; n: number }>(`const v = document.querySelector('video'); const q = v.getVideoPlaybackQuality(); return { t: v.currentTime, d: q.droppedVideoFrames, n: q.totalVideoFrames };`);
      await sleep(seconds * 1000);
      const r = await t.js<{ t: number; d: number; n: number; stalls: number; ms: number; h: number; ok: number; bad: number; status: string }>(`const v = document.querySelector('video'); const q = v.getVideoPlaybackQuality(); const s = window.stalls;
        return { t: v.currentTime, d: q.droppedVideoFrames, n: q.totalVideoFrames, stalls: s.n, ms: s.ms + (s.at ? performance.now() - s.at : 0), h: v.videoHeight, ok: document.querySelectorAll('.strip .cell.verified').length, bad: document.querySelectorAll('.strip .cell.failed').length, status: document.querySelector('.status')?.textContent ?? '' };`);
      rows.push({ mode, 'first picture (s)': (first / 1000).toFixed(1), 'played (s)': (r.t - from.t).toFixed(1), 'of (s)': seconds, stalls: r.stalls, 'stalled (s)': (r.ms / 1000).toFixed(1), 'frames dropped': `${r.d - from.d} of ${r.n - from.n}`, height: r.h, keys: r.ok, failed: r.bad });
      await t.go('about:blank');
    }
    console.table(rows);
  } else {
    if (a.desktop) throw new Error('--battery is for a phone');
    const power = async () => {
      const d = await adb('shell', 'dumpsys', 'battery');
      if (/(AC|USB|Wireless|Dock) powered: true/.test(d)) throw new Error('the phone is being charged: connect adb by Wi-Fi (Developer options, Wireless debugging) and unplug it');
      return { uAh: Number(/Charge counter: (\d+)/.exec(d)?.[1]), mV: Number(/^\s*voltage: (\d+)/m.exec(d)?.[1]) };
    };
    await power();
    closers.push(() => adb('shell', 'svc', 'power', 'stayon', 'false'));
    await adb('shell', 'svc', 'power', 'stayon', 'true').catch(() => undefined);
    const plainly = async () => {
      await t.go(`${at}/`);
      await t.js(`document.body.innerHTML = '<video muted playsinline style="width:100%" src="http://127.0.0.1:${port + 9}/plain.mp4"></video>'; const v = document.querySelector('video'); await v.play();`);
    };
    const tests: [string, () => Promise<unknown>][] = [['the page alone', () => t.go(`${at}/`)], ['the video, plainly', plainly], ['paid, per segment', () => open('online', 400)], ['paid, by channel', () => open('channel', 400)], ['the video, plainly, again', plainly]];
    const rows: Record<string, string | number>[] = [];
    for (const [what, begin] of tests) {
      await begin();
      await sleep(10_000);
      const [p0, t0] = [await power(), Date.now()];
      await sleep((seconds - 10) * 1000);
      const p1 = await power();
      const hours = (Date.now() - t0) / 3_600_000;
      const mAh = (p0.uAh - p1.uAh) / 1000;
      rows.push({ what, mAh: mAh.toFixed(1), 'mAh in an hour': Math.round(mAh / hours), 'watts': ((mAh / hours) * (p0.mV + p1.mV) / 2 / 1e6).toFixed(2) });
      console.log(rows.at(-1));
    }
    console.table(rows);
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  for (const c of closers.reverse()) await Promise.resolve(c()).catch(() => undefined);
}
process.exit();
