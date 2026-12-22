/**
 * Player performance in a real browser against the running demo
 * (`npm run tube:demo`): time from clicking a video to its first frame, and
 * per key the requests to the key server and their latency, in each payment
 * mode. Each run starts from a fresh profile and wallet.
 *
 * Usage: tsx scripts/bench-player.ts [browserPath] [--runs 3]
 */
import { chromium, type Page } from 'playwright-core';

const exe = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '/usr/bin/brave';
const runs = Number(process.argv[process.argv.indexOf('--runs') + 1] || 3) || 3;
const APP = 'http://127.0.0.1:8090/';
const VIDEO = process.env.PPK_BENCH_VIDEO ?? 'Game of Life';
/** Simulated network latency per request, ms (Chrome DevTools network emulation). */
const LATENCY = Number(process.env.PPK_BENCH_LATENCY ?? 0);
const MODES = (process.env.PPK_BENCH_MODES ?? 'online,locked,channel').split(',') as ('online' | 'locked' | 'channel')[];
/** Network privacy (GAPS V1): 'require' (the app's default, through the demo's OHTTP relay on :7501), 'prefer' or 'off' (direct). */
const OHTTP = process.env.PPK_BENCH_OHTTP;
const RELAY = 'http://127.0.0.1:7501';
const relayStats = () => fetch(`${RELAY}/stats`).then((r) => r.json() as Promise<{ requests: number; bytesIn: number; bytesOut: number; cpuUserMs: number; cpuSystemMs: number }>, () => undefined);

type Result = { mode: string; firstFrameMs: number; segMsP50: number; keys: number; keyRequests: number; keyMsP50: number; mintRequests: number; mintPerKey: number; relayRequests: number; relayMsP50: number; relayCpuMs: number; relayMB: number };

