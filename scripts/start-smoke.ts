/**
 * docs/guide/ as a person would follow it, in a browser: a site and a creator are started with one command each, a video
 * is put in the creator's folder, and a viewer opens the site, tops up, and watches it to the end.
 * Needs a test mint (PPK_MINT) and ffmpeg. Usage: node --import tsx scripts/start-smoke.ts [browserPath] [screenshotDir] [first port, default 9300]
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const [exe = '/usr/bin/brave', shots = '.', port = '9300'] = process.argv.slice(2);
const root = await mkdtemp(join(tmpdir(), 'ppk-start-smoke-'));
const at = `http://127.0.0.1:${port}`;
let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? '✔' : '✖'} ${what}`);
  if (!ok) failures++;
};
const programs: ReturnType<typeof spawn>[] = [];
async function start(role: string, says: RegExp, ...more: string[]) {
  const p = spawn('npm', ['run', `start:${role}`, '--', '--dir', join(root, role), ...more], { detached: true });
  programs.push(p);
  let said = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => (said += d));
  const wait = async (re: RegExp) => {
    for (let i = 0; i < 600 && !re.test(said); i++) await new Promise((r) => setTimeout(r, 100));
    if (!re.test(said)) throw new Error(`${role} did not say ${re}:\n${said}`);
  };
  await wait(says);
  return wait;
}
const browser = await chromium.launch({ executablePath: exe, args: ['--autoplay-policy=no-user-gesture-required'] });
try {
  await start('site', /Corner is up/, '--name', 'Corner', '--port', port, ...(process.env.PPK_MINT ? ['--mint', process.env.PPK_MINT] : []));
  const creator = await start('creator', /Put videos in/, '--name', 'Ada', '--join', at, '--port', String(Number(port) + 7));
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/status of 402/.test(m.text()) && errors.push(m.text()));
  await page.goto(`${at}/`);
  await page.waitForSelector('#topup');
  expect(true, 'a site without videos opens');
  await page.screenshot({ path: join(shots, 'start-empty.png') });
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'mandelbrot=size=1920x1080:rate=25,noise=alls=10:allf=t', '-f', 'lavfi', '-i', 'sine', '-t', '24', '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '5M', '-pix_fmt', 'yuv420p', join(root, 'creator', 'videos', 'Down the set.mp4')]);
  await creator(/published "Down the set"/);
  await page.reload();
  await page.locator('.grid .card', { hasText: 'Down the set' }).waitFor({ timeout: 20_000 });
  expect(true, 'the video put in the folder is on the site');
  await page.click('#topup');
  await page.waitForFunction(() => Number(document.querySelector('#balance')?.textContent) >= 100, null, { timeout: 30_000 });
  await page.locator('.grid .card', { hasText: 'Down the set' }).click();
  await page.waitForSelector('video[data-ready]', { timeout: 60_000 });
  await page.evaluate(() => {
    const v = document.querySelector('video')!;
    v.muted = true;
    v.addEventListener('resize', () => (v.dataset.best = String(Math.max(Number(v.dataset.best ?? 0), v.videoHeight))));
    return v.play();
  });
  await page.waitForFunction(() => document.querySelector('video')!.ended || document.querySelector('.status')!.classList.contains('bad'), null, { timeout: 60_000 });
  const status = await page.locator('.status').innerText();
  expect(status.startsWith('Finished'), `watched to the end: ${status}`);
  const best = await page.evaluate(() => document.querySelector('video')!.dataset.best);
  expect(best === '1080', `it begins in 240p, and goes up to what the line carries (${best}p)`);
  await page.screenshot({ path: join(shots, 'start-watched.png') });
  await creator(/you hold [1-9]\d* sat/);
  expect(true, 'and the creator was paid');
  expect(errors.length === 0, `no errors in the page${errors.length ? `: ${errors.slice(0, 5).join(' | ')}` : ''}`);
} finally {
  await browser.close();
  for (const p of programs) if (p.pid) process.kill(-p.pid, 'SIGTERM');
  await new Promise((r) => setTimeout(r, 3000));
  await rm(root, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);
