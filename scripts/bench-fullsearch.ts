/**
 * "Search the whole index" in a real browser, at scale
 * (docs/DISTRIBUTED_SEARCH.md, "In the app"): the app of a site whose
 * publisher indexed `--videos` synthetic videos (scripts/lib/dsearch-synth.ts),
 * a search node, a Nostr relay and an OHTTP relay, all on this machine.
 * Reports what is downloaded and paid, how long the download, the opening and
 * the next visit's opening take, the longest the page's own thread was held
 * up, the memory of the page's process (the worker is in it), and the time
 * per search (in the worker, and until the results are on the page).
 *
 * Usage: tsx scripts/bench-fullsearch.ts [--videos 10000] [--browser /usr/bin/brave]
 * Needs the test mint on :3338 (or PPK_MINT). Linux (memory is read from /proc).
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { generateSecretKey } from 'nostr-tools/pure';
import { chromium, type Page } from 'playwright-core';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { bytesToHex } from '../src/lib/iso.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { startOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import { IndexBuilder, indexEvent, manifestBytes } from '../src/tube/dsearch/index.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { RelayPool, pubkeyOf } from '../src/tube/nostr.ts';
import { startNostrGateway } from '../src/tube/nostr-gateway.ts';
import { relayHttpUrl } from '../src/tube/nostr-ohttp.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSite } from '../src/tube/site-server.ts';
import { buildWeb } from '../src/web/build.ts';
import { synthCatalogue } from './lib/dsearch-synth.ts';

const { values: a } = parseArgs({ options: { videos: { type: 'string', default: '10000' }, browser: { type: 'string', default: '/usr/bin/brave' } } });
const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const n = Number(a.videos);
const newSk = () => bytesToHex(generateSecretKey());
const med = (xs: number[]) => [...xs].sort((x, y) => x - y)[xs.length >> 1]!;
const max = (xs: number[]) => Math.max(0, ...xs);
const mb = (b: number) => `${(b / 1e6).toFixed(1)} MB`;

const syn = synthCatalogue(n);
let t = performance.now();
const b = new IndexBuilder({ createdAt: Math.floor(Date.now() / 1000) });
for (let i = 0; i < n; i++) {
  const v = syn.video(i);
  b.add(v, syn.names.get(v.pubkey) ?? '');
}
const index = b.finish();
const bytes = index.packs.reduce((s, p) => s + p.length, 0);
console.log(`index of ${n} videos: ${mb(bytes)} in ${index.packs.length} parts, manifest ${mb(manifestBytes(index.manifest).length)} (made, with the videos' signatures, in ${((performance.now() - t) / 1000).toFixed(1)} s)`);

const root = await mkdtemp(join(tmpdir(), 'ppk-bench-fullsearch-'));
const publisherSk = newSk();
const event = indexEvent('videos', index.manifest, publisherSk);
const relay = await startRelay({ name: 'relay', port: 0 });
const pool = new RelayPool([relay.url]);
const node = await startSearchNode({ name: 'node', dir: join(root, 'node'), host: '127.0.0.21', nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600 }, relays: pool });
const funds = await ViewerWallet.open(MINT);
await funds.topUp(50);
await new IndexFunder({ payer: await ChannelPayer.load(funds), index, event }).place(node.url);
await pool.publish(event);
const ohttp = await startOhttpRelay();
const mintGw = await startOhttpGateway({ targets: [MINT] });
const nostrGw = await startNostrGateway({ relays: [relay.url] });
const { tube } = await buildWeb();
const site = await startSite({
  dir: join(root, 'site'), appDir: tube, port: 0, mint: MINT, mirrors: [], readRelays: [{ url: relay.url, name: 'relay', note: '' }],
  initialPolicy: { name: 'Bench', tagline: '', accent: '#888', topics: {}, creators: { mode: 'open' } } as never,
  ohttp: { relay: ohttp.url, gateways: { [new URL(MINT).origin]: mintGw.gateway, [new URL(relayHttpUrl(relay.url)).origin]: nostrGw.gateway } },
  search: { publisher: pubkeyOf(publisherSk), index: 'videos', by: 'Bench', nodes: [node.pubkey] },
});

const base = `http://127.0.0.1:${(site.server.address() as { port: number }).port}`;
const browser = await chromium.launch({ executablePath: a.browser, headless: true });
const ctx = await browser.newContext();
/** Memory of the page's process: the renderer using the most (PSS, from /proc). */
async function memory(): Promise<number> {
  let most = 0;
  const cdp = await browser.newBrowserCDPSession();
  const { processInfo } = (await cdp.send('SystemInfo.getProcessInfo')) as { processInfo: { type: string; id: number }[] };
  await cdp.detach();
  for (const p of processInfo.filter((x) => x.type === 'renderer')) {
    const m = /^Pss:\s+(\d+) kB/m.exec(await readFile(`/proc/${p.id}/smaps_rollup`, 'utf8').catch(() => ''));
    if (m) most = Math.max(most, Number(m[1]) * 1024);
  }
  return most;
}
await ctx.addInitScript(() => {
  const w = window as unknown as { held: number[]; asked: number[] };
  w.held = [];
  new PerformanceObserver((l) => l.getEntries().forEach((e) => w.held.push(e.duration))).observe({ entryTypes: ['longtask'] });
  // The worker's own time per search: from the message to its answer.
  w.asked = [];
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (this: Worker, m: { search?: unknown }, ...rest: never[]) {
    const at = performance.now();
    if (m.search) this.addEventListener('message', () => void w.asked.push(performance.now() - at), { once: true });
    return (post as (...x: unknown[]) => void).call(this, m, ...rest);
  } as never;
});
const longest = (p: Page) => p.evaluate(() => (window as unknown as { held: number[] }).held.splice(0)).then(max);
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log(`page error: ${e.message}`));
try {
  await page.goto(`${base}/#/network`);
  await page.waitForSelector('#full-search');
  await page.click('#topup');
  await page.waitForFunction(() => parseInt(document.querySelector('#balance')?.textContent ?? '0') >= 100, null, { timeout: 60_000 });
  await page.waitForTimeout(1000);
  const before = await memory();
  await longest(page);
  t = performance.now();
  await page.check('#full-search-on');
  await page.waitForSelector('#full-search-offer', { timeout: 60_000 }).catch(async () => { throw new Error(await page.locator('#full-search').innerText()); });
  console.log(`size and price shown after ${Math.round(performance.now() - t)} ms: ${await page.locator('#full-search-download').innerText()}`);
  let peak = 0;
  const watch = setInterval(() => void memory().then((m) => void (peak = Math.max(peak, m))), 200);
  t = performance.now();
  await page.click('#full-search-download');
  await page.waitForSelector('#full-search-ready', { timeout: 240_000 }).catch(async () => { throw new Error(await page.locator('#full-search').innerText()); });
  const ready = performance.now() - t;
  clearInterval(watch);
  console.log(`downloaded, paid, checked, stored and opened in ${(ready / 1000).toFixed(1)} s; the page's thread held up at most ${Math.round(await longest(page))} ms`);
  console.log(await page.locator('#full-search-message').innerText());
  await page.waitForTimeout(1500);
  console.log(`memory of the page's process: ${mb(before)} before, ${mb(peak)} at most, ${mb(await memory())} after`);

  // The next visit: the first search waits for the index to be opened.
  const first = await ctx.newPage();
  await page.close();
  await first.goto(`${base}/#/about`);
  t = performance.now();
  const see = async (q: string) => {
    const at = performance.now();
    await first.evaluate((x) => void (location.hash = `#/search/${encodeURIComponent(x)}`), q);
    await first.waitForFunction((x) => document.querySelector('main h1')?.textContent === `Results for “${x}”` && !!document.querySelector('#searched'), q, { timeout: 60_000, polling: 'raf' });
    return performance.now() - at;
  };
  const words = Array.from({ length: 30 }, (_, i) => (i % 3 === 2 ? `${syn.sampleWord()} ${syn.sampleWord()}` : syn.sampleWord()));
  console.log(`next visit: the first search, opening the index, took ${Math.round(await see(words[0]!))} ms`);
  await first.waitForTimeout(1500);
  await longest(first);
  await first.evaluate(() => (window as unknown as { asked: number[] }).asked.splice(0));
  const shown: number[] = [];
  for (const q of [...new Set(words.slice(1))]) shown.push(await see(q));
  const asked = await first.evaluate(() => (window as unknown as { asked: number[] }).asked);
  console.log(`${shown.length} searches: in the worker median ${med(asked).toFixed(0)} ms, slowest ${max(asked).toFixed(0)} ms; until the results show, median ${med(shown).toFixed(0)} ms, slowest ${max(shown).toFixed(0)} ms; the page's thread held up at most ${Math.round(await longest(first))} ms`);
  console.log(`memory after the searches: ${mb(await memory())}`);
} finally {
  await browser.close();
  await site.close();
  await node.close();
  for (const x of [ohttp, mintGw, nostrGw]) await x.close();
  pool.close();
  await relay.close();
  await rm(root, { recursive: true, force: true });
}
process.exit(0);
