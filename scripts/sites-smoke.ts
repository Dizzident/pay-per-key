/**
 * Browser walk-through of three sites on one open network:
 *   GameHub (gaming only, no politics, pays for viewers with an ad, 10% commission),
 *   Calm Corner (invite-only, declines one video), Commons (open, 5% commission).
 * Needs `npm run tube:demo` (and the test mint) running.
 * Usage: tsx scripts/sites-smoke.ts [browserPath] [screenshotDir]   (PPK_HEADED=1 to watch)
 */
import { chromium, type Page } from 'playwright-core';

const exe = process.argv[2] ?? '/usr/bin/brave';
const shots = process.argv[3] ?? '.';
const headed = process.env.PPK_HEADED === '1';
const GAMEHUB = 'http://127.0.0.1:8091/';
const CALM = 'http://127.0.0.1:8092/';
const COMMONS = 'http://127.0.0.1:8090/';

const browser = await chromium.launch({ executablePath: exe, headless: !headed, slowMo: headed ? 200 : 0, args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors: string[] = [];
// (Which request it was, and what it said: the browser's own line tells neither.)
page.on('response', async (r) => r.status() >= 500 && console.log(`  ${r.status()} ${r.request().method()} ${r.url()}: ${(await r.text().catch(() => '')).slice(0, 200)}`));
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && !/status of (402|451)/.test(m.text()) && errors.push(m.text()));
let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? '✔' : '✖'} ${what}`);
  if (!ok) failures++;
};
const cards = (p: Page) => p.$$eval('.grid .card', (cs) => cs.map((c) => ({ title: c.querySelector('.title')!.textContent!, by: c.querySelector('.by')!.textContent!, price: c.querySelector('.price')!.textContent! })));
const fresh = async (url: string) => {
  await page.goto(url);
  await page.evaluate(() => localStorage.clear());
  await page.goto(url);
  await page.waitForSelector('.grid .card');
};
async function watch(base: string, title: string) {
  await page.goto(base);
  await page.locator('.grid .card', { hasText: title }).click();
  await page.waitForSelector('.checks li:has-text("Commission")', { timeout: 15_000 });
}
async function playToEnd(rate = headed ? 2 : 4) {
  await page.waitForSelector('video[data-ready]', { timeout: 60_000 }); // the player is ready: play now works
  await page.evaluate((r) => {
    const v = document.querySelector('video')!;
    v.muted = true;
    v.playbackRate = r;
    void v.play().catch(() => {});
  }, rate);
  await page.waitForFunction(() => document.querySelector('video')!.ended || document.querySelector('.status')!.classList.contains('bad'), null, { timeout: 90_000 });
}
const ledger = async () => Object.fromEntries(await page.$$eval('.ledger dt', (dts) => dts.map((dt) => [dt.textContent!, dt.nextElementSibling!.textContent!])));
const checksText = () => page.locator('.checks').innerText();

// ---------------- GameHub
await fresh(GAMEHUB);
let list = await cards(page);
expect(list.length === 3 && list.every((c) => c.by === 'Pixel Pete'), `GameHub carries Pixel Pete's 3 gaming videos (${list.map((c) => c.title).join('; ')})`);
expect(!list.some((c) => c.title.includes('vote')), 'the gaming video tagged #politics is not on GameHub');
expect(list.every((c) => c.price === 'Free · ad-supported'), 'every GameHub video is free to watch');
expect((await page.locator('.logo').innerText()).includes('GameHub'), 'branded as GameHub');
await page.screenshot({ path: `${shots}/gamehub-home.png` });

