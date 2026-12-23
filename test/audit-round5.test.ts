/**
 * Audit 2026-12-22, check of round 5 (integrate at 1fc6fcc):
 * docs/AUDIT-2026-12-22.md, "Round 5 check (1fc6fcc)".
 *
 * THESE TESTS FAIL ON PURPOSE on 1fc6fcc: each one states what should
 * hold and shows, in its failure message, what happens instead. They
 * change nothing in src/. C1 and C1b pass on 3f1cfd8, before round 5.
 *
 * - C1: round 5 settles 11003 ("outputs already signed") by the restore
 *   (NUT-09), and takes "all the outputs are signed" for "the mint carried
 *   out this request". A wallet whose secrets come from 12 words (the vault,
 *   src/web/vault/vault.ts) can send outputs another copy of the same words
 *   already had signed: the vault invites rebuilding the wallet anywhere
 *   from its words ("Restore from words"), and both copies then issue the
 *   same next NUT-13 counters. The mint refuses the second copy's request
 *   (11003) and does nothing with it; the restore finds the first copy's
 *   signatures on the same blinded messages; the second copy reports the
 *   request done.
 *   The token is reported taken in but is not redeemed: its proofs stay
 *   unspent, and the wallet holds instead proofs the other copy holds too.
 *   The site's "Return" (src/web/tube/app.ts) forgets the token once the
 *   vault says it took it in; the token's secrets are the site's own (not
 *   from the words), so nothing can bring them back.
 *   On 3f1cfd8 the receive fails with the mint's own error (11003), and
 *   nothing is taken.
 * - C1b: the same when the other copy's outputs had other amounts: the
 *   restore's signatures do not match (checkedProof throws), so atMint
 *   leaves the operation behind. The receive fails, but from the next load
 *   on the wallet shows the token's amount as set aside, and "Take it
 *   back" can never settle it (each restore meets the same mismatch). For
 *   a payment, the wallet's own unspent proofs would stay set aside.
 *   On 3f1cfd8 nothing is left (11003 is a refusal there).
 *
 * C2 is not round 5's: it fails on b9aa5a3 too (the vault came with V5,
 * e28dbd1), and on 3f1cfd8.
 *
 * - C2: the vault grants a request "within the daily allowance" without
 *   asking (withinAllowance in src/web/vault/vault.ts), and counts it
 *   (record) only after the withdrawal, which waits for the mint. Several
 *   requests posted at once are all checked against the same "used today",
 *   so a site the viewer allowed N a day gets several times N, without
 *   asking. Any site with a daily allowance can do it: it opens the vault's
 *   popup and posts its requests in one go.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { access, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright-core';
import { getDecodedToken, getTokenMetadata, type Proof } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { kvCounters, newMnemonic, restoreFromSeed, seedOptions } from '../src/lib/seed-wallet.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const BROWSER = process.env.PPK_BROWSER ?? '/usr/bin/brave';
const browserThere = await access(BROWSER).then(() => true, () => false);
const repo = fileURLToPath(new URL('../', import.meta.url));
const listen = (s: Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`)));

/** The vault's counter storage (localStorage there), one per device. */
const kv = () => {
  const m = new Map<string, string>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v) };
};
const proofsOf = (w: ViewerWallet) => (w as unknown as { proofs: Proof[] }).proofs;
const secrets = (ps: Proof[]) => new Set(ps.map((p) => p.secret));

/**
 * The vault on two devices: the first in use, the second rebuilt from the
 * same 12 words as vault.ts's restore() does it (a fresh store, the restore
 * scan, the proofs added). Both then issue the same next counters.
 */
async function twoDevices() {
  const words = newMnemonic();
  const twoStore = new Quota().store();
  const device = async (counters: ReturnType<typeof kvCounters>) => ViewerWallet.open(MINT, { store: new Quota().store(), walletOptions: seedOptions(words, counters) });
  const one = await device(kvCounters(kv(), 'vault:counter:'));
  await one.topUp(100);
  const c2 = kvCounters(kv(), 'vault:counter:');
  const two = await ViewerWallet.open(MINT, { store: twoStore, walletOptions: seedOptions(words, c2) });
  await two.add(await restoreFromSeed(two.wallet, c2, 'sat'));
  /** The second device's page loaded again (its storage and counters as they are). */
  const reloadTwo = () => ViewerWallet.open(MINT, { store: twoStore, walletOptions: seedOptions(words, c2) });
  return { one, two, reloadTwo };
}

