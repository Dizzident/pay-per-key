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
  page.on('console', (m) => m.type() === 'error' && !/status of (400|402|451)/.test(m.text()) && errors.push(m.text()));
  page.on('response', (r) => r.status() === 400 && errors.push(`400 from ${r.request().method()} ${r.url()}`));
  return page;
}
const ledger = (page: Page) =>
  page.$$eval('.ledger dt', (dts) => Object.fromEntries(dts.map((dt) => [dt.textContent!, dt.nextElementSibling!.textContent!])));
const allClosed = (page: Page) =>
  page.waitForFunction(() => {
    const raw = Object.entries(localStorage).find(([k]) => k.startsWith('tube-channels:'))?.[1];
    return raw !== undefined && (JSON.parse(raw) as { state: string }[]).every((c) => c.state === 'closed');
  }, null, { timeout: 20_000 }).catch(() => {});
async function watch(page: Page, title: string) {
  await page.locator('.grid .card', { hasText: title }).click();
  await page.waitForSelector('.checks li:has-text("signature is valid")', { timeout: 15_000 });
  await page.waitForSelector('video[data-ready]', { timeout: 60_000 }); // the player is ready: play now works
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
  expect(/closed the channel to the key server: \d+ sat change back/.test(log), `channel closed when the video ended: ${log.match(/closed the channel to the key server[^\n]*/)?.[0]}`);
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

// ---- 1b. Prepay the whole video with one signature, leave early, get the unused part back
{
  const page = await newPage();
  await page.goto(COMMONS);
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${COMMONS}#/network`);
  await page.locator('label.radio', { hasText: 'Payment channel' }).locator('input').check();
  await page.selectOption('label.budget select', '0');
  await page.click('#topup');
  await page.waitForFunction(() => parseInt(document.querySelector('#balance')?.textContent ?? '0') >= 100, null, { timeout: 30_000 });
  const start = parseInt(await page.locator('#balance').innerText());
  await page.goto(COMMONS);
  await page.waitForSelector('.grid .card');
  await page.locator('.grid .card', { hasText: 'Zone plate' }).click();
  await page.waitForSelector('.checks li:has-text("signature is valid")', { timeout: 15_000 });
  await page.waitForSelector('video[data-ready]', { timeout: 60_000 }); // the player is ready: play now works
  await page.evaluate(() => {
    const v = document.querySelector('video')!;
    v.muted = true;
    void v.play().catch(() => {});
  });
  await page.waitForFunction(() => document.querySelectorAll('.strip .cell.verified').length >= 2, null, { timeout: 30_000 });
  const total = await page.$$eval('.strip .cell', (cs) => cs.length);
  await page.click('nav a:has-text("Home")'); // leave part-way: the channel is settled for what was used
  await allClosed(page);
  const end = parseInt(await page.locator('#balance').innerText());
  const saved = await page.evaluate(() => JSON.parse(Object.entries(localStorage).find(([k]) => k.startsWith('tube-channels:'))?.[1] ?? '[]') as { state: string; balance: number; used: number; params: { capacity: number } }[]);
  const ch = saved[0]!;
  expect(ch.params.capacity === total * 2 && ch.balance === ch.params.capacity, `one signature prepaid the whole video (${ch.balance} sat for ${total} keys)`);
  expect(ch.state === 'closed' && ch.used < ch.balance, `left after ${ch.used / 2} keys; the channel closed`);
  expect(start - end <= ch.used + 4, `paid ${start - end} sat: the ${ch.used} sat used plus fees, not the ${ch.balance} sat prepaid`);
  // Closing the tab instead. The next visit does NOT take the leftover back by
  // itself (that would link the abandoned viewing to this visit, GAPS V2); the
  // viewer can, knowingly, from Network & wallet.
  await page.locator('.grid .card', { hasText: 'Zone plate' }).click();
  await page.waitForSelector('.checks li:has-text("signature is valid")', { timeout: 15_000 });
  await page.waitForSelector('video[data-ready]', { timeout: 60_000 }); // the player is ready: play now works
  await page.evaluate(() => void document.querySelector('video')!.play().catch(() => {}));
  await page.waitForFunction(() => document.querySelectorAll('.strip .cell.verified').length >= 1, null, { timeout: 30_000 });
  const beforeClose = parseInt(await page.locator('#balance').innerText());
  const storage = await page.evaluate(() => JSON.stringify(localStorage));
  await page.close();
  const again = await newPage();
  await again.goto(COMMONS);
  await again.evaluate((s) => Object.entries(JSON.parse(s) as Record<string, string>).forEach(([k, v]) => localStorage.setItem(k, v)), storage);
  await again.reload();
  await again.waitForSelector('.grid .card');
  await again.waitForTimeout(4000); // time for any automatic settling to have happened
  const stayed = parseInt(await again.locator('#balance').innerText());
  expect(stayed === beforeClose, `after closing the tab mid-video, the next visit does not take the leftover back by itself (${beforeClose} -> ${stayed} sat)`);
  await again.goto(`${COMMONS}#/network`);
  const note = again.locator('p', { hasText: 'closing the tab' });
  await note.waitFor({ timeout: 15_000 });
  expect(/\d+ sat wait in channels/.test(await note.innerText()), `Network & wallet says what is waiting and what taking it back reveals: ${(await note.innerText()).slice(0, 60)}…`);
  await again.click('button:has-text("Close all and take the change back")');
  const back = await again
    .waitForFunction((b) => parseInt(document.querySelector('#balance')?.textContent ?? '0') > b, beforeClose, { timeout: 30_000 })
    .then(() => again.locator('#balance').innerText().then((t) => parseInt(t)), () => stayed);
  expect(back > beforeClose, `the viewer's click took the unused credit back (${beforeClose} -> ${back} sat)`);
  await again.close();
}

// ---- 2. A site sponsors through a channel
{
  const page = await newPage();
  const stats = () => page.evaluate(() => fetch('/api/stats').then((r) => r.json() as Promise<{ wallet: number; inChannels: number; sponsoredSpent: number; sponsoredKeys: number; sponsoredByChannel: number }>));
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
  // Counted by the site as it pays: a sum over all its channels would also move when
  // channels to other creators close or expire (they persist across demo restarts).
  const byChannel = after.sponsoredByChannel - before.sponsoredByChannel;
  expect(spent > 0 && byChannel === after.sponsoredKeys - before.sponsoredKeys, `GameHub paid ${spent} sat for ${byChannel} keys, every one by channel signature to Pete (${after.inChannels} sat left in its channels)`);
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
