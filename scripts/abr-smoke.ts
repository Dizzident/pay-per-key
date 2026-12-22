/**
 * Browser check of adaptive bitrate (M1): a video in three qualities, the
 * quality changed mid-video, and no key bought twice.
 * Needs `npm run tube:demo` running and a video published with renditions:
 *   npm run tube:publish -- --name "Ada Lattice" --title "Three qualities, one set of keys" --generate 24 --renditions 240,144
 * Usage: tsx scripts/abr-smoke.ts [browserPath] [screenshotDir]
 */
import { chromium } from 'playwright-core';
import { readFile, readdir } from 'node:fs/promises';

const exe = process.argv[2] ?? '/usr/bin/brave';
const shots = process.argv[3] ?? '.';
const APP = 'http://127.0.0.1:8090/';
const TITLE = 'Three qualities, one set of keys';

const browser = await chromium.launch({ executablePath: exe, headless: process.env.PPK_HEADED !== '1', args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && !/status of (402|451)/.test(m.text()) && errors.push(m.text()));
let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? '✔' : '✖'} ${what}`);
  if (!ok) failures++;
};
const fetched: string[] = [];
page.on('request', (r) => {
  const u = r.url();
  if (/\/[0-9a-f]{64}$/.test(u)) fetched.push(u.slice(-64));
});

await page.goto(APP);
// Direct requests (no OHTTP relay), so the segment URLs fetched are visible here.
await page.evaluate(() => (localStorage.clear(), localStorage.setItem('tube:ohttp', JSON.stringify('off'))));
await page.reload();
await page.click('#topup');
await page.waitForFunction(() => Number(document.querySelector('#balance')?.textContent) >= 100, null, { timeout: 30_000 });
await page.fill('#q', 'qualities');
await page.press('#q', 'Enter');
await page.locator('.grid .card', { hasText: TITLE }).click();
await page.waitForSelector('select.quality:not([hidden])', { timeout: 15_000 });
const options = await page.$$eval('select.quality option', (os) => os.map((o) => o.textContent));
expect(options.length === 4 && /360p/.test(options[1]!) && /144p/.test(options[3]!), `quality menu: ${options.join(' | ')}`);
// The signed manifest, from the creator's output (for the hashes of each level).
type M = { title: string; segments: { cipherSha256: string }[]; renditions: { segments: { cipherSha256: string }[] }[] };
let manifest: M | undefined;
for (const dir of await readdir('out/tube/creators/ada-lattice/public').catch(() => [] as string[])) {
  const m = await readFile(`out/tube/creators/ada-lattice/public/${dir}/manifest.json`, 'utf8').then((t) => (JSON.parse(t) as { manifest: M }).manifest, () => undefined);
  if (m?.title === TITLE) manifest = m;
}

// Start at the best quality, then drop to 144p after two keys.
await page.selectOption('select.quality', '0');
await page.waitForSelector('video[data-ready]', { timeout: 60_000 }); // the player is ready: play now works
await page.evaluate(() => {
  const v = document.querySelector('video')!;
  v.muted = true;
  v.playbackRate = 2;
  return v.play();
});
await page.waitForFunction(() => document.querySelectorAll('.strip .cell.verified').length >= 2, null, { timeout: 60_000 });
await page.selectOption('select.quality', '2');
await page.waitForSelector('.panel ol.log li:has-text("now playing 144p")', { timeout: 30_000 });
await page.evaluate(() => (document.querySelector('video')!.playbackRate = 4));
await page.waitForFunction(() => document.querySelector('video')!.ended || document.querySelector('.status')!.classList.contains('bad'), null, { timeout: 120_000 });
const status = await page.locator('.status').innerText();
const strip = await page.$$eval('.strip .cell', (cs) => cs.map((c) => c.className.replace('cell ', '')[0]).join(''));
const log = await page.locator('.panel ol.log').innerText();
expect(status.startsWith('Finished'), `played to the end: ${status}`);
expect(/^v+$/.test(strip), `every key bought once and verified (${strip})`);
const keys = Number(/Finished: (\d+) keys/.exec(status)?.[1]);
const paid = Number(/(\d+) sat paid by you/.exec(status)?.[1]);
expect(keys === strip.length && paid === strip.length, `${keys} keys for ${strip.length} segments, ${paid} sat: changing quality bought nothing twice`);
expect(/now playing 144p/.test(log), 'switched to 144p mid-video');
if (manifest) {
  const low = new Set(manifest.renditions[1]!.segments.map((s) => s.cipherSha256));
  const high = new Set(manifest.segments.map((s) => s.cipherSha256));
  const lowGot = fetched.filter((x) => low.has(x)).length;
  const highGot = fetched.filter((x) => high.has(x)).length;
  expect(lowGot > 0 && highGot > 0, `segments fetched at 360p (${highGot}) and at 144p (${lowGot})`);
} else expect(false, 'found the manifest in out/tube');
await page.screenshot({ path: `${shots}/abr-watch.png`, fullPage: true });
if (process.env.PPK_LOG) console.log(log.split("\n").filter((l) => /sat|channel|prepaid/.test(l)).join("\n"));
expect(errors.length === 0, `no page errors${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`);
await browser.close();
console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
