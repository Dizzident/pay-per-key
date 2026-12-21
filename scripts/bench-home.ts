/**
 * Home page: time until the demo site lists all 11 videos, at several simulated latencies (Brave, fresh profile per run).
 * Needs `npm run tube:demo`. Usage: tsx scripts/bench-home.ts
 */
import { chromium } from 'playwright-core';
for (const latency of [0, 50, 150]) {
  const times: number[] = []; let ws = 0, frames = 0;
  for (let i = 0; i < 3; i++) {
    const b = await chromium.launch({ executablePath: '/usr/bin/brave', headless: true });
    const page = await b.newPage();
    page.on('websocket', (w) => { ws++; w.on('framesent', () => frames++); });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency, downloadThroughput: -1, uploadThroughput: -1 });
    const t0 = Date.now();
    await page.goto('http://127.0.0.1:8090/');
    await page.waitForFunction(() => document.querySelectorAll('.grid .card').length >= 11, null, { timeout: 30_000 });
    times.push(Date.now() - t0);
    await b.close();
  }
  console.log(`latency ${latency} ms: all 11 videos listed in ${times.sort((a, b) => a - b)[1]} ms (median of 3: ${times.join(', ')}); ${ws / 3} relay connections, ${(frames / 3).toFixed(0)} messages sent`);
}
