/**
 * Browser walk-through of paid seeding in ppk·tube:
 *   1. The free mirrors are made to answer "busy" for this viewer's segment
 *      requests. The player buffers, posts an anonymous "wanted" note, the
 *      demo's seeders copy the video from the mirrors and offer it, and the
 *      viewer finishes watching on bytes bought per segment from a seeder
 *      (and keys bought from the creator, as always).
 *   2. With the mirrors free again, a new viewer pays no seeder: free first.
 * Default: the viewer is in payment-channel mode and pays seeders by channel.
 * `--online`: the viewer is in "Per segment" mode (the default mode) with
 * "In Per-segment mode too" turned on, and pays each seeder segment with a
 * fresh ecash token: no channel is opened, and the seeders' own counts of
 * segments sold for tokens agree with the ledger (docs/SEEDING.md).
 * Needs `npm run tube:demo` (and the test mint) running, ideally fresh.
 * Usage: tsx scripts/seed-smoke.ts [--online] [browserPath] [screenshotDir]   (PPK_HEADED=1 to watch)
 */
import { chromium, type Page } from 'playwright-core';

const online = process.argv.includes('--online');
const args = process.argv.slice(2).filter((x) => x !== '--online');
const exe = args[0] ?? '/usr/bin/brave';
const shots = args[1] ?? '.';
const prefix = online ? 'seed-online' : 'seed';
const headed = process.env.PPK_HEADED === '1';
const COMMONS = 'http://127.0.0.1:8090/';
const SEEDERS = ['http://127.0.0.1:7301', 'http://127.0.0.1:7302'];
const TITLE = "Conway's Game of Life";
const SEGMENT = /^http:\/\/127\.0\.0\.1:710[12]\/[0-9a-f]{64}$/; // encrypted segments on the free mirrors (not manifests or thumbnails)

