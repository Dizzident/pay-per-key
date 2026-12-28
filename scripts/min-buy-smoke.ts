/**
 * A creator's minimum to start (lib/min-buy.ts), in a browser: asked above the viewer's setting, nothing paid before the
 * yes, no question at or under it; by token and by channel. Needs a test mint (PPK_MINT) and ffmpeg.
 * Usage: node --import tsx scripts/min-buy-smoke.ts [browserPath] [screenshotDir] [first port, default 9400]
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';

const [exe = '/usr/bin/brave', shots = '.', port = '9400'] = process.argv.slice(2);
const root = await mkdtemp(join(tmpdir(), 'ppk-min-buy-smoke-'));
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
    const m = re.exec(said);
    if (!m) throw new Error(`${role} did not say ${re}:\n${said}`);
    return m;
  };
  await wait(says);
  return wait;
}
const browser = await chromium.launch({ executablePath: exe, args: ['--autoplay-policy=no-user-gesture-required'] });
const errors: string[] = [];
try {
  await start('site', /Corner is up/, '--name', 'Corner', '--port', port, ...(process.env.PPK_MINT ? ['--mint', process.env.PPK_MINT] : []));
  const creator = await start('creator', /Put videos in/, '--name', 'Ada', '--join', at, '--port', String(Number(port) + 7), '--price', '2', '--min-buy', '12');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine', '-t', '48', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', join(root, 'creator', 'videos', 'Down the set.mp4')]);
  await creator(/published "Down the set": .*12 sat at least to start/);
  const balance = (p: Page) => p.evaluate(() => Number(document.querySelector('#balance')?.textContent));
  const playing = (p: Page) => p.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) > 1, null, { timeout: 40_000 });
  /** Mode and setting of a new viewer with money, at the video. */
  async function at12(mode: string, upTo?: number): Promise<{ page: Page; sent: string[] }> {
    const page = await (await browser.newContext({ viewport: { width: 1100, height: 900 } })).newPage();
    const sent: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && !/status of 402/.test(m.text()) && errors.push(m.text()));
    page.on('request', (r) => sent.push(`${r.method()} ${r.url()} ${JSON.stringify(r.headers())}`));
    await page.goto(`${at}/`);
    await page.evaluate(([m, n]) => (localStorage.setItem('tube:mode', JSON.stringify(m)), n !== null && localStorage.setItem('tube:startUpTo', String(n))), [mode, upTo ?? null] as const);
    await page.reload();
    await page.click('#topup');
    await page.waitForFunction(() => Number(document.querySelector('#balance')?.textContent) >= 100, null, { timeout: 30_000 });
    await page.locator('.grid .card', { hasText: 'Down the set' }).click();
    await page.locator('video').waitFor({ timeout: 60_000 });
    return { page, sent };
  }
  const keyAsked = (sent: string[]) => sent.some((x) => /\/key\/\d+/.test(x) || /\/channel\/open/.test(x));
  await Promise.all(['online', 'channel'].map(async (mode) => {
    const { page, sent } = await at12(mode);
    await page.locator('.agree-start').waitFor({ timeout: 20_000 });
    expect(/12 sat/.test(await page.locator('.ask-start').innerText()), `${mode}: above the setting (10), the viewer is asked, with the amount`);
    const had = await balance(page);
    await page.waitForSelector('video[data-ready]', { timeout: 30_000 });
    await page.evaluate(() => void document.querySelector('video')!.play().catch(() => undefined));
    await page.waitForTimeout(3000);
    expect(!keyAsked(sent) && (await balance(page)) === had, `${mode}: nothing is asked of the key server or paid before the yes, also after play`);
    if (mode === 'online') await page.screenshot({ path: join(shots, 'min-buy-ask.png') });
    await page.click('.agree-start');
    await playing(page);
    const paid = (await page.locator('dl.ledger').first().innerText()).replace(/\n+/g, ' ');
    const least = Number(/Paid by you to the creator\s+(\d+)/.exec(paid)?.[1]);
    expect(least >= 12, `${mode}: after the yes it plays, and the page says that at least 12 sat are paid (${least}; ${paid.slice(0, 200)}; wallet "${await page.locator('#balance').innerText()}")`);
    await page.close();
  }));
  {
    const { page } = await at12('online', 15);
    await page.waitForSelector('video[data-ready]', { timeout: 30_000 });
    await page.evaluate(() => void document.querySelector('video')!.play().catch(() => undefined));
    await playing(page);
    expect(!(await page.locator('.agree-start').isVisible()), 'at or under the setting (15), it starts without a question');
  }
  expect(errors.length === 0, `no errors in the pages${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`);
} finally {
  await browser.close();
  for (const p of programs) if (p.pid) process.kill(-p.pid, 'SIGTERM');
  await new Promise((r) => setTimeout(r, 3000));
  await rm(root, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);
