/**
 * The chat beside a video (docs/CHAT.md), in a browser: a creator started with --chat yes, a viewer that buys a pass and
 * writes, one that only reads, at a phone's width, and the creator that deletes and bans.
 * Needs a test mint (PPK_MINT) and ffmpeg. Usage: node --import tsx scripts/chat-smoke.ts [browserPath] [screenshotDir] [first port, default 9400]
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';

const [exe = '/usr/bin/brave', shots = '.', port = '9400'] = process.argv.slice(2);
const root = await mkdtemp(join(tmpdir(), 'ppk-chat-smoke-'));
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
/** A viewer of its own (its own storage), at the video. */
async function viewer(width: number): Promise<Page> {
  const page = await (await browser.newContext({ viewport: { width, height: 900 } })).newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/status of 402/.test(m.text()) && errors.push(m.text()));
  await page.goto(`${at}/`);
  await page.locator('.grid .card', { hasText: 'Down the set' }).click();
  await page.locator('.chat-open').waitFor({ timeout: 60_000 });
  return page;
}
const line = (p: Page, text: string) => p.locator('.chat-list li', { hasText: text });
try {
  await start('site', /Corner is up/, '--name', 'Corner', '--port', port, ...(process.env.PPK_MINT ? ['--mint', process.env.PPK_MINT] : []));
  const creator = await start('creator', /Put videos in/, '--name', 'Ada', '--join', at, '--port', String(Number(port) + 7), '--chat', 'yes');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine', '-t', '12', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', join(root, 'creator', 'videos', 'Down the set.mp4')]);
  const [, codeFile] = await creator(/is in (\S+chat-moderator\.json)/);
  expect(true, 'the creator is told where the moderator code is');

  const buyer = await viewer(1280);
  await buyer.click('#topup');
  await buyer.waitForFunction(() => Number(document.querySelector('#balance')?.textContent) >= 100, null, { timeout: 30_000 });
  await buyer.click('.chat-open');
  await buyer.locator('.chat-buy', { hasText: 'Chat: pay 10 sat' }).waitFor({ timeout: 20_000 });
  expect((await buyer.locator('.chat-form').count()) === 0, 'nobody writes without a pass');
  await buyer.fill('.chat-nick', 'Bea');
  await buyer.locator('.chat-buy', { hasText: 'Chat: pay' }).click();
  await buyer.waitForTimeout(1500);
  // (Over "Most to spend on one video": a second press.)
  if (/Press again/.test(await buyer.locator('.chat-note').innerText())) await buyer.locator('.chat-buy', { hasText: 'Chat: pay' }).click();
  await buyer.locator('.chat-input').waitFor({ timeout: 30_000 });
  const nasty = '<img src=x onerror="document.title=1"> hello';
  await buyer.fill('.chat-input', nasty);
  await buyer.keyboard.press('Enter');
  await line(buyer, 'hello').waitFor({ timeout: 20_000 });
  expect((await buyer.locator('.chat-buy', { hasText: 'Supporter: pay 40 sat more' }).count()) === 1, 'the next tier costs the difference');

  const reader = await viewer(360);
  await reader.click('.chat-open');
  await line(reader, 'hello').waitFor({ timeout: 20_000 });
  expect((await line(reader, 'hello').locator('.chat-text').innerText()) === nasty && (await reader.locator('.chat-list img').count()) === 0, 'others read it, as text');
  expect(await reader.evaluate(() => document.querySelector('.chat')!.scrollWidth <= document.documentElement.clientWidth), "it fits a phone's width");
  await reader.locator('.chat').scrollIntoViewIfNeeded();
  await reader.screenshot({ path: join(shots, 'chat-phone.png') });

  const { code } = JSON.parse(await readFile(codeFile!, 'utf8')) as { code: string };
  const mod = await viewer(1280);
  await mod.click('.chat-open');
  await mod.locator('.chat summary', { hasText: 'I am the creator' }).click();
  await mod.locator('.chat input[type=password]').fill(code);
  await mod.locator('.chat details button').click();
  await mod.locator('.chat-rules', { hasText: 'You moderate this chat' }).waitFor({ timeout: 20_000 });
  await mod.fill('.chat-input', 'welcome, all');
  await mod.keyboard.press('Enter');
  await reader.locator('.chat-list li.creator', { hasText: 'welcome, all' }).waitFor({ timeout: 20_000 });
  expect(true, "the creator's message is marked as such");
  await mod.screenshot({ path: join(shots, 'chat-moderator.png') });
  await line(mod, 'hello').locator('button', { hasText: 'Ban' }).click();
  await line(reader, 'hello').waitFor({ state: 'detached', timeout: 20_000 });
  expect(true, 'who is banned is gone from the page of others, with all it wrote');
  await buyer.fill('.chat-input', 'again');
  await buyer.keyboard.press('Enter');
  await buyer.locator('.chat-note', { hasText: 'banned' }).waitFor({ timeout: 20_000 });
  expect(true, 'and is told so');
  expect(errors.length === 0, `no errors in the pages${errors.length ? `: ${errors.slice(0, 5).join(' | ')}` : ''}`);
} finally {
  await browser.close();
  for (const p of programs) if (p.pid) process.kill(-p.pid, 'SIGTERM');
  await new Promise((r) => setTimeout(r, 3000));
  await rm(root, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);
