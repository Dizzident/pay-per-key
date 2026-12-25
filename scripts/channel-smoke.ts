/**
 * Browser walk-through of payment channels in ppk·tube:
 *   1. On Commons, a viewer switches to channel payments, watches a video:
 *      one mint swap to open, a signature per key, closed at the end; its
 *      change comes back later, alone (review 2026-12-23, item 6): the channel
 *      is forgotten at the close, and only its change kept for that sweep
 *      ('change', a record of its own), then forgotten too.
 *      Leaving mid-video gives the rest of the channel to the creator; only
 *      a crash leaves one for "Close all".
 *   2. On GameHub, a viewer with an empty wallet watches a sponsored video;
 *      the site pays the creator through its own channel instead of a token per key.
 * Needs `npm run tube:demo` (and the test mint) running.
 * Usage: tsx scripts/channel-smoke.ts [browserPath] [screenshotDir]   (PPK_HEADED=1 to watch)
 */
import { chromium, type Page } from 'playwright-core';

const exe = process.argv[2] ?? '/usr/bin/brave';
const shots = process.argv[3] ?? '.';
const headed = process.env.PPK_HEADED === '1';
const COMMONS = 'http://127.0.0.1:8090/';
const GAMEHUB = 'http://127.0.0.1:8091/';

const browser = await chromium.launch({ executablePath: exe, headless: !headed, slowMo: headed ? 150 : 0, args: ['--autoplay-policy=no-user-gesture-required'] });
const errors: string[] = [];
let failures = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? '✔' : '✖'} ${what}`);
  if (!ok) failures++;
};
async function newPage() {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/status of (400|402|451)/.test(m.text()) && errors.push(m.text()));
  page.on('response', (r) => r.status() === 400 && errors.push(`400 from ${r.request().method()} ${r.url()}`));
  return page;
}
const ledger = (page: Page) =>
  page.$$eval('.ledger dt', (dts) => Object.fromEntries(dts.map((dt) => [dt.textContent!, dt.nextElementSibling!.textContent!])));
// The app's store (src/web/local-store.ts): one localStorage key per item, `tube-channels:<mint>#<channel id>` per
// channel, `tube-wallet:<mint>#p:<secret>` per proof, `#o:<id>` per mint operation not finished (audit R1, Q2).
type Saved = { channel_id: string; keyServer: string; scope?: string; state: string; balance: number; used: number; params: { capacity: number } }[];
const channelsIn = (p: Page) =>
  p.evaluate(() => Object.entries(localStorage).filter(([k]) => /^tube-channels:.*#[0-9a-f]+$/.test(k)).map(([, v]) => JSON.parse(v))) as Promise<Saved>;
/** What the wallet has stored: the sum of its proofs' entries, and how many mint operations are not finished. */
const storedWallet = (p: Page) =>
  p.evaluate(() => {
    let sum = 0;
    let ops = 0;
    for (const [k, v] of Object.entries(localStorage)) {
      if (!k.startsWith('tube-wallet:')) continue;
      if (k.includes('#p:')) sum += Number((JSON.parse(v) as { amount: number }).amount);
      if (k.includes('#o:')) ops++;
    }
    return { sum, ops };
  });
/**
 * Every channel record gone, but those kept for their change's later sweep ('change'): closed and forgotten once
 * its change is in the wallet (audit Q1), or once swept (review 2026-12-23, item 6).
 */
const allForgotten = (page: Page) =>
  page
    .waitForFunction(() => !Object.entries(localStorage).some(([k, v]) => /^tube-channels:.*#[0-9a-f]+$/.test(k) && (JSON.parse(v) as { state: string }).state !== 'change'), null, { timeout: 20_000 })
    .catch(() => {});
/** The header's balance: the wallet, and with `change`, plus change on its way back (swept later: review 2026-12-23, item 6). */
const balanceOf = async (p: Page, change = false) => {
  const t = await p.locator('#balance').innerText();
  return parseInt(t) + (change ? Number(/\(\+(\d+) change on its way back\)/.exec(t)?.[1] ?? 0) : 0);
};
/**
 * Keep, in the page, the last value the app wrote for each channel record:
 * a closed channel is forgotten (audit Q1), so what it was when it closed
 * can be read only from what was written before.
 */
const recordChannelWrites = (page: Page) =>
  page.evaluate(() => {
    const last: Record<string, string> = ((window as unknown as { lastChannels: Record<string, string> }).lastChannels = {});
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (this: Storage, k: string, v: string) {
      if (this === localStorage && /^tube-channels:.*#[0-9a-f]+$/.test(k)) last[k] = v;
      return set.call(this, k, v);
    };
  });
// (Channels only: change kept for its later sweep is a record of its own, under an id of its own, with no channel in it.)
const lastChannelWrites = (page: Page) =>
  page.evaluate(() =>
    Object.values((window as unknown as { lastChannels: Record<string, string> }).lastChannels)
      .map((v) => JSON.parse(v) as { params?: unknown })
      .filter((c) => c.params !== undefined),
  ) as Promise<Saved>;
async function watch(page: Page, title: string) {
  await page.locator('.grid .card', { hasText: title }).click();
  await page.waitForSelector('.checks li:has-text("signature is valid")', { timeout: 15_000 });
  await page.waitForSelector('video[data-ready]', { timeout: 60_000 }); // the player is ready: play now works
  await page.evaluate((rate) => {
    const v = document.querySelector('video')!;
    v.muted = true;
    v.playbackRate = rate;
    void v.play().catch(() => {});
  }, headed ? 2 : 4);
  await page.waitForFunction(() => document.querySelector('video')!.ended || document.querySelector('.status')!.classList.contains('bad'), null, { timeout: 120_000 });
}

// ---- 1. A viewer pays through a channel
{
  const page = await newPage();
  await page.goto(COMMONS);
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${COMMONS}#/network`);
  await page.locator('input[name="mode"][value="channel"]').check(); // (other labels mention payment channels too)
  await page.click('#topup');
  await page.waitForFunction(() => parseInt(document.querySelector('#balance')?.textContent ?? '0') >= 100, null, { timeout: 30_000 });
  const start = parseInt(await page.locator('#balance').innerText());
  await page.goto(COMMONS);
  await page.waitForSelector('.grid .card');
  await recordChannelWrites(page); // (a card opens the video in the same page: #/watch/…)
  await watch(page, 'Slow gradients for focus');
  const status = await page.locator('.status').innerText();
  const strip = await page.$$eval('.strip .cell', (cs) => cs.map((c) => c.className.replace('cell ', '')[0]).join(''));
  expect(status.startsWith('Finished'), `played to the end: ${status}`);
  expect(/^v+$/.test(strip), `every segment bought and verified (${strip})`);
  await page.waitForFunction(() => /closed the payment channel/.test(document.querySelector('.panel ol.log')?.textContent ?? ''), null, { timeout: 20_000 }).catch(() => {});
  const log = await page.locator('.panel ol.log').innerText();
  const keys = strip.length;
  expect(/opened a payment channel to Kit Fox/.test(log), 'one channel opened (one mint swap)');
  expect((log.match(/by channel signature/g) ?? []).length === keys, `all ${keys} keys paid by signature, no mint call`);
  expect(/closed the channel to the key server: \d+ sat change (back|comes back later)/.test(log), `channel closed when the video ended: ${log.match(/closed the channel to the key server[^\n]*/)?.[0]}`);
  const l = await ledger(page);
  const paid = parseInt(l['Paid by you to the creator']!);
  const end = await balanceOf(page, true);
  const inWallet = await balanceOf(page);
  expect(paid === keys * 2, `paid ${paid} sat for ${keys} keys at 2 sat`);
  expect(start - end - paid <= 4, `fees: ${start - end - paid} sat for the whole video (a whole sat per swap: open, close, sweeps), not per key`);
  // Closed, kept only for its change's later sweep (if it left change), then forgotten (audit Q1): before, it stayed
  // in storage as 'closed' for good.
  await allForgotten(page);
  const written = (await lastChannelWrites(page)).length; // every channel is written when it opens, a seeder's too
  const all = await channelsIn(page);
  const left = all.filter((c) => c.state !== 'change');
  const stored = await storedWallet(page);
  expect(written === 1 && left.length === 0 && all.length <= 1, `one channel, forgotten once closed (but for its change's sweep): ${written} written, ${left.length} channel records left, ${all.length - left.length} waiting for its sweep`);
  expect(stored.sum === inWallet && stored.ops === 0, `the wallet is stored: ${stored.sum} sat stored, ${inWallet} sat shown${stored.ops ? `, ${stored.ops} mint operations not finished` : ''}`);
  await page.screenshot({ path: `${shots}/channel-watch.png`, fullPage: true });
  await page.close();
}

// ---- 1b. Prepay the whole video with one signature, leave early, get the unused part back
{
  const page = await newPage();
  await page.goto(COMMONS);
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${COMMONS}#/network`);
  await page.locator('input[name="mode"][value="channel"]').check(); // (other labels mention payment channels too)
  await page.selectOption('label.budget select', '0');
  await page.click('#topup');
  await page.waitForFunction(() => parseInt(document.querySelector('#balance')?.textContent ?? '0') >= 100, null, { timeout: 30_000 });
  const start = parseInt(await page.locator('#balance').innerText());
  await page.goto(COMMONS);
  await page.waitForSelector('.grid .card');
  await recordChannelWrites(page);
  await page.locator('.grid .card', { hasText: 'Zone plate' }).click();
  await page.waitForSelector('.checks li:has-text("signature is valid")', { timeout: 15_000 });
  await page.waitForSelector('video[data-ready]', { timeout: 60_000 }); // the player is ready: play now works
  await page.evaluate(() => {
    const v = document.querySelector('video')!;
    v.muted = true;
    void v.play().catch(() => {});
  });
  await page.waitForFunction(() => document.querySelectorAll('.strip .cell.verified').length >= 2, null, { timeout: 30_000 });
  const total = await page.$$eval('.strip .cell', (cs) => cs.length);
  await page.click('nav a:has-text("Home")'); // leave part-way (same page): the channel is settled for what was used
  await allForgotten(page);
  await page.waitForFunction(() => /change (back in your wallet|comes back later)/.test(document.querySelector('.panel ol.log')?.textContent ?? ''), null, { timeout: 20_000 }).catch(() => {});
  // With the change on its way back (swept later, alone: review 2026-12-23, item 6).
  const end = await balanceOf(page, true);
  // The channel as last written (it is forgotten once its change is stored: audit Q1; until its sweep, kept for it).
  const written = await lastChannelWrites(page);
  // The first channel written (the key server's, as the first in the stored list was before).
  const ch = written[0] ?? { balance: NaN, used: NaN, params: { capacity: NaN } };
  const remains = (await channelsIn(page)).filter((c) => c.state !== 'change');
  const kept = await storedWallet(page);
  const walletShown = await balanceOf(page);
  // Every channel holds 16 keys, however short the video (24e92ce: its size must not point to the video).
  expect(ch.params.capacity === 16 * 2 && ch.balance === ch.params.capacity && total <= 16, `one signature prepaid a whole 16-key channel, so the whole ${total}-key video (${ch.balance} of ${ch.params.capacity} sat)`);
  expect(ch.used < ch.balance && remains.length === 0, `left after ${ch.used / 2} keys; the channel closed and was forgotten (${remains.length} channel records left)`);
  expect(start - end <= ch.used + 4, `paid ${start - end} sat: the ${ch.used} sat used plus fees, not the ${ch.balance} sat prepaid`);
  expect(kept.sum === walletShown && kept.ops === 0, `the wallet is stored: ${kept.sum} sat stored, ${walletShown} sat shown`);
  // Leaving the page mid-video instead (closing the tab, or going elsewhere): the rest of the
  // channel goes to the creator at pagehide (CHANNELS.md, "Leftover channels"), and the device
  // forgets it. Nothing is left to take back, so the next visit links nothing.
  const playSome = async (p: Page, title = 'Sierpi') => {
    await p.locator('.grid .card', { hasText: title }).click();
    await p.waitForSelector('.checks li:has-text("signature is valid")', { timeout: 15_000 });
    await p.waitForSelector('video[data-ready]', { timeout: 60_000 }); // the player is ready: play now works
    await p.evaluate(() => void document.querySelector('video')!.play().catch(() => {}));
    await p.waitForFunction(() => document.querySelectorAll('.strip .cell.verified').length >= 1, null, { timeout: 30_000 });
    await p.waitForTimeout(500); // the give-away is made ready after each payment (encapsulated for the relay)
  };
  // A whole channel prepaid buys every key of a short video at once, and the viewing is then settled at once (review
  // C1, round 2), not at its end: the change is back while it plays, and leaving gives nothing away.
  await page.goto(COMMONS);
  await page.waitForSelector('.grid .card');
  const beforeShort = await balanceOf(page, true);
  await playSome(page, 'Zone plate');
  await page.waitForFunction(() => /change (back in your wallet|comes back later)/.test(document.querySelector('.panel ol.log')?.textContent ?? ''), null, { timeout: 20_000 }).catch(() => {});
  const openShort = (await channelsIn(page)).filter((c) => c.state === 'open').length;
  const paidShort = beforeShort - (await balanceOf(page, true));
  const playing = await page.evaluate(() => !document.querySelector('video')!.ended);
  expect(openShort === 0 && playing && paidShort <= 4 * 2 + 4, `every key of a short video prepaid: its channel settled before the end, the change back as it plays (${paidShort} sat for 4 keys and fees; ${openShort} open)`);
  // Signing key by key instead, on a longer video: the player buys a buffer's worth ahead, so leaving now is
  // mid-channel.
  await page.goto(`${COMMONS}#/network`);
  await page.selectOption('label.budget select', '1');
  await page.goto(COMMONS);
  await page.waitForSelector('.grid .card');
  await playSome(page);
  const open = (await channelsIn(page)).filter((c) => c.state === 'open');
  const beforeLeave = await balanceOf(page, true);
  await page.goto('about:blank'); // pagehide
  await page.goto(COMMONS);
  await page.waitForSelector('.grid .card');
  await page.waitForTimeout(4000); // time for any automatic settling to have happened
  const left = await channelsIn(page);
  expect(open.length === 1 && !left.some((c) => c.channel_id === open[0]!.channel_id), `leaving mid-video gave the channel away: the device keeps nothing of it (${open.length} open before, ${left.filter((c) => c.state === 'open').length} open after)`);
  const status = open[0] ? await page.evaluate(([u, id]) => fetch(`${u}/channel/${id}`).then((r) => r.json()).catch(() => undefined), [open[0].keyServer, open[0].channel_id] as const) as { closed?: { balance: number } | null; capacity?: number } | undefined : undefined;
  expect(!!status?.closed && status.closed.balance === status.capacity, `the key server closed it at its whole capacity: ${status?.closed?.balance} of ${status?.capacity} sat to the creator`);
  const afterLeave = await balanceOf(page, true);
  expect(afterLeave === beforeLeave, `nothing comes back, so nothing is asked for (${beforeLeave} -> ${afterLeave} sat)`);
  await page.goto(`${COMMONS}#/network`);
  await page.waitForSelector('label.radio');
  const label = await page.locator('label.radio', { has: page.locator('input[name="mode"][value="channel"]') }).innerText();
  expect(/Closing the tab mid-video gives what is left in its channel, up to 16 keys' worth, to the creator/.test(label), `the channel-mode label says what a closed tab costs: …${label.match(/Closing the tab[^.]*/)?.[0] ?? label.slice(0, 60)}…`);
  expect((await page.locator('p', { hasText: 'sat wait in channels' }).count()) === 0, 'no leftover waits to be taken back');

  // A crash (no pagehide) leaves the channel. The next visit does NOT take it back by itself
  // (that would link the viewing to this visit, GAPS V2); the viewer can, knowingly.
  // (Topped up first: with the change of the viewings above still to come back, the wallet is short of a whole channel,
  // and would pay per key: amounts (c).)
  await page.goto(`${COMMONS}#/network`);
  const beforeTopUp = await balanceOf(page);
  await page.click('#topup');
  await page.waitForFunction((b) => parseInt(document.querySelector('#balance')?.textContent ?? '0') > b, beforeTopUp, { timeout: 30_000 });
  await page.goto(COMMONS);
  await page.waitForSelector('.grid .card');
  await playSome(page);
  const openAtCrash = (await channelsIn(page)).filter((c) => c.state === 'open').length;
  expect(openAtCrash === 1, `a channel is open as the page is about to crash (${openAtCrash})`);
  const beforeCrash = await balanceOf(page);
  const storage = await page.evaluate(() => JSON.stringify(localStorage));
  // Page.crash never answers (the page is gone): fire it and wait for the crash event instead.
  const cdp = await page.context().newCDPSession(page);
  const crashed = page.waitForEvent('crash', { timeout: 15_000 }).then(() => true, () => false);
  void cdp.send('Page.crash').catch(() => {});
  expect(await crashed, 'the page crashed (no pagehide)');
  await page.close().catch(() => {});
  const again = await newPage();
  await again.goto(COMMONS);
  await again.evaluate((s) => Object.entries(JSON.parse(s) as Record<string, string>).forEach(([k, v]) => localStorage.setItem(k, v)), storage);
  await again.reload();
  await again.waitForSelector('.grid .card');
  await again.waitForTimeout(4000); // time for any automatic settling to have happened
  const stayed = parseInt(await again.locator('#balance').innerText());
  expect(stayed === beforeCrash, `after a crash mid-video, the next visit does not take the leftover back by itself (${beforeCrash} -> ${stayed} sat)`);
  await again.goto(`${COMMONS}#/network`);
  const note = again.locator('p', { hasText: 'sat wait in channels' });
  await note.waitFor({ timeout: 15_000 });
  expect(/one viewer/.test(await note.innerText()), `Network & wallet says what is waiting and what taking it back reveals: ${(await note.innerText()).slice(0, 80)}…`);
  await again.click('button:has-text("Close all and take the change back")');
  const back = await again
    .waitForFunction((b) => parseInt(document.querySelector('#balance')?.textContent ?? '0') > b, beforeCrash, { timeout: 30_000 })
    .then(() => again.locator('#balance').innerText().then((t) => parseInt(t)), () => stayed);
  expect(back > beforeCrash, `the viewer's click took the unused credit back (${beforeCrash} -> ${back} sat)`);
  await allForgotten(again);
  // (Change of the viewings above still waits for its own sweep: "Close all" leaves it, review 2026-12-23, item 6.)
  const afterClose = (await channelsIn(again)).filter((c) => c.state !== 'change');
  const inWallet = await storedWallet(again);
  const shown = await balanceOf(again);
  expect(afterClose.length === 0 && inWallet.sum === shown && inWallet.ops === 0, `then the channel is forgotten, its change stored (${afterClose.length} channel records left; ${inWallet.sum} sat stored, ${shown} shown)`);
  await again.close();
}

// ---- 2. A site sponsors through a channel
{
  const page = await newPage();
  const stats = () => page.evaluate(() => fetch('/api/stats').then((r) => r.json() as Promise<{ wallet: number; inChannels: number; sponsoredSpent: number; sponsoredKeys: number; sponsoredByChannel: number }>));
  await page.goto(GAMEHUB);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForSelector('.grid .card');
  const before = await stats();
  await watch(page, 'Speedrunning a level that doesn');
  const status = await page.locator('.status').innerText();
  const after = await stats();
  const spent = after.sponsoredSpent - before.sponsoredSpent;
  expect(status.startsWith('Finished') && /0 sat paid by you/.test(status), `free for the viewer: ${status}`);
  // Counted by the site as it pays: a sum over all its channels would also move when
  // channels to other creators close or expire (they persist across demo restarts).
  const byChannel = after.sponsoredByChannel - before.sponsoredByChannel;
  expect(spent > 0 && byChannel === after.sponsoredKeys - before.sponsoredKeys, `GameHub paid ${spent} sat for ${byChannel} keys, every one by channel signature to Pete (${after.inChannels} sat left in its channels)`);
  await page.goto(`${GAMEHUB}#/site`);
  await page.waitForSelector('dl.ledger.wide');
  const site = await page.locator('dl.ledger.wide').innerText();
  expect(/waiting in payment channels/.test(site), `the site page shows its channel: ${site.split('\n').find((x) => /Site wallet/.test(x)) ?? ''} ${site.match(/\d+ sat \(\+\d+ sat waiting[^)]*\)/)?.[0] ?? ''}`);
  await page.close();
}

console.log(errors.length ? `\npage errors:\n  ${errors.join('\n  ')}` : '\nno page errors');
if (headed) await new Promise((r) => setTimeout(r, 3000));
await browser.close();
process.exit(failures || errors.length ? 1 : 0);
