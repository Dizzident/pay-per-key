/**
 * Browser walk-through of "Search the whole index" on Commons
 * (docs/DISTRIBUTED_SEARCH.md, "In the app"): off at first; turned on, it
 * shows the size and the price before anything is paid; downloaded through the
 * OHTTP relay and kept in IndexedDB; searched in a worker with every request
 * of the page recorded: whatever the words, a search sends what opening
 * "About" sends (the poll of the Nostr relays every page has, which carries no
 * content), and it works with the network cut. Opened again at the next visit;
 * a damaged copy falls back with a message; deleted, nothing is left.
 * Needs `npm run tube:demo` (and the test mint) running.
 * Usage: tsx scripts/fullsearch-smoke.ts [browserPath] [screenshotDir] [portOffset]   (PPK_HEADED=1 to watch)
 * portOffset: that of the demo (tube:demo --port-offset).
 */
import { chromium, type BrowserContext, type Page } from 'playwright-core';

const exe = process.argv[2] ?? '/usr/bin/brave';
const shots = process.argv[3] ?? '.';
const APP = `http://127.0.0.1:${8090 + Number(process.argv[4] ?? 0)}/`;

const browser = await chromium.launch({ executablePath: exe, headless: process.env.PPK_HEADED !== '1', args: ['--autoplay-policy=no-user-gesture-required'] });
const errors: string[] = [];
let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? '✔' : '✖'} ${what}`);
  if (!ok) failures++;
};
/** A new visitor, and everything their page sends: requests (the workers' too) and WebSocket messages. */
async function visitor(): Promise<{ ctx: BrowserContext; page: Page; sent: string[] }> {
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 1000 } });
  const sent: string[] = [];
  ctx.on('request', (r) => void (/^(blob|data):/.test(r.url()) || sent.push(`${r.method()} ${r.url()}${r.method() === 'GET' ? '' : ` ${r.postDataBuffer()?.length ?? '?'} bytes`}`)));
  const page = await ctx.newPage();
  page.on('websocket', (ws) => ws.on('framesent', (f) => void sent.push(`${ws.url()} ${String(f.payload)}`)));
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/status of (402|451)|ERR_INTERNET_DISCONNECTED/.test(m.text()) && errors.push(m.text()));
  return { ctx, page, sent };
}
const quiet = async (v: { page: Page; sent: string[] }) => {
  // Until nothing has been sent for two seconds: what loading the page asks for is over.
  for (let n = -1; n !== v.sent.length; ) (n = v.sent.length), await v.page.waitForTimeout(2000);
};
const balance = async (p: Page) => Number(/^(\d+)/.exec(await p.locator('#balance').innerText())?.[1] ?? NaN);
const search = async (p: Page, q: string) => {
  await p.fill('#q', q);
  await p.press('#q', 'Enter');
  await p.waitForFunction((x) => document.querySelector('main h1')?.textContent === `Results for “${x}”`, q, { timeout: 20_000 });
};
const settings = async (p: Page) => {
  await p.goto(`${APP}#/network`);
  await p.waitForSelector('#full-search');
};
const kept = (p: Page) =>
  p.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const r = indexedDB.open('ppk-search-index');
        r.onerror = () => reject(r.error);
        r.onsuccess = () => {
          if (!r.result.objectStoreNames.contains('packs')) return resolve(0);
          const n = r.result.transaction('packs').objectStore('packs').count();
          n.onsuccess = () => (resolve(n.result), r.result.close());
        };
      }),
  );

const v = await visitor();
const { page } = v;
await page.goto(APP);
await page.waitForSelector('.grid .card');
await page.click('#topup');
await page.waitForFunction(() => parseInt(document.querySelector('#balance')?.textContent ?? '0') >= 100, null, { timeout: 60_000 });

// ---- off, unless turned on
await search(page, 'fractal');
expect((await page.locator('main').innerText()).includes('videos cached in this browser'), 'off at first: a search covers the listings cached here');
await settings(page);
expect(!(await page.isChecked('#full-search-on')), 'the setting is off');
const label = await page.locator('#full-search').innerText();
expect(/Whose index: Commons/.test(label) && /nothing is downloaded or paid until you agree/.test(label), 'it says whose index it is, and that nothing happens until the viewer agrees');
expect(/ who learns|reveals/i.test(label), 'it offers what it reveals, and to whom');

// ---- on: the size and the price first
const had = await balance(page);
await page.check('#full-search-on');
await page.waitForSelector('#full-search-offer', { timeout: 30_000 }).catch(async () => console.log(await page.locator('#full-search').innerText()));
const offer = await page.locator('#full-search-offer').innerText();
expect(/\d+(\.\d+)? [KMG]?B/.test(offer) && /at most \d+ sat/.test(offer), `turned on, it shows the size and the price: "${offer}"`);
expect((await balance(page)) === had && (await kept(page)) === 0, 'nothing is paid or kept before the viewer agrees');
await page.screenshot({ path: `${shots}/fullsearch-offer.png` });