const browser = await chromium.launch({ executablePath: exe, headless: !headed, slowMo: headed ? 150 : 0, args: ['--autoplay-policy=no-user-gesture-required'] });
const errors: string[] = [];
let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? '✔' : '✖'} ${what}`);
  if (!ok) failures++;
};
interface SeederStats { name: string; segmentsSold: number; tokenPayments: number; channelsOpened: number; fetched: number; videos: { title: string; sales: number }[] }
const seederStats = () => Promise.all(SEEDERS.map((u) => fetch(`${u}/stats`).then((r) => r.json() as Promise<SeederStats>)));
const ledger = (page: Page) =>
  page.$$eval('.ledger dt', (dts) => Object.fromEntries(dts.map((dt) => [dt.textContent!, dt.nextElementSibling!.textContent!])));

/** Files a seeder served, by hash (unpaid requests get a 402): no file may be paid for twice. */
const paidFiles: string[] = [];
async function viewer(busyMirrors: boolean) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/status of (402|404|451|503)/.test(m.text()) && errors.push(m.text()));
  page.on('response', (r) => {
    const file = /:730\d\/([0-9a-f]{64})$/.exec(r.url())?.[1];
    if (file && r.status() === 200 && r.request().method() === 'GET') paidFiles.push(file);
  });
  if (busyMirrors) await page.route(SEGMENT, (r) => r.fulfill({ status: 503, headers: { 'X-Reason': 'busy: over capacity', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'X-Reason' }, body: 'busy' }));
  await page.goto(COMMONS);
  // Direct requests (no OHTTP relay), so the busy-mirror route below sees the segment URLs.
  // Channel mode pays seeders by channel; "Per segment" pays them by token only with seedTokens on (review R4).
  await page.evaluate((online) => {
    localStorage.clear();
    localStorage.setItem('tube:ohttp', JSON.stringify('off'));
    localStorage.setItem('tube:mode', JSON.stringify(online ? 'online' : 'channel'));
    if (online) localStorage.setItem('tube:seedTokens', JSON.stringify(true));
  }, online);
  await page.reload();
  await page.click('#topup');
  await page.waitForFunction(() => parseInt(document.querySelector('#balance')?.textContent ?? '0') >= 100, null, { timeout: 30_000 });
  await page.waitForSelector('.grid .card');
  await page.locator('.grid .card', { hasText: TITLE }).click();
  await page.waitForSelector('.checks li:has-text("signature is valid")', { timeout: 15_000 });
  await page.waitForSelector('video[data-ready]', { timeout: 60_000 }); // the player is ready: play now works
  await page.evaluate((rate) => {
    const v = document.querySelector('video')!;
    v.muted = true;
    v.playbackRate = rate;
    void v.play().catch(() => {});
  }, headed ? 2 : 4);
  await page.waitForFunction(() => document.querySelector('video')!.ended || document.querySelector('.status')!.classList.contains('bad'), null, { timeout: 180_000 });
  await page.waitForFunction(() => !/Buffering/.test(document.querySelector('.status')!.textContent ?? ''), null, { timeout: 5_000 }).catch(() => {});
  return page;
}

// ---- 1. Free mirrors busy: a seeder comes in and the viewer pays it for bytes
{
  const before = await seederStats();
  const page = await viewer(true);
  const status = await page.locator('.status').innerText();
  const strip = await page.$$eval('.strip .cell', (cs) => cs.map((c) => c.className.replace('cell ', '')[0]).join(''));
  expect(status.startsWith('Finished'), `played to the end although every free mirror was busy: ${status}`);
  expect(/^v+$/.test(strip), `every segment bought and verified (${strip})`);
  if (!online) await page.waitForFunction(() => /closed the channel to seeder/.test(document.querySelector('.panel ol.log')?.textContent ?? ''), null, { timeout: 20_000 }).catch(() => {});
  const log = await page.locator('.panel ol.log').innerText();
  const keys = strip.length;
  expect(/told seeders this video is in demand/.test(log), 'the player posted an anonymous "wanted" note');
  expect(/seeder .+ offers this video at \d+ sat per segment/.test(log), `a seeder offered it: ${log.match(/seeder [^\n]*offers this video[^\n]*/)?.[0]}`);
  // Each segment from a seeder: by channel signature, or with a fresh ecash token (--online). The demo's seeders price by demand (1 to 3 sat).
  const how = online ? 'with a fresh ecash token' : 'by channel signature';
  const lines = [...log.matchAll(new RegExp(`from seeder [^\\n]*bought for (\\d+) sat ${how}, hash ok`, 'g'))];
  const paidSum = lines.reduce((t, x) => t + Number(x[1]), 0);
  // The video has three qualities: a switch while a segment is on its way buys that segment again in the new one
  // (another file; its key is not bought again). So every segment is bought, and no file twice.
  const bought = new Set([...log.matchAll(new RegExp(`segment (\\d+): [^\\n]*from seeder [^\\n]*bought for \\d+ sat ${how}, hash ok`, 'g'))].map((x) => x[1]));
  expect(bought.size === keys, `all ${keys} segments bought from seeders ${how}, each checked against the manifest (${lines.length} files)`);
  expect(paidFiles.length === lines.length && new Set(paidFiles).size === paidFiles.length, `no file paid for twice (${paidFiles.length} paid downloads, ${new Set(paidFiles).size} different files)`);
  const l = await ledger(page);
  expect(parseInt(l['Paid to seeders for bandwidth'] ?? '0') === paidSum && paidSum >= keys, `paid seeders ${l['Paid to seeders for bandwidth']} for ${keys} segments (the log says ${paidSum})`);
  const toCreator = parseInt(l['Paid by you to the creator'] ?? '0');
  expect(toCreator > 0 && toCreator % keys === 0, `still paid the creator for every key: ${toCreator} sat`);
  if (online) {
    expect(!/opened a payment channel|closed the channel|closed \d+ payment channel/.test(log), 'no payment channel opened or closed, to the creator or to a seeder (review R4)');
    expect(!l['Waiting in a channel (comes back)'], `nothing waiting in a channel: ${l['Waiting in a channel (comes back)'] ?? 'none'}`);
  } else expect(/closed the channel to seeder/.test(log), `the channel to the seeder closed when the video ended: ${log.match(/closed the channel to seeder[^\n]*/)?.[0]}`);
  const after = await seederStats();
  const delta = (k: 'segmentsSold' | 'tokenPayments' | 'channelsOpened') => after.reduce((t, s) => t + (s[k] ?? 0), 0) - before.reduce((t, s) => t + (s[k] ?? 0), 0);
  expect(delta('segmentsSold') === lines.length, `the seeders' own counts agree: ${delta('segmentsSold')} segments sold (${after.map((s) => `${s.name}: ${s.segmentsSold}`).join(', ')})`);
  if (online) {
    expect(delta('tokenPayments') === lines.length, `all of them for tokens, redeemed at the mint (${delta('tokenPayments')}; ${after.map((s) => `${s.name}: ${s.tokenPayments}`).join(', ')})`);
    expect(delta('channelsOpened') === 0, `no channel opened to a seeder (${delta('channelsOpened')})`);
  }
  expect(after.some((s) => s.videos.some((v) => v.title.startsWith(TITLE))), 'a seeder holds the video because it was in demand');
  await page.screenshot({ path: `${shots}/${prefix}-1-watch.png`, fullPage: true });
  await page.goto(`${COMMONS}#/network`);
  const net = await page.locator('main').innerText();
  expect(/Paid seeders/.test(net) && /served [1-9]/.test(net.split('Paid seeders')[1] ?? ''), 'the network page lists the seeder and what it served');
  await page.screenshot({ path: `${shots}/${prefix}-2-network.png`, fullPage: true });
  await page.close();
}

// ---- 2. Mirrors free again: free first, no seeder paid
{
  const page = await viewer(false);
  const l = await ledger(page);
  const status = await page.locator('.status').innerText();
  expect(status.startsWith('Finished'), `second viewer played to the end: ${status}`);
  expect(!l['Paid to seeders for bandwidth'], 'with the free mirrors available, nothing was paid to seeders');
  await page.close();
}

await browser.close();
console.log(errors.length ? `\npage errors:\n  ${errors.join('\n  ')}` : '\nno page errors');
process.exit(failures || errors.length ? 1 : 0);