async function once(mode: 'online' | 'locked' | 'channel'): Promise<Result> {
  const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const page: Page = await browser.newPage();

  const keyReq: { start: number; end: number }[] = [];
  let mintRequests = 0;
  const starts = new Map<object, number>();
  const relayReq: number[] = [];
  page.on('request', (r) => {
    if (/\/key\/\d+$/.test(r.url()) || r.url().startsWith(`${RELAY}/relay`)) starts.set(r, Date.now());
    if (/:3338\/v1\//.test(r.url())) mintRequests++;
  });
  // Request sent to response headers received (the app never reads a 402's body, so "finished" comes late).
  page.on('response', (res) => {
    const s = starts.get(res.request());
    if (s !== undefined && res.url().startsWith(`${RELAY}/relay`)) relayReq.push(Date.now() - s);
    else if (s !== undefined) keyReq.push({ start: s, end: Date.now() });
  });
  await page.goto(APP);
  await page.evaluate((m) => {
    localStorage.clear();
    localStorage.setItem('tube:mode', JSON.stringify(m.mode));
    if (m.ohttp) localStorage.setItem('tube:ohttp', JSON.stringify(m.ohttp));
  }, { mode, ohttp: OHTTP });
  await page.reload();
  await page.click('#topup');
  await page.waitForFunction(() => Number(document.querySelector('#balance')?.textContent) >= 100, null, { timeout: 30_000 });
  await page.waitForSelector('.grid .card');
  const card = page.locator('.grid .card', { hasText: VIDEO }).first();
  if (LATENCY) {
    // From here on (the top-up before is not what's measured).
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: LATENCY, downloadThroughput: -1, uploadThroughput: -1 });
  }
  mintRequests = 0;
  keyReq.length = relayReq.length = 0;
  const relay0 = await relayStats();
  const t0 = Date.now();
  await card.click();
  // The viewer presses play as soon as the player is there (the app doesn't autoplay).
  // An impatient viewer: press play as soon as the video element is there, even if the player is still loading.
  await page.waitForSelector('video[data-ready]', { timeout: 60_000 });
  await page.evaluate(() => {
    const v = document.querySelector('video')!;
    v.muted = true;
    void v.play().catch(() => undefined);
  });
  await page.waitForFunction(() => {
    const v = document.querySelector('video');
    return !!v && v.currentTime > 0 && v.readyState >= 2;
  }, null, { timeout: 60_000 }).catch(async (e) => {
    const dump = await page.evaluate(() => ({ status: document.querySelector('.status')?.textContent, log: [...document.querySelectorAll('.log li, .log div, .log p')].map((x) => x.textContent).slice(-12), v: (() => { const v = document.querySelector('video'); return v && { t: v.currentTime, rs: v.readyState, paused: v.paused, err: v.error?.message, src: v.currentSrc.slice(0, 40) }; })() }));
    console.log(JSON.stringify(dump, null, 1));
    await page.screenshot({ path: `${process.env.PPK_BENCH_SHOTS ?? '/tmp'}/bench-player-stuck.png` });
    throw e;
  });
  const firstFrameMs = Date.now() - t0;
  // Play the rest fast, then count.
  await page.evaluate(() => {
    const v = document.querySelector('video')!;
    v.muted = true;
    v.playbackRate = 4;
  });
  await page.waitForFunction(() => document.querySelector('video')?.ended, null, { timeout: 120_000 }).catch(() => undefined);
  const keys = await page.$$eval('.strip .cell.verified', (c) => c.length);
  // The player's own time per segment: fetch the bytes, buy the key, check it (from its log).
  const segMs = (await page.$$eval('*', (els) => els.map((e) => (e.children.length === 0 ? e.textContent ?? '' : '')).join('\n'))).match(/key verified \((\d+) ms\)/g)?.map((m) => Number(/\d+/.exec(m)![0])) ?? [];
  await browser.close();
  const relay1 = await relayStats();
  relayReq.sort((a, b) => a - b);
  // A key's latency: from its first request (402 challenge) to its last (the paid one), per key index.
  const lat = keyReq.map((k) => k.end - k.start).sort((a, b) => a - b);
  segMs.sort((a, b) => a - b);
  return { mode, firstFrameMs, segMsP50: segMs[Math.floor(segMs.length / 2)] ?? NaN, keys, keyRequests: keyReq.length, keyMsP50: lat[Math.floor(lat.length / 2)] ?? NaN, mintRequests, mintPerKey: mintRequests / Math.max(1, keys), relayRequests: relayReq.length, relayMsP50: relayReq[Math.floor(relayReq.length / 2)] ?? NaN, relayCpuMs: relay0 && relay1 ? relay1.cpuUserMs + relay1.cpuSystemMs - relay0.cpuUserMs - relay0.cpuSystemMs : NaN, relayMB: relay0 && relay1 ? (relay1.bytesIn + relay1.bytesOut - relay0.bytesIn - relay0.bytesOut) / 1e6 : NaN };
}

console.log(`video "${VIDEO}", ${LATENCY} ms simulated latency per request, ${runs} runs each (medians), network privacy: ${OHTTP ?? "the app's default"}`);
for (const mode of MODES) {
  const rs: Result[] = [];
  for (let i = 0; i < runs; i++) rs.push(await once(mode));
  const med = (f: (r: Result) => number) => rs.map(f).sort((a, b) => a - b)[Math.floor(rs.length / 2)]!;
  console.log(
    `${mode.padEnd(8)} first frame ${med((r) => r.firstFrameMs)} ms (runs: ${rs.map((r) => r.firstFrameMs).join(', ')}); ` +
      `${med((r) => r.keys)} keys, ${(med((r) => r.keyRequests) / med((r) => r.keys)).toFixed(1)} key-server requests per key, each ${med((r) => r.keyMsP50)} ms p50; segment fetched, paid and checked in ${med((r) => r.segMsP50)} ms p50; ` +
      `${med((r) => r.mintRequests)} mint requests from the browser (${med((r) => r.mintPerKey).toFixed(2)} per key)` +
      (med((r) => r.relayRequests) ? `; OHTTP relay: ${med((r) => r.relayRequests)} requests, each ${med((r) => r.relayMsP50)} ms p50, ${med((r) => r.relayMB).toFixed(1)} MB, relay CPU ${med((r) => r.relayCpuMs).toFixed(0)} ms` : ''),
  );
}
