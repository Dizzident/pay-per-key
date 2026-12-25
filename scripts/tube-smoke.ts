/**
 * Browser walk-through of the ppk·tube demo: discover, search, pay to watch a
 * censored creator's video, comment, subscribe, and drop a relay.
 * Needs `npm run tube:demo` (and the test mint) running.
 * Usage: tsx scripts/tube-smoke.ts [browserPath] [screenshotDir]   (PPK_HEADED=1 to watch)
 */
import { chromium } from 'playwright-core';

const exe = process.argv[2] ?? '/usr/bin/brave';
const shots = process.argv[3] ?? '.';
const APP = 'http://127.0.0.1:8090/';
const headed = process.env.PPK_HEADED === '1';

const browser = await chromium.launch({ executablePath: exe, headless: !headed, slowMo: headed ? 250 : 0, args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
// 402s are expected (every key starts with a Payment Required challenge); 451s are the censoring mirror.
page.on('console', (m) => m.type() === 'error' && !/status of (402|451)/.test(m.text()) && errors.push(m.text()));
let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? '✔' : '✖'} ${what}`);
  if (!ok) failures++;
};
const cards = () => page.$$eval('.grid .card', (cs) => cs.map((c) => ({ title: c.querySelector('.title')!.textContent!, by: c.querySelector('.by')!.textContent!, sub: c.querySelector('.sub')!.textContent! })));

await page.goto(APP);
await page.evaluate(() => localStorage.clear());
await page.reload();
await page.waitForSelector('.grid .card');
// Thumbnails load lazily, through the OHTTP relay, as they come into view: scroll them all in, then wait for each to decode.
await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
await page
  .waitForFunction(() => [...document.querySelectorAll('.grid img')].every((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0), null, { timeout: 30_000 })
  .catch(() => undefined);
await page.evaluate(() => window.scrollTo(0, 0));
let list = await cards();
// 11 demo videos, plus any published since (npm run tube:publish).
const allVideos = list.length;
expect(allVideos >= 11, `home lists all 11 demo videos from 4 creators (${list.length} in all)`);
const rosa = list.filter((c) => c.by === 'Rosa Quill');
expect(rosa.length === 2 && rosa.every((c) => c.sub.includes('on 1 of 2 relays')), "Rosa's videos are found, though only on 1 of 2 relays");
expect(list.filter((c) => c.by !== 'Rosa Quill').every((c) => c.sub.includes('on 2 of 2 relays')), 'everyone else is on both relays');
expect(await page.$$eval('.grid img', (is) => is.every((i) => (i as HTMLImageElement).naturalWidth > 0)), "every thumbnail loads (Rosa's via Mirror B after Mirror A refuses)");
await page.screenshot({ path: `${shots}/tube-home.png` });

await page.fill('#q', 'fractal');
await page.press('#q', 'Enter');
await page.waitForSelector('h1:has-text("Results")');
await page.waitForSelector('.grid .card');
list = await cards();
expect(list.length === 1 && list[0]!.title.includes('Sierpiński'), `search "fractal" finds the Sierpiński video (${list.map((c) => c.title).join(', ')})`);
await page.goto(`${APP}#/t/calm`);
await page.waitForSelector('h1:has-text("#calm")');
await page.waitForSelector('.grid .card');
expect((await cards()).length === 2, 'topic #calm lists 2 videos');

await page.click('#topup');
await page.waitForFunction(() => Number(document.querySelector('#balance')?.textContent) >= 100, null, { timeout: 30_000 });
expect(true, `wallet topped up: ${await page.locator('#balance').innerText()} sat`);

await page.goto(APP);
await page.locator('.grid .card', { hasText: 'Why I publish without a platform' }).click();
await page.waitForSelector('.checks li:has-text("signature is valid")', { timeout: 15_000 });
const checks = await page.locator('.checks').innerText();
expect(checks.includes('not returned by Relay B'), 'watch page shows that Relay B withheld the announcement');
await page.waitForSelector('video[data-ready]', { timeout: 60_000 }); // the player is ready: play now works
await page.evaluate((rate) => {
  const v = document.querySelector('video')!;
  v.muted = true;
  v.playbackRate = rate;
  return v.play();
}, headed ? 2 : 4);
await page.waitForFunction(() => document.querySelector('video')!.ended || document.querySelector('.status')!.classList.contains('bad'), null, { timeout: 90_000 });
const status = await page.locator('.status').innerText();
const strip = await page.$$eval('.strip .cell', (cs) => cs.map((c) => c.className.replace('cell ', '')[0]).join(''));
const log = await page.locator('.panel ol.log').innerText();
expect(status.startsWith('Finished'), `played to the end: ${status}`);
expect(/^v+$/.test(strip), `every segment bought and verified (${strip})`);
expect(/Mirror A refused \(451/.test(log), 'Mirror A refused (451) and the player moved on');
expect(/from Mirror B, hash ok/.test(log), 'segments came from Mirror B, hash-checked');
const mirrorARefusals = (log.match(/Mirror A refused/g) ?? []).length;
expect(mirrorARefusals <= 2, `after a refusal the player stops asking Mirror A first (${mirrorARefusals} refusals)`);
await page.screenshot({ path: `${shots}/tube-watch.png`, fullPage: true });

await page.fill('.comment-form textarea', 'Found this even though one relay dropped you. Paid 5 sat, no account.');
await page.click('.comment-form button');
// (A post goes on each relay's next poll slot, 15 s apart, and its gateway holds it a while: review-dec F4.)
await page.waitForFunction(() => /Relay [AB]: /.test(document.querySelector('.post-result')?.textContent ?? ''), null, { timeout: 90_000 });
await page.waitForFunction(() => document.querySelector('.comment-list')?.textContent?.includes('(you)'), null, { timeout: 5000 }).catch(() => {});
const saved = await page.locator('.post-result').innerText();
expect(/Relay A: (saved|held)/.test(saved) && /Relay B: (saved|held)/.test(saved), `comment taken for both relays (${saved})`);
expect((await page.locator('.comment-list').innerText()).includes('(you)'), 'comment appears, marked as yours');

await page.click('.channel-row .subscribe');
await page.goto(`${APP}#/subs`);
await page.waitForSelector('.grid .card');
list = await cards();
expect(list.length === 2 && list.every((c) => c.by === 'Rosa Quill'), 'subscriptions feed shows Rosa’s 2 videos');

await page.goto(`${APP}#/network`);
await page.locator('table.net tr', { hasText: 'Relay A' }).locator('input').uncheck();
await page.goto(APP);
await page.waitForSelector('.grid .card');
list = await cards();
expect(list.length === allVideos - 2 && !list.some((c) => c.by === 'Rosa Quill'), `with only Relay B, Rosa disappears (${list.length} videos): censorship works only if you rely on one relay`);
await page.goto(`${APP}#/network`);
await page.locator('table.net tr', { hasText: 'Relay A' }).locator('input').check();
await page.screenshot({ path: `${shots}/tube-network.png`, fullPage: true });

console.log(errors.length ? `\npage errors:\n  ${errors.join('\n  ')}` : '\nno page errors');
if (headed) await new Promise((r) => setTimeout(r, 3000));
await browser.close();
process.exit(failures || errors.length ? 1 : 0);
