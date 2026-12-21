/**
 * Browser walk-through of payment channels in ppk·tube:
 *   1. On Commons, a viewer switches to channel payments, watches a video:
 *      one mint swap to open, a signature per key, change back on close.
 *   2. On GameHub, a viewer with an empty wallet watches a sponsored video;
 *      the site pays the creator through its own channel instead of a token per key.
 * Needs `npm run tube:demo` (and the test mint) running.
 * Usage: tsx scripts/channel-smoke.ts [browserPath] [screenshotDir]   (PPK_HEADED=1 to watch)
 */
import { chromium, type Page } from 'playwright-core';

const exe = process.argv[2] ?? '/usr/bin/brave';
const shots = process.argv[3] ?? '.';
const headed = process.env.PPK_HEADED === '1';
const COMMONS = 'http://127.0.0.1:8090/';
const GAMEHUB = 'http://127.0.0.1:8091/';

const browser = await chromium.launch({ executablePath: exe, headless: !headed, slowMo: headed ? 150 : 0, args: ['--autoplay-policy=no-user-gesture-required'] });
const errors: string[] = [];
let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? '✔' : '✖'} ${what}`);
  if (!ok) failures++;
};
async function newPage() {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/status of (402|451)/.test(m.text()) && errors.push(m.text()));
  return page;
}
const ledger = (page: Page) =>
  page.$$eval('.ledger dt', (dts) => Object.fromEntries(dts.map((dt) => [dt.textContent!, dt.nextElementSibling!.textContent!])));
async function watch(page: Page, title: string) {
  await page.locator('.grid .card', { hasText: title }).click();
  await page.waitForSelector('.checks li:has-text("signature is valid")', { timeout: 15_000 });
  await page.evaluate((rate) => {
    const v = document.querySelector('video')!;
    v.muted = true;
    v.playbackRate = rate;
    void v.play().catch(() => {});
  }, headed ? 2 : 4);
  await page.waitForFunction(() => document.querySelector('video')!.ended || document.querySelector('.status')!.classList.contains('bad'), null, { timeout: 120_000 });
}

// ---- 1. A viewer pays through a channel
{
  const page = await newPage();
  await page.goto(COMMONS);
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${COMMONS}#/network`);
  await page.locator('label.radio', { hasText: 'Payment channel' }).locator('input').check();
  await page.click('#topup');
  await page.waitForFunction(() => parseInt(document.querySelector('#balance')?.textContent ?? '0') >= 100, null, { timeout: 30_000 });
  const start = parseInt(await page.locator('#balance').innerText());
  await page.goto(COMMONS);
  await page.waitForSelector('.grid .card');
  await watch(page, 'Slow gradients for focus');
  const status = await page.locator('.status').innerText();
  const strip = await page.$$eval('.strip .cell', (cs) => cs.map((c) => c.className.replace('cell ', '')[0]).join(''));
  expect(status.startsWith('Finished'), `played to the end: ${status}`);
  expect(/^v+$/.test(strip), `every segment bought and verified (${strip})`);
  await page.waitForFunction(() => /closed the payment channel/.test(document.querySelector('.panel ol.log')?.textContent ?? ''), null, { timeout: 20_000 }).catch(() => {});
  const log = await page.locator('.panel ol.log').innerText();
  const keys = strip.length;
  expect(/opened a payment channel to Kit Fox/.test(log), 'one channel opened (one mint swap)');
  expect((log.match(/by channel signature/g) ?? []).length === keys, `all ${keys} keys paid by signature, no mint call`);
  expect(/closed the payment channel: \d+ sat change back/.test(log), `channel closed when the video ended: ${log.match(/closed the payment channel[^\n]*/)?.[0]}`);
  const l = await ledger(page);
  const paid = parseInt(l['Paid by you to the creator']!);
  const end = parseInt(await page.locator('#balance').innerText());
  expect(paid === keys * 2, `paid ${paid} sat for ${keys} keys at 2 sat`);
  expect(start - end - paid <= 4, `fees: ${start - end - paid} sat for the whole video (a whole sat per swap: open, close, sweeps), not per key`);
  const saved = await page.evaluate(() => JSON.parse(Object.entries(localStorage).find(([k]) => k.startsWith('tube-channels:'))?.[1] ?? '[]') as { state: string }[]);
  expect(saved.length === 1 && saved[0]!.state === 'closed', 'the channel is recorded as closed');
  await page.screenshot({ path: `${shots}/channel-watch.png`, fullPage: true });
  await page.close();
}

// ---- 2. A site sponsors through a channel
{
  const page = await newPage();
  const stats = () => page.evaluate(() => fetch('/api/stats').then((r) => r.json() as Promise<{ wallet: number; inChannels: number; sponsoredSpent: number }>));
  await page.goto(GAMEHUB);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector('.grid .card');
  const before = await stats();
  await watch(page, 'Speedrunning a level that doesn');
  const status = await page.locator('.status').innerText();
  const after = await stats();
  const spent = after.sponsoredSpent - before.sponsoredSpent;
  expect(status.startsWith('Finished') && /0 sat paid by you/.test(status), `free for the viewer: ${status}`);
  // Same channel as before, or a new 200-sat one (if Pete had closed the old one to collect his earnings).
  const viaChannel = after.inChannels === before.inChannels - spent || after.inChannels === 200 - spent;
  expect(spent > 0 && viaChannel, `GameHub paid ${spent} sat out of its channel to Pete (${after.inChannels} sat left in it)`);
  await page.goto(`${GAMEHUB}#/site`);
  await page.waitForSelector('dl.ledger.wide');
  const site = await page.locator('dl.ledger.wide').innerText();
  expect(/waiting in payment channels/.test(site), `the site page shows its channel: ${site.split('\n').find((x) => /Site wallet/.test(x)) ?? ''} ${site.match(/\d+ sat \(\+\d+ sat waiting[^)]*\)/)?.[0] ?? ''}`);
  await page.close();
}

console.log(errors.length ? `\npage errors:\n  ${errors.join('\n  ')}` : '\nno page errors');
if (headed) await new Promise((r) => setTimeout(r, 3000));
await browser.close();
process.exit(failures || errors.length ? 1 : 0);
