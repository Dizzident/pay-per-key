/**
 * Browser check of live streams (docs/LIVE.md): a stream started here is
 * found on the home page, watched while it is being made (keys bought by
 * channel as segments appear) until the viewer's budget is spent, watched on
 * at the viewer's choice, and played to its end, where the channel settles
 * and its change comes back; once ended, it is neither listed nor sold.
 * Runs with the default network privacy (the stream's window and keys
 * through the OHTTP relay).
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
const SECONDS = 60;
/** The viewer's budget per viewing: spent mid-stream (review C1). */
const BUDGET = 10;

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
// (Not a closed channel kept only for its change's later sweep: review 2026-12-23, item 6.)
const channelsIn = (p: Page) => p.evaluate(() => Object.entries(localStorage).filter(([k, v]) => /^tube-channels:.*#[0-9a-f]+$/.test(k) && (JSON.parse(v) as { state: string }).state !== 'change').length);
const logText = (p: Page) => p.evaluate(() => document.querySelector('.panel ol.log')?.textContent ?? '');

await page.goto(APP);
await page.evaluate((b) => (localStorage.clear(), localStorage.setItem('tube:mode', JSON.stringify('channel')), localStorage.setItem('tube:budget', JSON.stringify(b))), BUDGET);
await page.reload();
await page.click('#topup');
await page.waitForFunction(() => Number(document.querySelector('#balance')?.textContent) >= 100, null, { timeout: 30_000 });
const start = parseInt(await page.locator('#balance').innerText(), 10);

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
expect(new RegExp(`budget of ${BUDGET} sat covers about ${BUDGET * SEGMENT} s`).test(liveNote), 'and how much of the stream the budget covers');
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

// The budget is spent mid-stream: buying stops, the viewing settles at once, and the viewer may choose to go on
// (a new viewing, from the newest segments, with the keys bought so far). Kept on after every stop, to the end.
/** The balance shown (leading number: "81 (+8 in channels)" while a channel is open). */
/** The wallet, and change on its way back (swept later, alone: review 2026-12-23, item 6). */
const balance = async () => {
  const t = await page.locator('#balance').innerText();
  return parseInt(t, 10) + Number(/\(\+(\d+) change on its way back\)/.exec(t)?.[1] ?? 0);
};
/** Segment index -> how it was had, for the cells of the viewing on the page. */
const strip = () =>
  page.$$eval('.strip .cell', (cs) => cs.map((c) => ({ i: Number(c.getAttribute('title')?.match(/segment (\d+)/)?.[1]), state: c.className.replace('cell ', ''), carried: /bought before you kept watching/.test(c.getAttribute('title') ?? '') })));
const bought = new Set<number>();
const note = async () => (await strip()).filter((c) => c.state === 'verified').forEach((c) => bought.add(c.i));
await page.waitForSelector('button.keep-watching', { timeout: 60_000 }).catch(() => undefined);
const keys1 = await verified();
expect((await page.locator('button.keep-watching').count()) === 1 && keys1 === BUDGET, `the budget stops the viewing at ${BUDGET} keys (${keys1}), and offers to keep watching: ${await page.locator('.status').innerText()}`);
await page.waitForFunction(() => /change (back in your wallet|comes back later)/.test(document.querySelector('.panel ol.log')?.textContent ?? ''), null, { timeout: 30_000 }).catch(() => undefined);
expect((await channelsIn(page)) === 0, 'stopped by its budget, the viewing settled at once (its channel closed, nothing left to a closed tab)');
let viewings = 1;
let paidTwice: number[] = [];
let finished = false;
while (!finished && viewings < 6) {
  await note();
  const before = new Set(bought);
  await page.click('button.keep-watching');
  viewings++;
  await page.waitForSelector('video[data-ready]', { timeout: 60_000 });
  await page.evaluate(() => {
    const v = document.querySelector('video')!;
    v.muted = true;
    return v.play();
  });
  // Until this viewing is stopped by its budget again, or plays to the end.
  await page
    .waitForFunction(() => /^Finished/.test(document.querySelector('.status')?.textContent ?? '') || !!document.querySelector('button.keep-watching'), null, { timeout: 120_000 })
    .catch(() => undefined);
  finished = /^Finished/.test(await page.locator('.status').innerText());
  if (!finished && !(await page.locator('button.keep-watching').count())) break; // (stopped otherwise: reported below)
  // A segment had in an earlier viewing is not bought again: its key came along.
  paidTwice = paidTwice.concat((await strip()).filter((c) => c.state === 'verified' && before.has(c.i) && !c.carried).map((c) => c.i));
}
await note();
expect(viewings >= 2 && paidTwice.length === 0, `kept watching ${viewings - 1} time(s); no segment paid for twice${paidTwice.length ? ` (paid again: ${paidTwice.join(', ')})` : ''}`);

// The stream ends: the player reaches the end, the viewing settles, the change comes back.
await cliDone;
expect(/^ended /m.test(out), `the stream ended: ${out.match(/^ended .* after (\d+) segments/m)?.[1]} segments`);
expect(/the stream ended after/.test(await logText(page)), 'the page learned of the end (signed end record)');
const status = await page.locator('.status').innerText();
expect(finished, `played to the end: ${status}`);
await page.waitForFunction(() => /change (back in your wallet|comes back later)/.test(document.querySelector('.panel ol.log')?.textContent ?? ''), null, { timeout: 30_000 }).catch(() => undefined);
// The player starts two segments behind the newest: the first cells of the tail it joined at are never needed.
const last = await strip();
const from = last.findIndex((c) => c.state === 'verified');
expect(from >= 0 && last.slice(from).every((c) => c.state === 'verified') && last.at(-1)!.i === Number(out.match(/^ended .* after (\d+) segments/m)?.[1]) - 1, `every segment from where the last viewing began playing to the end was had and verified (${last.map((c) => (c.carried ? 'c' : c.state[0])).join('')})`);
expect((await channelsIn(page)) === 0, 'the channels closed and were forgotten');
const end = await balance();
// Each channel holds 16 keys; each costs about 4 sat of mint fees (open, close, sweeps). At least one per viewing.
const keys = bought.size;
const channels = Math.max(viewings, Math.ceil(keys / 16));
expect(start - end >= keys && start - end <= keys + 4 * (channels + 1), `paid ${start - end} sat for ${keys} keys at 1 sat over ${viewings} viewings, plus fees for about ${channels} channels: the change came back`);

// The announcement says it ended: it is no longer listed as live.
await page.goto(APP);
await page.waitForSelector('.grid .card');
await page.waitForTimeout(1500);
expect((await page.locator('.live-now .card', { hasText: TITLE }).count()) === 0, 'once ended, it is no longer under "Live now"');
// Opened by its link: nothing is sold of an ended stream (its last segments, old: review M2).
const address = out.match(/^live 30311:([0-9a-f]{64}):([0-9a-f]{32})/m)!;
await page.goto(`${APP}#/live/${address[1]}/${address[2]}`);
await page.waitForFunction(() => /this stream has ended/.test(document.body.textContent ?? ''), null, { timeout: 30_000 }).catch(() => undefined);
await page.waitForTimeout(2000);
expect(/this stream has ended/.test((await page.textContent('body')) ?? '') && (await balance()) === end, 'opened by its link once ended: the page says so, and nothing is bought');

console.log(errors.length ? `\npage errors:\n  ${errors.join('\n  ')}` : '\nno page errors');
await browser.close();
process.exit(failures || errors.length ? 1 : 0);
