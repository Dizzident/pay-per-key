/**
 * Headless end-to-end check of the web player: top up, watch a clip in each
 * payment mode, and report what the page shows. Needs the mint, key server
 * (--locked) and seeder running, and a Chromium-family browser with H.264.
 * Usage: tsx scripts/browser-smoke.ts [browserPath] [screenshotDir]
 */
import { chromium, type Page } from 'playwright-core';

const exe = process.argv[2] ?? '/usr/bin/brave';
const shots = process.argv[3] ?? '.';
const PLAYER = 'http://127.0.0.1:8081/player/';

const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

const text = (sel: string) => page.locator(sel).innerText();
const strip = (p: Page) => p.$$eval('#strip .cell', (cs) => cs.map((c) => c.className.replace('cell ', '')[0]).join(''));

await page.goto(PLAYER);
await page.waitForFunction(() => document.querySelector('#balance')?.textContent !== '–');
console.log('codec support (H.264 MSE):', await page.evaluate(() => MediaSource.isTypeSupported('video/mp4; codecs="avc1.64001f,mp4a.40.2"')));
await page.click('#topup');
await page.waitForFunction(() => Number(document.querySelector('#balance')?.textContent) >= 50, null, { timeout: 30_000 });
console.log('balance after top-up:', await text('#balance'));

for (const [mode, title, budget] of [['online', 'Short clip', 30], ['locked', 'Test pattern', 30], ['online', 'Short clip', 2]] as const) {
  await page.check(`input[name=mode][value=${mode}]`);
  await page.fill('#budget', String(budget));
  await page.locator('#catalog li', { hasText: title }).locator('button').click();
  await page.waitForFunction(() => document.querySelector('#status')?.textContent?.startsWith('Ready'));
  await page.evaluate(() => {
    const v = document.querySelector('video')!;
    v.muted = true;
    v.playbackRate = 4;
    return v.play();
  });
  await page.waitForFunction(
    () => document.querySelector('video')!.ended || document.querySelector('#status')!.classList.contains('bad'),
    null,
    { timeout: 90_000 },
  );
  await page.screenshot({ path: `${shots}/player-${mode}-budget${budget}.png` });
  console.log(`\n[${mode}, budget ${budget}] ${await text('#status')}`);
  console.log(`  strip: ${await strip(page)}  (v=verified, p=pending, f=failed)`);
  console.log(`  keys ${await text('#keys')}, paid ${await text('#spent')}, total ${await text('#cost')}, unused prepaid ${await text('#unused')}, balance ${await text('#balance')}`);
  console.log(`  video: ${await page.evaluate(() => { const v = document.querySelector('video')!; return `${v.currentTime.toFixed(1)}s of ${v.duration.toFixed(1)}s, ${v.videoWidth}x${v.videoHeight}`; })}`);
}
console.log('\nlast log lines:\n  ' + (await page.$$eval('#log li', (l) => l.slice(0, 6).map((x) => x.textContent))).join('\n  '));
console.log(errors.length ? `\npage errors:\n  ${errors.join('\n  ')}` : '\nno page errors');
await browser.close();
