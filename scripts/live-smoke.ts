/**
 * Browser check of live streams (docs/LIVE.md): a stream started here is
 * found on the home page, watched while it is being made (keys bought by
 * channel as segments appear), and played to its end, where the channel
 * settles and its change comes back. Runs with the default network privacy
 * (the stream's window and keys through the OHTTP relay).
 * Needs `npm run tube:demo` running from this checkout.
 * Usage: tsx scripts/live-smoke.ts [browserPath] [screenshotDir]
 */
import { chromium, type Page } from 'playwright-core';
import { spawn } from 'node:child_process';

const exe = process.argv[2] ?? '/usr/bin/brave';
const shots = process.argv[3] ?? '.';
const APP = 'http://127.0.0.1:8090/';
const TITLE = `Live smoke ${new Date().toISOString().slice(11, 19)}`;
const SEGMENT = 2;
const SECONDS = 40;

let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? '✔' : '✖'} ${what}`);
  if (!ok) failures++;
};

// Go live (the CLI a creator would run), and wait until it is announced.
const cli = spawn('npx', ['tsx', 'src/cli/tube-live.ts', '--name', 'Ada Lattice', '--title', TITLE, '--generate', String(SECONDS), '--segment', String(SEGMENT), '--price', '1', '--tags', 'live'], { stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
cli.stdout.on('data', (d: Buffer) => void (out += d.toString()));
cli.stderr.on('data', (d: Buffer) => void (out += d.toString()));
const cliDone = new Promise<number | null>((r) => cli.on('close', r));
const waitFor = async (re: RegExp, ms: number) => {
  const until = Date.now() + ms;
  while (!re.test(out)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${re} in:\n${out.slice(-800)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
};
await waitFor(/^live 30311:/m, 60_000);
const wentLive = Date.now();
expect(true, `went live: ${out.match(/^live (\S+)/m)?.[1]?.slice(0, 40)}…`);

const browser = await chromium.launch({ executablePath: exe, headless: process.env.PPK_HEADED !== '1', args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && !/status of (402|451)/.test(m.text()) && errors.push(m.text()));
const channelsIn = (p: Page) => p.evaluate(() => Object.entries(localStorage).filter(([k]) => /^tube-channels:.*#[0-9a-f]+$/.test(k)).length);
const logText = (p: Page) => p.evaluate(() => document.querySelector('.panel ol.log')?.textContent ?? '');

await page.goto(APP);
await page.evaluate(() => (localStorage.clear(), localStorage.setItem('tube:mode', JSON.stringify('channel'))));
await page.reload();
await page.click('#topup');
await page.waitForFunction(() => Number(document.querySelector('#balance')?.textContent) >= 100, null, { timeout: 30_000 });
const start = Number(await page.locator('#balance').innerText());

// Join mid-stream, as most viewers do: once a few segments are out.
await waitFor(/^segment 5 out/m, 60_000);
// The home page lists it under "Live now", with a LIVE badge.
await page.reload();
const card = page.locator('.live-now .card', { hasText: TITLE });
await card.waitFor({ timeout: 20_000 }).catch(() => undefined);
expect((await card.count()) === 1 && (await card.locator('.dur.live').innerText()) === 'LIVE', 'the home page lists the stream under "Live now", marked LIVE');
await card.click();
await page.waitForSelector('.checks li:has-text("Start record matches")', { timeout: 20_000 });
expect(true, 'the start record matches the announcement and its signature checks');
const liveNote = await page.locator('.checks li', { hasText: 'Live: keys are bought' }).innerText();
expect(/closing the tab mid-stream gives what is left/.test(liveNote), `the page says what leaving costs: ${liveNote.slice(0, 120)}…`);
await page.waitForSelector('video[data-ready]', { timeout: 60_000 });
await page.evaluate(() => {
  const v = document.querySelector('video')!;
  v.muted = true;
  return v.play();
});
const verified = () => page.$$eval('.strip .cell.verified', (cs) => cs.length);
await page.waitForFunction(() => document.querySelectorAll('.strip .cell.verified').length >= 2, null, { timeout: 30_000 });
const joined = Number((await page.locator('.strip .cell').first().getAttribute('title'))?.match(/segment (\d+)/)?.[1]);
expect(joined >= 2, `joined mid-stream, near its newest segment (segment ${joined}), not at its start`);
const a = await verified();
const cellsA = await page.$$eval('.strip .cell', (cs) => cs.length);
await page.waitForTimeout(3 * SEGMENT * 1000);
const b = await verified();
const cellsB = await page.$$eval('.strip .cell', (cs) => cs.length);
const stillLive = !/^ended /m.test(out);
expect(stillLive && b > a && cellsB > cellsA, `while it is still live, new segments appear and their keys are bought (${cellsA} → ${cellsB} segments, ${a} → ${b} keys)`);
await page.screenshot({ path: `${shots}/live-watch.png` });
const log = await logText(page);
expect((log.match(/opened a payment channel/g) ?? []).length === 1, 'one payment channel so far');
// How far behind the newest segment the player is (the delay a viewer sees, roughly).
const behind = await page.evaluate(() => {
  const v = document.querySelector('video')!;
  return v.buffered.length ? v.buffered.end(v.buffered.length - 1) - v.currentTime : NaN;
});
expect(Number.isFinite(behind), `buffered ${behind.toFixed(1)} s ahead of what plays`);

// The stream ends: the player reaches the end, the viewing settles, the change comes back.
await cliDone;
expect(/^ended /m.test(out), `the stream ended: ${out.match(/^ended .* after (\d+) segments/m)?.[1]} segments`);
await page.waitForFunction(() => /the stream ended after/.test(document.querySelector('.panel ol.log')?.textContent ?? ''), null, { timeout: 30_000 }).catch(() => undefined);
expect(/the stream ended after/.test(await logText(page)), 'the page learned of the end (signed end record)');
await page.waitForFunction(() => /^Finished/.test(document.querySelector('.status')?.textContent ?? ''), null, { timeout: 90_000 }).catch(() => undefined);
const status = await page.locator('.status').innerText();
expect(/^Finished/.test(status), `played to the end: ${status}`);
await page.waitForFunction(() => /change back in your wallet/.test(document.querySelector('.panel ol.log')?.textContent ?? ''), null, { timeout: 30_000 }).catch(() => undefined);
const cells = await page.$$eval('.strip .cell', (cs) => cs.map((c) => c.className.replace('cell ', '')));
expect(cells.length > 0 && cells.every((c) => c === 'verified'), `every segment from where the viewer joined was bought and verified (${cells.map((c) => c[0]).join('')})`);
expect((await channelsIn(page)) === 0, 'the channel closed and was forgotten');
const end = Number(await page.locator('#balance').innerText());
const keys = cells.length;
// Each channel holds 16 keys; each costs about 4 sat of mint fees (open, close, sweeps).
const channels = ((await logText(page)).match(/opened a payment channel/g) ?? []).length;
expect(channels === Math.ceil(keys / 16), `${channels} channel(s) for ${keys} keys, 16 to a channel`);
expect(start - end >= keys && start - end <= keys + 4 * channels, `paid ${start - end} sat for ${keys} keys at 1 sat, plus fees for ${channels} channel(s): the change came back`);

// The announcement says it ended: it is no longer listed as live.
await page.goto(APP);
await page.waitForSelector('.grid .card');
await page.waitForTimeout(1500);
expect((await page.locator('.live-now .card', { hasText: TITLE }).count()) === 0, 'once ended, it is no longer under "Live now"');

console.log(errors.length ? `\npage errors:\n  ${errors.join('\n  ')}` : '\nno page errors');
await browser.close();
process.exit(failures || errors.length ? 1 : 0);
