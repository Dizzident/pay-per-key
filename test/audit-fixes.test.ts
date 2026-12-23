/**
 * Audit 2026-12-22, re-audit of the fixes (1ed15b3): docs/AUDIT-2026-12-22.md,
 * "Re-audit of the fixes (1ed15b3)".
 *
 * THESE TESTS FAIL ON PURPOSE on 1ed15b3: each one states what should hold
 * and shows, in its failure message, what happens instead. They change
 * nothing in src/.
 *
 * - R1: the merge-on-write of the shared stores (6761229) is a read and a
 *   write of one localStorage entry. Tabs run in separate renderer
 *   processes, each with its own cached copy of localStorage, so two tabs
 *   that write at the same moment each merge into the same old copy, and
 *   the last write erases the other's changes. Shown in Brave, with the
 *   app's own ViewerWallet, ChannelPayer and GiveAway.
 * - R2: "Check later" turned off (fa955e7) in a tab that was opened before
 *   another tab gave its channel away leaves that channel's record kept for
 *   a check.
 * - R3: the claim events remembered against replay (8b57a05) are pruned
 *   only when the key server starts: any key, owed nothing, adds a row
 *   that stays while the server runs.
 * - R4 (older than the fixes; 6761229 does not cover it): a tab opened
 *   before another tab gave its channel away still holds that channel as
 *   open: it counts it as left over, "Close all" there closes it again, and
 *   the merge puts it back in storage.
 */
import { describe, it, before, after, mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright-core';
import { deserializeProofs, serializeProofs, type Proof } from '@cashu/cashu-ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { checkLaterOff } from '../src/web/give-away.ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { sign } from '../src/tube/nostr.ts';
import { memoryStore } from './linkability-model.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const BROWSER = process.env.PPK_BROWSER ?? '/usr/bin/brave';
const browserThere = await access(BROWSER).then(() => true, () => false);
const repo = fileURLToPath(new URL('../', import.meta.url));
const listen = (s: Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * Everything stored under the app's store `key` in a tab's localStorage, read
 * here, not by the app's code: its single entry (data from before R1's fix)
 * and every entry of its own items (`<key>#<id>`, src/web/local-store.ts).
 */
const storedUnder = (p: Page, key: string) =>
  p.evaluate((k) => {
    const items: [string, string][] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const x = localStorage.key(i)!;
      if (x.startsWith(`${k}#`)) items.push([x.slice(k.length + 1), localStorage.getItem(x)!]);
    }
    return { single: localStorage.getItem(k), items };
  }, key);
const sum = (ps: Proof[]) => ps.reduce((t, p) => t + Number(p.amount.toNumber()), 0);

/** What each tab of the app runs: the app's own classes, over the app's localStorage stores. */
const ENTRY = `
import { deserializeProofs, serializeProofs } from '@cashu/cashu-ts';
import { ViewerWallet } from ${JSON.stringify(`${repo}src/lib/viewer-wallet.ts`)};
import { ChannelPayer } from ${JSON.stringify(`${repo}src/lib/channel-payer.ts`)};
import { GiveAway, directPrepare } from ${JSON.stringify(`${repo}src/web/give-away.ts`)};
const cfg = (window as any).CFG;
// The app's store (src/web/local-store.ts, which src/web/tube/resilience.ts and src/web/main.ts use), shared by the tabs.
// (Until the fix of R1 this was a copy of the app's store then: one localStorage entry, read at once.)
import { localStore } from ${JSON.stringify(`${repo}src/web/local-store.ts`)};
const ls = localStore;
const api: any = {};
api.openWallet = async () => void (api.w = await ViewerWallet.open(cfg.mint, { store: ls('audit:proofs') }));
api.add = (proofs: string[]) => api.w.add(deserializeProofs(proofs));
api.pay = async (n: number) => (await api.w.pay(n)).token.length;
api.touch = () => api.w.add([]);
api.held = () => serializeProofs(api.w.proofs);
// A viewing in this tab: its channels (already in storage), armed for the give-away at pagehide, as watch() does.
api.watch = async (scope: string) => {
  api.payer = await ChannelPayer.load(api.w, ls('audit:channels'));
  const session = { viewingChannels: () => api.payer.openIn(scope).map((channelId: string) => ({ channelId, payer: api.payer, left: api.payer.valueLeft(channelId) })) };
  api.ga = new GiveAway(session as never, directPrepare);
  await api.ga.arm();
  addEventListener('pagehide', () => void api.ga.fire());
  return api.payer.openIn(scope);
};
(window as any).api = api;
(window as any).ready = true;
`;

