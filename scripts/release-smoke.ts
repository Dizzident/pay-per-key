/**
 * Browser check of threshold key release (T1): with the creator's key server
 * blocked (as a censor would), the player buys each key as shares from 2 of 3
 * release agents, and the creator still gets paid, through them.
 * Needs `npm run tube:demo` (and the test mint) running.
 * Usage: tsx scripts/release-smoke.ts [browserPath] [screenshotDir]
 */
import { chromium } from 'playwright-core';

const exe = process.argv[2] ?? '/usr/bin/brave';
const shots = process.argv[3] ?? '.';
const APP = 'http://127.0.0.1:8090/';
const AGENTS = [7401, 7402, 7403].map((p) => `http://127.0.0.1:${p}`);
type Info = { sharesSold: number; owedNow: number; rejected: number };
const info = () => Promise.all(AGENTS.map(async (u) => (await (await fetch(`${u}/release/info`)).json()) as Info));

const browser = await chromium.launch({ executablePath: exe, headless: process.env.PPK_HEADED !== '1', args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && !/status of (402|451)|ERR_FAILED|ERR_CONNECTION_REFUSED/.test(m.text()) && errors.push(m.text()));
let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? '✔' : '✖'} ${what}`);
  if (!ok) failures++;
};

const before = await info();
// The censor: every request to a creator's key server fails.
let blocked = 0;
await page.route(/\/content\/[0-9a-f]{32}\/key\/\d+$/, (r) => (blocked++, r.abort('connectionrefused')));

await page.goto(APP);
// Direct requests (no OHTTP relay): this censor blocks key-server URLs, which the relay would hide from it.
await page.evaluate(() => (localStorage.clear(), localStorage.setItem('tube:ohttp', JSON.stringify('off'))));
await page.reload();
await page.click('#topup');
await page.waitForFunction(() => Number(document.querySelector('#balance')?.textContent) >= 100, null, { timeout: 30_000 });
await page.waitForSelector('.grid .card');
await page.locator('.grid .card', { hasText: 'Why I publish without a platform' }).click();
await page.waitForSelector('.panel ol.log li:has-text("release agents")', { timeout: 15_000 });
expect(true, 'the watch page finds the creator’s signed release terms (3 agents, any 2)');
await page.waitForSelector('video[data-ready]', { timeout: 60_000 }); // the player is ready: play now works
await page.evaluate(() => {
  const v = document.querySelector('video')!;
  v.muted = true;
  v.playbackRate = 4;
  return v.play();
});
await page.waitForFunction(() => document.querySelector('video')!.ended || document.querySelector('.status')!.classList.contains('bad'), null, { timeout: 120_000 });
const status = await page.locator('.status').innerText();
const strip = await page.$$eval('.strip .cell', (cs) => cs.map((c) => c.className.replace('cell ', '')[0]).join(''));
const log = await page.locator('.panel ol.log').innerText();
expect(blocked > 0, `the key server was unreachable (${blocked} requests blocked)`);
expect(status.startsWith('Finished'), `played to the end anyway: ${status}`);
expect(/^v+$/.test(strip), `every key bought and verified (${strip})`);
expect(/buying keys as shares from release agents \(the key server is unreachable\)/.test(log), 'the player fell back to the release agents');
expect(/as 2 shares from release agents/.test(log), 'each key from 2 shares');
await page.screenshot({ path: `${shots}/release-watch.png`, fullPage: true });

const after = await info();
const sold = after.reduce((t, x) => t + x.sharesSold, 0) - before.reduce((t, x) => t + x.sharesSold, 0);
const segments = strip.length;
expect(sold === 2 * segments, `agents sold ${sold} shares for ${segments} keys`);
// The creator's key server collects what agents took for it; agents then forget it.
const t0 = Date.now();
let owed = after.reduce((t, x) => t + x.owedNow, 0);
while (Date.now() - t0 < 90_000) {
  await new Promise((r) => setTimeout(r, 5000));
  owed = (await info()).reduce((t, x) => t + x.owedNow, 0);
  if (owed === 0) break;
}
expect(owed === 0, `the creator’s key server collected its part from the agents (${owed} payments still waiting after ${((Date.now() - t0) / 1000).toFixed(0)} s)`);
expect(errors.length === 0, `no page errors${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`);
await browser.close();
console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