describe('audit: round 5 check (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('C1: a wallet rebuilt from its words that takes in a token reports it taken in only if the mint redeemed it', async () => {
    const { one, two } = await twoDevices();
    const payer = await ViewerWallet.open(MINT);
    await payer.topUp(200);
    const { token } = await payer.pay(40);
    const tokenProofs = getDecodedToken(token, payer.wallet.keyChain.getAllKeysetIds()).proofs;
    // What taking it in will have the mint sign (receive(): the token less the mint's fee, standard amounts).
    const n = getTokenMetadata(token).amount.toNumber() - two.wallet.getFeesForProofs(tokenProofs).toNumber();
    // The first device, still in use, takes in as much (a top-up here): it uses the next counters first.
    await one.topUp(n);

    const held = secrets(proofsOf(two));
    let received = 0;
    let error = '';
    try {
      received = await two.receive(token);
    } catch (e) {
      error = `${(e as Error).name}: ${(e as Error).message}`;
    }
    const states = await payer.wallet.checkProofsStates(tokenProofs);
    const unspent = states.filter((s) => s.state === 'UNSPENT').length;
    const oneHas = secrets(proofsOf(one));
    const gained = proofsOf(two).filter((p) => !held.has(p.secret));
    assert.deepEqual(
      { reportedTakenInButTokenUnspent: received > 0 && unspent > 0, gainedProofsTheOtherDeviceHolds: gained.filter((p) => oneHas.has(p.secret)).length },
      { reportedTakenInButTokenUnspent: false, gainedProofsTheOtherDeviceHolds: 0 },
      `receive() returned ${received}${error ? ` (threw ${error})` : ''}; the token's proofs unspent: ${unspent} of ${tokenProofs.length}; proofs gained: ${gained.length}`,
    );
  });

  it('C1b: a wallet rebuilt from its words whose receive the mint refused (outputs already signed, other amounts) sets nothing aside', async () => {
    const { one, two, reloadTwo } = await twoDevices();
    const payer = await ViewerWallet.open(MINT);
    await payer.topUp(200);
    const { token } = await payer.pay(40);
    // The first device takes in another amount (24: 16 and 8) on the counters the receive (40: 32 and 8) will use.
    await one.topUp(24);
    let error = '';
    try {
      await two.receive(token);
    } catch (e) {
      error = `${(e as Error).name}: ${(e as Error).message}`;
    }
    const later = await reloadTwo();
    const shown = later.interruptedBalance;
    const back = await later.takeBackInterrupted();
    assert.deepEqual(
      { setAsideAtNextLoad: shown, setAsideAfterTakeBack: later.interruptedBalance },
      { setAsideAtNextLoad: 0, setAsideAfterTakeBack: 0 },
      `receive() threw ${error || 'nothing'}; at the next load ${shown} sat shown set aside; "Take it back" returned ${back}, and ${later.interruptedBalance} sat are still shown set aside`,
    );
  });
  describe('C2: the vault (Brave)', { skip: !browserThere && `no browser at ${BROWSER}` }, () => {
    let browser: Browser;
    let vaultServer: Server;
    let siteServer: Server;
    let vaultUrl: string;
    let siteUrl: string;
    let dir: string;
    before(async () => {
      // The vault as the demo serves it (src/web/build.ts, src/cli/tube-demo.ts), on its own origin, without OHTTP.
      dir = await mkdtemp(join(tmpdir(), 'ppk-audit-round5-vault-'));
      await build({ entryPoints: [join(repo, 'src/web/vault/vault.ts')], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: join(dir, 'app.js'), logLevel: 'warning' });
      await cp(join(repo, 'vault/index.html'), join(dir, 'index.html'));
      await cp(join(repo, 'vault/style.css'), join(dir, 'style.css'));
      await writeFile(join(dir, 'config.json'), JSON.stringify({ mint: MINT }));
      const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
      vaultServer = createServer(async (req, res) => {
        const path = new URL(req.url ?? '/', 'http://x').pathname;
        const file = path === '/' ? 'index.html' : /^\/[a-z.]+$/.test(path) ? path.slice(1) : '';
        const body = file ? await readFile(join(dir, file)).catch(() => undefined) : undefined;
        if (!body) return void res.writeHead(404).end();
        res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(body);
      });
      vaultUrl = await listen(vaultServer);
      // A site the viewer allowed some money a day: a blank page on another origin.
      siteServer = createServer((_req, res) => void res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>site</title>'));
      siteUrl = await listen(siteServer);
      browser = await chromium.launch({ executablePath: BROWSER, headless: true });
    });
    after(async () => {
      await browser?.close();
      await new Promise((r) => vaultServer?.close(r));
      await new Promise((r) => siteServer?.close(r));
      await rm(dir, { recursive: true, force: true });
    });

    it('C2: a site allowed N a day without asking gets at most N a day, even asking several times at once', { timeout: 120_000 }, async () => {
      const PER_DAY = 20;
      const ctx = await browser.newContext();
      // The viewer funds the wallet, and has allowed the site PER_DAY a day without asking ("Allow, and up to … a day").
      const vault = await ctx.newPage();
      await vault.goto(`${vaultUrl}/`);
      await vault.click('#vault-topup');
      await vault.waitForFunction(() => /^100 /.test(document.querySelector('#vault-balance')?.textContent ?? ''), null, { timeout: 30_000 });
      await vault.evaluate(
        ([mint, origin, perDay]) => localStorage.setItem(`vault:${mint}:allowances`, JSON.stringify({ [origin as string]: { perDay, day: new Date().toISOString().slice(0, 10), usedToday: 0, total: 0 } })),
        [MINT, new URL(siteUrl).origin, PER_DAY] as const,
      );
      // The site opens the wallet's popup, as vault-client.ts does, and posts three requests of PER_DAY at once.
      const site = await ctx.newPage();
      await site.goto(`${siteUrl}/`);
      const replies = (await site.evaluate(
        ([vaultOrigin, perDay]) =>
          new Promise<{ ok: boolean; amount?: number; token?: string; error?: string }[]>((resolve) => {
            const got: { ok: boolean; amount?: number; token?: string; error?: string }[] = [];
            const w = window.open(`${vaultOrigin}/#popup`, 'ppk-vault', 'popup,width=460,height=640')!;
            window.addEventListener('message', (e) => {
              if (e.origin !== vaultOrigin) return;
              if (e.data?.type === 'ppk-vault-ready') for (const id of ['a', 'b', 'c']) w.postMessage({ type: 'allowance', id, amount: perDay, purpose: 'videos' }, vaultOrigin);
              if (e.data?.type === 'ppk-vault-reply') got.push(e.data);
            });
            // Until the popup closes itself (closeSoon), or 20 s.
            const t0 = Date.now();
            const poll = setInterval(() => {
              if (w.closed || Date.now() - t0 > 20_000) clearInterval(poll), resolve(got);
            }, 100);
          }),
        [new URL(vaultUrl).origin, PER_DAY] as const,
      )) as { ok: boolean; amount?: number; error?: string }[];
      await vault.reload();
      await vault.waitForSelector('#vault-balance');
      const balance = Number(/^(\d+)/.exec((await vault.locator('#vault-balance').innerText()) ?? '')?.[1]);
      const allowance = await vault.evaluate(([mint, origin]) => JSON.parse(localStorage.getItem(`vault:${mint}:allowances`) ?? '{}')[origin as string], [MINT, new URL(siteUrl).origin] as const);
      const given = replies.filter((r) => r.ok).reduce((t, r) => t + (r.amount ?? 0), 0);
      await ctx.close();
      assert.deepEqual(
        { givenOverTheDailyAllowance: Math.max(0, given - PER_DAY), recordedOverTheDailyAllowance: Math.max(0, allowance.usedToday - PER_DAY) },
        { givenOverTheDailyAllowance: 0, recordedOverTheDailyAllowance: 0 },
        `allowed ${PER_DAY} a day; the site got ${given} in ${replies.filter((r) => r.ok).length} grants (replies: ${JSON.stringify(replies.map((r) => (r.ok ? r.amount : r.error)))}); the wallet went from 100 to ${balance}; its record says ${allowance.usedToday} used today`,
      );
    });
  });
});