describe('audit: re-audit of the fixes (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-audit-fixes-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });

  describe('R1: two tabs writing at the same moment (Brave)', { skip: !browserThere && `no browser at ${BROWSER}` }, () => {
    let browser: Browser;
    let page: Server;
    let pageUrl: string;
    let dir: string;
    before(async () => {
      dir = await mkdtemp(join(tmpdir(), 'ppk-audit-fixes-page-'));
      await writeFile(join(dir, 'entry.ts'), ENTRY);
      await build({ entryPoints: [join(dir, 'entry.ts')], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: join(dir, 'app.js'), nodePaths: [join(repo, 'node_modules')], logLevel: 'warning' });
      const bundle = await readFile(join(dir, 'app.js'));
      page = createServer((req, res) => {
        if (req.url === '/app.js') return void res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(bundle);
        res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><script>window.CFG=${JSON.stringify({ mint: MINT })}</script><script type="module" src="/app.js"></script>`);
      });
      pageUrl = await listen(page);
      browser = await chromium.launch({ executablePath: BROWSER, headless: true });
    });
    after(async () => {
      await browser?.close();
      await new Promise((r) => page.close(r));
      await rm(dir, { recursive: true, force: true });
    });
    const tab = async (ctx: Awaited<ReturnType<Browser['newContext']>>): Promise<Page> => {
      const p = await ctx.newPage();
      await p.goto(pageUrl);
      await p.waitForFunction(() => (window as unknown as { ready?: boolean }).ready, null, { timeout: 30_000 });
      return p;
    };
    const call = <T>(p: Page, fn: string, ...args: unknown[]) => p.evaluate(([f, a]) => (window as any).api[f as string](...(a as unknown[])), [fn, args] as const) as Promise<T>;

    it("R1 (wallet): two tabs whose payments complete at the same moment both keep their change in storage, and neither brings back a proof it spent", async () => {
      // Two 8-sat proofs from the test mint, one for each tab.
      const funder = await ViewerWallet.open(MINT);
      await funder.topUp(30);
      const forA = serializeProofs(funder.wallet.decodeToken((await funder.pay(8)).token).proofs);
      const forB = serializeProofs(funder.wallet.decodeToken((await funder.pay(8)).token).proofs);

      const ctx = await browser.newContext();
      try {
        const [a, b, c] = [await tab(ctx), await tab(ctx), await tab(ctx)];
        for (const p of [a, b]) await call(p, 'openWallet');
        await call(a, 'add', forA);
        await sleep(100);
        await call(b, 'add', forB); // storage: both tabs' proofs (each tab holds its own)
        await sleep(100);
        // Each tab buys a key (a 1-sat token; X-Cashu, the app's default mode): one swap at the mint each.
        // The two swaps' answers come back at the same moment, as two videos playing in two tabs sometimes do.
        let arrived = 0;
        let release!: () => void;
        const together = new Promise<void>((r) => (release = r));
        await ctx.route('**/v1/swap', async (route) => {
          if (route.request().method() !== 'POST') return route.continue();
          const response = await route.fetch();
          const body = await response.body();
          if (++arrived === 2) release();
          await together;
          await route.fulfill({ response, body });
        });
        await Promise.all([call(a, 'pay', 1), call(b, 'pay', 1)]);
        await sleep(200);
        // Later writes from each tab, one at a time (nothing else changes).
        await call(a, 'touch');
        await sleep(100);
        await call(b, 'touch');
        await sleep(100);

        const held = deserializeProofs([...(await call<string[]>(a, 'held')), ...(await call<string[]>(b, 'held'))]);
        const saved = await storedUnder(c, 'audit:proofs');
        const items = new Map(saved.items);
        const next = await ViewerWallet.open(MINT, { store: { load: async () => saved.single, save: async () => undefined, entries: { all: () => new Map(items), get: (id) => items.get(id) ?? null, set: (id, d) => void items.set(id, d), remove: (id) => void items.delete(id) } } }); // the next page load
        const stored = (next as unknown as { proofs: Proof[] }).proofs;
        const storedSecrets = new Set(stored.map((p) => p.secret));
        const states = await next.wallet.checkProofsStates(stored);
        const got = {
          // Change a tab holds that the next page load will not have.
          changeMissingFromStorage: sum(held.filter((p) => !storedSecrets.has(p.secret))),
          // Proofs in storage the mint has already seen spent (a tab spent them; another tab's write put them back).
          spentProofsInStorage: sum(stored.filter((_, i) => states[i]?.state === 'SPENT')),
        };
        assert.deepEqual(got, { changeMissingFromStorage: 0, spentProofsInStorage: 0 }, `one tab's write erased the other's: that tab's change (${got.changeMissingFromStorage} sat) is gone from storage for good (its later write does not put it back), and the proof it spent (${got.spentProofsInStorage} sat) is back`);
      } finally {
        await ctx.close();
      }
    });

    it('R1 (channels): two tabs closed at the same moment mid-video both give their channel away and leave nothing of it in storage', async () => {
      // Two viewings, one per tab, each with an open channel (1 of 4 keys used) in the shared entry.
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(30);
      const mem = memoryStore();
      const payer = await ChannelPayer.load(wallet, mem);
      await payer.pay(ks.url, 1, { capacity: 4, lifetime: 3600, scope: 'viewing-a' });
      await payer.pay(ks.url, 1, { capacity: 4, lifetime: 3600, scope: 'viewing-b' });

      const ctx = await browser.newContext();
      try {
        const c = await tab(ctx);
        await c.evaluate((d) => localStorage.setItem('audit:channels', d!), mem.data);
        const [a, b] = [await tab(ctx), await tab(ctx)];
        for (const p of [a, b]) await call(p, 'openWallet');
        const [x] = await call<string[]>(a, 'watch', 'viewing-a');
        const [y] = await call<string[]>(b, 'watch', 'viewing-b');
        assert.ok(x && y && x !== y);
        // The viewer closes both tabs (or the window): pagehide in each, at the same moment.
        await Promise.all([a.close(), b.close()]);
        await sleep(500);
        const saved = await storedUnder(c, 'audit:channels');
        const stored = [...(JSON.parse(saved.single ?? '[]') as unknown[]), ...saved.items.map(([, d]) => JSON.parse(d) as unknown)] as { channel_id: string; state: string }[];
        const left = stored.filter((s) => s.channel_id === x || s.channel_id === y).map((s) => `${s.channel_id === x ? 'A' : 'B'}: ${s.state}`);
        assert.deepEqual(left, [], 'each tab forgot its channel as it gave it away, but the other tab’s write, merged into the same old copy, put it back as open: the next page load counts it as left over (for "Close all")');
      } finally {
        await ctx.close();
      }
    });
  });

  it('R2: "Check later" turned off forgets every channel kept for a check, also one given away after this tab was opened', async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(20);
    const store = memoryStore(); // one localStorage entry, shared by the tabs
    const tabB = await ChannelPayer.load(wallet, store);
    await tabB.pay(ks.url, 1, { capacity: 4, lifetime: 3600, scope: 'viewing-b' }); // tab B plays a video: channel X
    const x = tabB.list()[0]!.channelId;
    const tabA = await ChannelPayer.load(wallet, store); // the viewer opens another tab of the app
    tabB.giveUp(x, true); // tab B is closed mid-video with "Check later" on (GiveAway.fire): X kept for its check
    const reported = await checkLaterOff([tabA]); // in tab A, the viewer turns "Check later" off
    const next = await ChannelPayer.load(wallet, store); // the next page load
    const got = {
      reportedForgotten: reported,
      keptForCheck: next.list().filter((c) => c.state === 'given').length,
      // Turned on again some day: X is checked (the mint is asked about it) after all.
      dueOnceOnAgain: next.givenDue(Number.MAX_SAFE_INTEGER).length,
    };
    assert.deepEqual(got, { reportedForgotten: 1, keptForCheck: 0, dueOnceOnAgain: 0 }, "tab A still holds X as open (as it was when tab A loaded), so its forgetGiven keeps the stored 'given' record (merged(): `!now.has(id)`), though it reports it forgotten");
  });

  it('R3: claim events remembered against replay are dropped once too old to be accepted (any key, owed nothing, adds one)', async () => {
    const file = join(root, 'r3', 'state.db');
    const k = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: file, referralEpochSec: 0 });
    const url = `${k.url}/referrals/claim`;
    /** A claim signed by a brand-new key: a "site" owed nothing. */
    const claim = async () => {
      const auth = sign({ kind: 27235, content: '', tags: [['u', url], ['method', 'POST'], ['payout', newSecpKey().pk]] }, bytesToHex(generateSecretKey()));
      const r = await fetch(url, { method: 'POST', headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` } });
      return (await r.json()) as { paid?: number };
    };
    try {
      for (let i = 0; i < 200; i++) assert.equal((await claim()).paid, 0);
      // A day later, the key server still running: one more claim, then what the state db holds.
      mock.timers.enable({ apis: ['Date'], now: Date.now() + 86_400_000 });
      assert.equal((await claim()).paid, 0);
      await sleep(50); // the group commit
      const db = new DatabaseSync(file, { readOnly: true });
      const row = db.prepare("SELECT count(*) AS n FROM state WHERE ns = 'auth-seen' AND expires < ?").get(Math.floor(Date.now() / 1000)) as { n: number };
      db.close();
      assert.equal(row.n, 0, `${row.n} auth events a day old (accepted for 120 s) are still kept: rows are pruned only at start (db.prune()), and any key adds one with a signed claim, owed nothing or not`);
    } finally {
      mock.timers.reset();
      await k.close();
    }
  });

  it('R4: a tab opened before another tab gave its channel away does not count it as left over, close it again, or put it back in storage', async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(20);
    const store = memoryStore();
    const tabB = await ChannelPayer.load(wallet, store);
    await tabB.pay(ks.url, 1, { capacity: 4, lifetime: 3600, scope: 'viewing-b' }); // tab B plays a video: channel X, 3 keys' worth left
    const x = tabB.list()[0]!.channelId;
    const tabA = await ChannelPayer.load(wallet, store); // the viewer opens another tab of the app
    // Tab B is closed mid-video: X is forgotten, then its give-away is sent (GiveAway.fire), and the key server closes X.
    const [u, init] = tabB.giveAwayRequest(x);
    tabB.giveUp(x, false);
    assert.equal((await fetch(u, init)).status, 200);
    const leftOverInA = tabA.leftOver; // what tab A's network panel shows as waiting in channels of videos left
    const closeAll = await tabA.settle(); // "Close all and take the change back", in tab A
    const next = await ChannelPayer.load(wallet, store); // the next page load
    const got = { leftOverInA, closedByCloseAll: closeAll.closed, backInStorage: next.list().some((c) => c.channelId === x) };
    assert.deepEqual(got, { leftOverInA: 0, closedByCloseAll: 0, backInStorage: false }, 'tab A never re-reads the channel list: it shows X (given away) as money waiting, "Close all" asks the key server about it with the other leftovers (linking them), and the merge writes it back, as a change of its own');
  });
});