await page.goto(`${GAMEHUB}#/site`);
await page.waitForSelector('table.net');
const subs = await page.locator('table.net').innerText();
expect(/refused\s+Should game characters get a vote\?[\s\S]*does not carry #politics/.test(subs), 'submissions log: the #politics video was refused, with the reason');
expect(/refused\s+Drifting across a Sierpiński fractal[\s\S]*only carries #gaming/.test(subs), 'submissions log: off-topic videos were refused');
expect(/accepted\s+Speedrunning a level/.test(subs), 'submissions log: the speedrun video was accepted');
await page.screenshot({ path: `${shots}/gamehub-site.png`, fullPage: true });

await watch(GAMEHUB, 'Speedrunning a level');
let checks = await checksText();
expect(checks.includes('GameHub pays for this video'), 'watch page: GameHub pays');
expect(checks.includes('10% of each payment goes to GameHub'), 'watch page: 10% commission (site asks 10%, creator allows 10%)');
expect((await page.locator('#balance').innerText()) === '0', 'the viewer’s wallet is empty');
await page.waitForSelector('video[data-ready]', { timeout: 60_000 }); // the player is ready: play now works
await page.evaluate((r) => {
  const v = document.querySelector('video')!;
  v.muted = true;
  v.playbackRate = r;
  void v.play().catch(() => {}); // the site pauses it for the ad
}, headed ? 2 : 4);
await page.waitForSelector('.ad:not([hidden])');
expect((await page.locator('.ad').innerText()).includes('This is the ad'), 'an ad is shown before playback');
await page.screenshot({ path: `${shots}/gamehub-ad.png` });
await page.waitForSelector('.ad[hidden]', { state: 'attached', timeout: 10_000 });
await page.waitForFunction(() => document.querySelector('video')!.ended || document.querySelector('.status')!.classList.contains('bad'), null, { timeout: 90_000 });
let status = await page.locator('.status').innerText();
let l = await ledger();
expect(status.startsWith('Finished') && status.includes('12 sat paid by GameHub'), `played to the end on GameHub's money: ${status}`);
expect(l['Paid by you to the creator'] === '0 sat' && l['Your wallet'] === '0 sat', 'the viewer paid nothing');
expect(l['Commission to GameHub'] === '1.2 sat (10%)', `commission credited to GameHub by Pete's key server: ${l['Commission to GameHub']}`);
await page.screenshot({ path: `${shots}/gamehub-watch.png`, fullPage: true });

await watch(GAMEHUB, 'A tour of retro colour palettes');
checks = await checksText();
expect(checks.includes('GameHub waives its commission on this video'), 'per-video: GameHub waives commission on the retro video');
await watch(GAMEHUB, 'Procedural dungeons');
checks = await checksText();
expect(checks.includes('the creator allows no commission on this video'), 'per-video: Pete allows no commission on the procgen video');

// ---------------- Calm Corner
await fresh(CALM);
list = await cards(page);
expect(list.length === 2 && list.every((c) => c.by === 'Kit Fox'), `Calm Corner: only its invited creator, minus the video it declined (${list.map((c) => c.title).join('; ')})`);
await page.goto(`${CALM}#/site`);
await page.waitForSelector('ul.rules');
const rules = await page.locator('ul.rules').innerText();
expect(rules.includes('invite-only (1 invited)') && rules.includes('1 video(s) individually declined'), 'Calm Corner publishes its rules');
await page.screenshot({ path: `${shots}/calm-site.png`, fullPage: true });

// ---------------- Commons: the viewer pays, the site earns 5% where allowed
await fresh(COMMONS);
list = await cards(page);
expect(list.length >= 11, `Commons carries all 11 demo videos, including the #politics one (${list.length} in all)`);
await page.click('#topup');
await page.waitForFunction(() => Number(document.querySelector('#balance')?.textContent) >= 100, null, { timeout: 30_000 });
await watch(COMMONS, 'Should game characters get a vote?');
checks = await checksText();
expect(checks.includes('5% of each payment goes to Commons') && checks.includes('Commons asks 5%, the creator allows up to 10%'), 'Commons takes 5% (the creator allows up to 10%)');
await playToEnd();
status = await page.locator('.status').innerText();
l = await ledger();
expect(status.startsWith('Finished') && l['Paid by you to the creator'] === '6 sat', `viewer paid Pete 6 sat: ${status}`);
expect(l['Commission to Commons'] === '0.3 sat (5%)', `commission credited to Commons: ${l['Commission to Commons']}`);
await watch(COMMONS, 'Drifting across a Sierpiński fractal');
checks = await checksText();
expect(checks.includes('the creator allows commission only for other sites'), 'per-video: Ada allows commission only for GameHub, so Commons gets none');

// GameHub pays Pete through a payment channel, so those earnings are cash only once it closes and is swept; an idle one
// is closed early only when full (audit S6). Until Pete's key server has cash the commission stays owed, and the site
// asks again. The viewer on Commons above paid Pete by token: that is cash, so now it is collected.
type Stats = { commissionReceived: number; commissionOwedMsat: number };
let stats = {} as Stats;
const hub = await browser.newPage();
await hub.goto(GAMEHUB);
for (let i = 0; i < 12; i++) {
  await hub.evaluate(() => fetch('/api/claim', { method: 'POST' }));
  stats = (await hub.evaluate(() => fetch('/api/stats').then((r) => r.json()))) as Stats;
  if (stats.commissionReceived >= 1 && stats.commissionOwedMsat < 1000) break;
  await hub.waitForTimeout(5000);
}
expect(stats.commissionReceived >= 1 && stats.commissionOwedMsat < 1000, `GameHub collected its commission in whole sats, the rest still owed (${JSON.stringify(stats)})`);

console.log(errors.length ? `\npage errors:\n  ${errors.join('\n  ')}` : '\nno page errors');
if (headed) await new Promise((r) => setTimeout(r, 3000));
await browser.close();
process.exit(failures || errors.length ? 1 : 0);
