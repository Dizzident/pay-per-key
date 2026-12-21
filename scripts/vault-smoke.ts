/**
 * Browser check of the external wallet (V5): the viewer's money lives on its
 * own origin; the video site asks for allowances through a popup, spends only
 * those, and hands the rest back; the wallet is rebuilt from its 12 words.
 * Needs `npm run tube:demo` running.
 * Usage: tsx scripts/vault-smoke.ts [browserPath] [screenshotDir]
 */
import { chromium, type Page } from 'playwright-core';

const exe = process.argv[2] ?? '/usr/bin/brave';
const shots = process.argv[3] ?? '.';
const APP = 'http://127.0.0.1:8090/';
const VAULT = 'http://127.0.0.1:8099/';

const browser = await chromium.launch({ executablePath: exe, headless: process.env.PPK_HEADED !== '1', args: ['--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ viewport: { width: 1300, height: 950 } });
const errors: string[] = [];
let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? '✔' : '✖'} ${what}`);
  if (!ok) failures++;
};
const watchErrors = (p: Page) => {
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('console', (m) => m.type() === 'error' && !/status of (402|451)/.test(m.text()) && errors.push(m.text()));
};
const vaultBalance = async (p: Page) => Number(/(\d+)/.exec(await p.locator('#vault-balance').innerText())?.[1]);
const siteBalance = async (p: Page) => Number(/^(\d+)/.exec(await p.locator('#balance').innerText())?.[1] ?? NaN);

// ---- the wallet, on its own origin: fund it, note its words.
const vault = await ctx.newPage();
watchErrors(vault);
await vault.goto(VAULT);
await vault.evaluate(() => localStorage.clear());
await vault.reload();
for (const n of [100, 200]) {
  await vault.click('#vault-topup');
  await vault.waitForFunction((x) => new RegExp(`^${x} `).test(document.querySelector('#vault-balance')?.textContent ?? ''), n, { timeout: 30_000 });
}
const words = (await vault.locator('#words').textContent())!.trim();
expect(words.split(' ').length === 12, 'the wallet has 200 sat and 12 backup words');

// ---- the site, told to use it.
const site = await ctx.newPage();
watchErrors(site);
await site.goto(APP);
await site.evaluate(() => (localStorage.clear(), localStorage.setItem('ppkUseVault', '1')));
await site.reload();
await site.waitForSelector('#return');
expect((await site.locator('#topup').innerText()).includes('from your wallet'), 'the site offers to take money from the wallet, not to top up itself');
expect(await site.evaluate(() => Object.keys(localStorage).every((k) => !k.startsWith('vault:'))), 'the site cannot see the wallet’s storage (another origin)');

// First request: the viewer is asked.
let popupP = site.waitForEvent('popup');
await site.click('#topup');
let popup = await popupP;
await popup.waitForSelector('#allow-daily');
const ask = await popup.locator('.request').innerText();
expect(ask.includes('http://127.0.0.1:8090') && ask.includes('50 sat'), `the wallet names the site and the amount: "${ask.split('\n')[0]}"`);
await popup.screenshot({ path: `${shots}/vault-ask.png` });
await popup.click('#allow-daily');
await popup.waitForEvent('close', { timeout: 10_000 });
await site.waitForFunction(() => Number(/^(\d+)/.exec(document.querySelector('#balance')?.textContent ?? '')?.[1]) > 0, null, { timeout: 20_000 });
const first = await siteBalance(site);
expect(first >= 45 && first <= 50, `the site holds what it was given (${first} sat, after the mint's fee)`);

// Second request, within the daily allowance: no question, the window closes by itself.
popupP = site.waitForEvent('popup');
await site.click('#topup');
popup = await popupP;
await popup.waitForEvent('close', { timeout: 15_000 });
await site.waitForFunction((b) => Number(/^(\d+)/.exec(document.querySelector('#balance')?.textContent ?? '')?.[1]) > b, first, { timeout: 20_000 }).catch(async () => console.log(`    (site alert: ${await site.locator('#alert').innerText().catch(() => '')}; balance ${await site.locator('#balance').innerText()})`));
expect((await siteBalance(site)) > first, `within the allowance, granted without asking (${await siteBalance(site)} sat now)`);

// Spend some of it on a video.
await site.locator('.grid .card', { hasText: 'Why I publish without a platform' }).click();
await site.waitForSelector('video[data-ready]', { timeout: 60_000 });
await site.evaluate(() => {
  const v = document.querySelector('video')!;
  v.muted = true;
  v.playbackRate = 4;
  return v.play();
});
await site.waitForFunction(() => document.querySelector('video')!.ended || document.querySelector('.status')!.classList.contains('bad'), null, { timeout: 120_000 });
const status = await site.locator('.status').innerText();
expect(status.startsWith('Finished'), `watched with the allowance: ${status}`);

// Hand the rest back.
await vault.reload();
const before = await vaultBalance(vault);
const left = await siteBalance(site);
popupP = site.waitForEvent('popup');
await site.click('#return');
popup = await popupP;
await popup.waitForEvent('close', { timeout: 15_000 });
await site.waitForFunction(() => /^0\b/.test(document.querySelector('#balance')?.textContent ?? ''), null, { timeout: 15_000 });
await vault.reload();
const after = await vaultBalance(vault);
expect(after > before && after <= before + left, `the site returned its ${left} sat; the wallet went from ${before} to ${after}`);
await vault.screenshot({ path: `${shots}/vault.png`, fullPage: true });

// ---- a new device: only the words.
const ctx2 = await browser.newContext();
const fresh = await ctx2.newPage();
watchErrors(fresh);
await fresh.goto(VAULT);
await fresh.locator('summary', { hasText: 'Restore from words' }).click();
await fresh.fill('#restore-words', words);
await fresh.click('#restore');
await fresh.waitForSelector('#vault-note', { timeout: 60_000 });
const restored = await vaultBalance(fresh);
expect(restored === after, `rebuilt from the 12 words on a fresh browser: ${restored} sat (${await fresh.locator('#vault-note').innerText()})`);

expect(errors.length === 0, `no page errors${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`);
await browser.close();
console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