await page.click('#full-search-download');
await page.waitForSelector('#full-search-ready', { timeout: 60_000 }).catch(async () => console.log(await page.locator('#full-search').innerText()));
const cost = had - (await balance(page));
const most = Number(/at most (\d+) sat/.exec(offer)?.[1]);
expect(cost > 0 && cost <= most, `downloaded for ${cost} sat (at most ${most} agreed); ${await kept(page)} part(s) in IndexedDB`);
await page.screenshot({ path: `${shots}/fullsearch-ready.png` });

// ---- searches: nothing is sent, whatever the words
// What every page sends, whatever it is: "About" has nothing to load. (Long enough for its polls.)
await page.goto(`${APP}#/`);
await page.waitForTimeout(5000);
v.sent.length = 0;
await page.goto(`${APP}#/about`);
await page.waitForTimeout(25_000);
const everyPage = new Set(v.sent);
console.log(`    (every page sends: ${[...everyPage].join(' | ') || 'nothing'})`);
const more = () => v.sent.filter((s) => !everyPage.has(s));
v.sent.length = 0;
let first = -1;
for (const q of ['fractal', 'zzsecretword', 'gam', 'speedrunning level', '#calm']) {
  v.sent.length = 0;
  await search(page, q);
  await page.waitForTimeout(1000);
  const n = await page.locator('.grid .card').count();
  if (first < 0) first = v.sent.length;
  expect(!more().length && v.sent.length === first, `searching "${q}" (${n} found) sent what every page sends, and nothing else (${v.sent.length} requests)${more().length ? `: ${more().slice(0, 5).join(' | ')}` : ''}`);
}
await search(page, 'fractal');
expect((await page.locator('#searched').innerText()).includes('index of Commons'), `the page says what was searched: "${await page.locator('#searched').innerText()}"`);
expect((await page.locator('.grid .card').count()) === 1 && (await page.locator('.grid .card img').count()) === 0, 'the Sierpiński video is found, and its preview is not fetched by itself');
await page.screenshot({ path: `${shots}/fullsearch-results.png` });
await v.ctx.setOffline(true);
await search(page, 'speedrunning');
expect((await page.locator('.grid .card').count()) >= 1, 'with the network cut, searches still answer');
await v.ctx.setOffline(false);
await search(page, 'fractal');
await page.locator('.grid .card').first().click();
await page.waitForSelector('.checks li', { timeout: 20_000 });
expect(true, 'a result opens its watch page');

// ---- the next visit
v.sent.length = 0;
await page.goto('about:blank');
await page.goto(APP);
await page.waitForSelector('.grid .card');
await quiet(v);
const toSite = (sent: string[]) => sent.filter((s) => s.startsWith(`GET ${APP}`)).sort().join('\n');
const withIndex = toSite(v.sent);
v.sent.length = 0;
await search(page, 'fractal');
await page.waitForTimeout(1000);
expect((await page.locator('#searched').innerText()).includes('index of Commons') && !more().length, 'the next visit has the index, and a search still sends only what every page does');
const other = await visitor();
await other.page.goto(APP);
await other.page.waitForSelector('.grid .card');
await quiet(other);
expect(toSite(other.sent) === withIndex && withIndex.includes('fullsearch-worker.js'), 'the site is asked for the same files by a viewer with the index and one without');
await other.ctx.close();

// ---- a damaged copy
await page.evaluate(
  () =>
    new Promise<void>((resolve) => {
      const r = indexedDB.open('ppk-search-index');
      r.onsuccess = () => {
        const t = r.result.transaction('packs', 'readwrite');
        const s = t.objectStore('packs');
        s.openCursor().onsuccess = (e) => {
          const c = (e.target as IDBRequest<IDBCursorWithValue>).result;
          const b = c.value as Uint8Array;
          b[b.length >> 1]! ^= 1;
          c.update(b);
        };
        t.oncomplete = () => (r.result.close(), resolve());
      };
    }),
);
await page.reload();
await page.waitForSelector('main h1');
await search(page, 'fractal');
await page.waitForSelector('#fallback', { timeout: 20_000 }).catch(() => undefined);
expect(/damaged/.test(await page.locator('#fallback').innerText().catch(() => '')) && (await page.locator('.grid .card').count()) === 1, 'a damaged copy is not used: the search falls back to the cached listings, and says so');
await page.screenshot({ path: `${shots}/fullsearch-fallback.png` });

// ---- deleted
await settings(page);
await page.click('#full-search-look');
await page.click('#full-search-download', { timeout: 30_000 });
await page.waitForSelector('#full-search-ready', { timeout: 60_000 });
expect(true, 'the damaged part is offered and fetched again');
await page.click('#full-search-delete');
await page.waitForFunction(() => /deleted/.test(document.querySelector('#full-search-message')?.textContent ?? ''), null, { timeout: 10_000 });
expect((await kept(page)) === 0 && !(await page.isChecked('#full-search-on')), 'deleted: nothing is left in IndexedDB, and the setting is off');

expect(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`);
await browser.close();
console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
