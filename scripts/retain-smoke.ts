/**
 * Browser walk-through of retainers (docs/RETAINERS.md):
 *   1. A viewer whose free mirrors are busy brings the demo's seeders in.
 *   2. The creator's agent tests them and buys capacity ahead, by itself.
 *   3. A new viewer in the default "Per segment" mode, with seeder tokens off,
 *      whose free mirrors are busy after the first segment, gets the rest from
 *      the retained seeders for tickets, and pays only for keys.
 *   4. The page then shows what those seeders delivered, from the record.
 * Needs a fresh `npm run tube:demo -- --fresh --retain` (and the test mint).
 * Usage: tsx scripts/retain-smoke.ts [--offset 1000] [browserPath] [screenshotDir]
 */
import { chromium, type Page } from 'playwright-core';

const at = process.argv.indexOf('--offset');
const offset = at > 0 ? Number(process.argv[at + 1]) : 0;
const args = process.argv.slice(2).filter((_, i) => at < 0 || (i !== at - 2 && i !== at - 1));
const exe = args[0] ?? '/usr/bin/brave';
const shots = args[1] ?? '.';
const SITE = `http://127.0.0.1:${8090 + offset}/`;
const SEEDERS = [7301, 7302].map((p) => `http://127.0.0.1:${p + offset}`);
const TITLE = "Conway's Game of Life";
const SEGMENT = new RegExp(`^http://127\\.0\\.0\\.1:(${7101 + offset}|${7102 + offset})/[0-9a-f]{64}$`);

const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const errors: string[] = [];
let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? '✔' : '✖'} ${what}`);
  if (!ok) failures++;
};
const until = async (cond: () => Promise<boolean>, ms: number) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 1000))) if (await cond()) return true;
  return false;
};
const stats = () => Promise.all(SEEDERS.map((u) => fetch(`${u}/stats`).then((r) => r.json() as Promise<{ name: string; prepaidServed: number; segmentsSold: number }>)));
const ledger = (page: Page) => page.$$eval('.ledger dt', (dts) => Object.fromEntries(dts.map((dt) => [dt.textContent!, dt.nextElementSibling!.textContent!])));

/** Watch it to the end; the free mirrors serve the first `free` segment requests, then say busy. */
async function watch(mode: string, free: number) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/status of (402|404|409|451|503)|ERR_NETWORK_CHANGED/.test(m.text()) && errors.push(m.text()));
  await page.route(SEGMENT, (r) => (free-- > 0 ? r.continue() : r.fulfill({ status: 503, headers: { 'X-Reason': 'busy: over capacity', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'X-Reason' }, body: 'busy' })));
  await page.goto(SITE);
  await page.evaluate((m) => (localStorage.clear(), localStorage.setItem('tube:ohttp', JSON.stringify('off')), localStorage.setItem('tube:mode', JSON.stringify(m))), mode);
  await page.reload();
  await page.click('#topup');
  await page.waitForFunction(() => parseInt(document.querySelector('#balance')?.textContent ?? '0') >= 100, null, { timeout: 30_000 });
  await page.locator('.grid .card', { hasText: TITLE }).click();
  await page.waitForSelector('video[data-ready]', { timeout: 60_000 });
  await page.evaluate(() => {
    const v = document.querySelector('video')!;
    v.muted = true;
    v.playbackRate = 4;
    void v.play().catch(() => {});
  });
  await page.waitForFunction(() => document.querySelector('video')!.ended || document.querySelector('.status')!.classList.contains('bad'), null, { timeout: 120_000 });
  return page;
}

await (await watch('channel', 0)).close();
expect((await stats()).some((s) => s.segmentsSold > 0), 'a viewer’s demand brought a seeder in');
const room = () => Promise.all(SEEDERS.map((u) => fetch(`${u}/capacity`).then(async (r) => ((await r.json()) as { room: number }).room)));
expect(await until(async () => (await room()).some((r) => r < 100_000), 90_000), `the creator’s agent tested it and bought capacity ahead, unasked (room left: ${(await room()).join(', ')})`);
await new Promise((r) => setTimeout(r, 3000)); // the list goes out

const before = await stats();
const page = await watch('online', 1);
const status = await page.locator('.status').innerText();
expect(status.startsWith('Finished'), `a viewer who pays no seeder played to the end though the mirrors were busy: ${status}`);
const log = await page.locator('.panel ol.log').innerText();
const n = (log.match(/for a ticket \(paid ahead by the creator\), hash ok/g) ?? []).length;
expect(n > 0, `${n} segments came for tickets`);
const l = await ledger(page);
expect(!l['Paid to seeders for bandwidth'], `nothing paid to seeders: ${JSON.stringify(l)}`);
const served = (await stats()).reduce((t, s) => t + s.prepaidServed, 0) - before.reduce((t, s) => t + s.prepaidServed, 0);
expect(served >= n, `the seeders served ${served} against what was bought ahead (the agent’s own tests included)`);
await page.close();

let shown = '';
const ok = await until(async () => {
  const p = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await p.goto(SITE);
  await p.locator('.grid .card', { hasText: TITLE }).click();
  await p.getByText('Seeders this creator retains').waitFor({ timeout: 15_000 }).catch(() => undefined);
  shown = await p.locator('.panels').innerText().then((t) => t.slice(Math.max(0, t.indexOf('Seeders this creator retains'))).slice(0, 420));
  const good = [...shown.matchAll(/(\d+) segments? delivered/g)].reduce((t, x) => t + Number(x[1]), 0) >= n && /unbroken/.test(shown);
  if (good) await p.screenshot({ path: `${shots}/retain-1-record.png` });
  await p.close();
  return good;
}, 90_000);
expect(ok, `the page shows what they delivered, from the record: ${shown.replace(/\n/g, ' | ')}`);

await browser.close();
console.log(errors.length ? `\npage errors:\n  ${errors.join('\n  ')}` : '\nno page errors');
process.exit(failures || errors.length ? 1 : 0);
