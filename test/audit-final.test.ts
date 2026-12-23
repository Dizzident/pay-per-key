/**
 * Audit 2026-12-22, final re-audit of `integrate` (fa0326b):
 * docs/AUDIT-2026-12-22.md, "Final re-audit of integrate (fa0326b)".
 *
 * THESE TESTS FAIL ON PURPOSE on fa0326b: each one states what should hold
 * and shows, in its failure message, what happens instead. They change
 * nothing in src/.
 *
 * - L1: a key server start that fails after taking the lease (its mint
 *   unreachable at that moment) leaves the lease held, and renewed, by the
 *   process: every later start on that state db is refused for as long as
 *   the process runs (src/cli/tube-demo.ts retries every 5 s, in process).
 * - M1: a tab still running the code from before the per-item store (main,
 *   c7fd8b8) writes its whole proof list to the old single key; the next
 *   page load of the new code moves every proof of that list without an
 *   entry into the wallet, so proofs the new code has spent since come back,
 *   and stay.
 * - Q1: a channel closed at the end of a viewing stays in storage for good
 *   (about 2.6 KB each; Brave's localStorage for an origin holds about
 *   1,960 of them).
 * - Q2: with the origin's localStorage full, a top-up's proofs are minted
 *   and then not stored (gone at the next page load), and a per-key
 *   payment spends its inputs at the mint and then throws, its token lost.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { createServer as netServer } from 'node:net';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright-core';
import { deserializeProofs, type Proof } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession } from '../src/web/session.ts';
import { localStore } from '../src/web/local-store.ts';
import { memoryStore } from './linkability-model.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const BROWSER = process.env.PPK_BROWSER ?? '/usr/bin/brave';
const browserThere = await access(BROWSER).then(() => true, () => false);
const repo = fileURLToPath(new URL('../', import.meta.url));
const listen = (s: Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`)));
const sum = (ps: Proof[]) => ps.reduce((t, p) => t + p.amount.toNumber(), 0);
/** A port nothing listens on: a mint that is down. */
const deadPort = () =>
  new Promise<number>((r) => {
    const s = netServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => r(port));
    });
  });

/** localStorage as a browser has it, for code that uses it in Node (one tab's view; tabs of one process share it). */
class MemoryStorage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  clear() {
    this.m.clear();
  }
}

describe('audit: final re-audit of integrate (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('L1: a key server whose start failed (its mint was down) does not keep the state db from the next start, once the mint is back', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ppk-audit-final-lease-'));
    const stateFile = join(root, 'private', 'state.db');
    try {
      // The creator's key server starts while its mint is unreachable (a restart during a mint outage): it fails.
      const first = await startKeyServer({ outDir: root, mintUrl: `http://127.0.0.1:${await deadPort()}`, stateFile }).then(
        async (ks) => (await ks.close(), 'started'),
        (e: Error) => `failed: ${e.message.slice(0, 40)}`,
      );
      assert.match(first, /^failed/, 'precondition: the start fails while the mint is down');
      // The mint is back. The same process tries again, as src/cli/tube-demo.ts does every 5 seconds,
      // and again after the lease's 30 seconds would have run out had it not been renewed.
      const again = async () =>
        startKeyServer({ outDir: root, mintUrl: MINT, stateFile }).then(
          async (ks) => (await ks.close(), 'started'),
          (e: Error) => e.message.replace(/\/tmp\/[^ ]+/, '<db>').replace(/process \d+ on [^,]+/, 'process <this one>').replace(/renewed \d+ s/, 'renewed <n> s'),
        );
      const now = await again();
      await new Promise((r) => setTimeout(r, 35_000));
      const later = await again();
      assert.deepEqual(
        { now, after35s: later },
        { now: 'started', after35s: 'started' },
        'the failed start took the lease (before loading its mint) and never let it go: it is renewed every 10 s by this process (alive() is true while no HTTP server exists), so the key server cannot start again on this db until the process exits',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('M1: a tab still running the code from before the per-item store does not bring back, at the next page load, proofs the new code has spent', async () => {
    // The wallet code of main (c7fd8b8), before the per-item store: a tab opened before the update still runs it.
    const oldFile = join(repo, 'test', '.audit-old-viewer-wallet.ts');
    await writeFile(oldFile, execFileSync('git', ['show', 'c7fd8b8:src/lib/viewer-wallet.ts'], { cwd: repo }));
    const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const storage = new MemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
    try {
      const { ViewerWallet: OldViewerWallet } = (await import(oldFile)) as { ViewerWallet: typeof ViewerWallet };
      const key = `tube-wallet:${MINT}`;
      // The old app's store (src/web/tube/resilience.ts at c7fd8b8): the whole list in one key.
      const oldStore = { load: async () => localStorage.getItem(key), save: async (d: string) => localStorage.setItem(key, d) };

      // 1. The old tab holds the wallet.
      const oldTab = await OldViewerWallet.open(MINT, { store: oldStore });
      await oldTab.topUp(200);
      // 2. The site is updated; the viewer opens it in another tab: the new code moves the proofs into entries.
      const newTab = await ViewerWallet.open(MINT, { store: localStore(key) });
      assert.equal(newTab.balance, 200);
      // 3. The new tab pays (a key, a channel's funding): its inputs are spent at the mint, their entries removed.
      await newTab.pay(100);
      // 4. The old tab, never reloaded, saves its list once more (here a top-up; any change does it).
      await oldTab.topUp(10);
      // 5. The next page load.
      const next = await ViewerWallet.open(MINT, { store: localStore(key) });
      const held = (next as unknown as { proofs: Proof[] }).proofs;
      const states = await next.wallet.checkProofsStates(held);
      const spent = held.filter((_, i) => states[i]?.state === 'SPENT');
      // And for good: the entries now hold them; one more page load keeps them.
      const after = await ViewerWallet.open(MINT, { store: localStore(key) });
      const stillThere = (after as unknown as { proofs: Proof[] }).proofs.filter((p) => spent.some((s) => s.secret === p.secret)).length;
      assert.deepEqual(
        { spentProofsInWallet: spent.length, balanceOverstatedBy: sum(spent), stillThereAfterAnotherLoad: stillThere },
        { spentProofsInWallet: 0, balanceOverstatedBy: 0, stillThereAfterAnotherLoad: 0 },
        'ViewerWallet.open moves every proof of the old single key that has no entry ("unless one is there already"): a proof spent by the new code has no entry, so the old tab\'s stale list brings it back; nothing removes it after',
      );
    } finally {
      if (had) Object.defineProperty(globalThis, 'localStorage', had);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
      await rm(oldFile, { force: true });
    }
  });

  describe('Q: closed channels and a full localStorage', () => {
    let root: string;
    let ks: Awaited<ReturnType<typeof startKeyServer>>;
    let files: Awaited<ReturnType<typeof startSeeder>>;
    let video: PackageResult;
    /** A channel record as the app stores it (an open one, as stored before it is closed). */
    let record = '';
    /** The store's channel records left once the viewing ended and its channel closed. */
    let leftAfterClose: { state: string; size: number }[] = [];
    before(async () => {
      root = await mkdtemp(join(tmpdir(), 'ppk-audit-final-'));
      ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
      files = await startSeeder({ roots: { '/content': join(root, 'public') } });
      // 16 four-second segments at 1 sat: one viewing, one 16-key channel, watched to the end.
      video = await packageContent({ generateSeconds: 64, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'audit final' });
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(64);
      const store = memoryStore();
      const payer = await ChannelPayer.load(wallet, store);
      const s = new KeySession({ ...video.signed.manifest, keyServer: ks.url }, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 1000, mode: 'channel', channels: payer, onEvent: () => undefined });
      for (let i = 0; i < video.signed.manifest.segments.length; i++) await s.buyKey(i);
      record = [...store.entries.all().values()][0]!;
      // The video ends: the app settles the viewing (src/web/tube/app.ts, onended -> settleViewing).
      const r = await s.settleChannels();
      assert.equal(r.closed, 1, 'precondition: the viewing closed its channel');
      leftAfterClose = [...store.entries.all().values()].map((d) => ({ state: (JSON.parse(d) as { state: string }).state, size: d.length }));
    });
    after(async () => {
      await ks?.close();
      await files?.close();
      await rm(root, { recursive: true, force: true });
    });

    it('Q1: a viewing watched to the end leaves nothing in storage once its channel is closed and its change taken back', () => {
      assert.deepEqual(
        leftAfterClose,
        [],
        'ChannelPayer keeps every closed channel (state "closed") in its store for good, each about 2.6 KB: about 1,960 of them fill the origin\'s localStorage in Brave (Q2), about 35 hours of 4-second segments watched to the end, fewer with seeder channels',
      );
    });

    describe('Q2: a full localStorage (Brave)', { skip: !browserThere && `no browser at ${BROWSER}` }, () => {
      let browser: Browser;
      let page: Server;
      let pageUrl: string;
      let dir: string;
      const ENTRY = `
import { serializeProofs } from '@cashu/cashu-ts';
import { ViewerWallet } from ${JSON.stringify(`${repo}src/lib/viewer-wallet.ts`)};
import { localStore } from ${JSON.stringify(`${repo}src/web/local-store.ts`)};
const cfg = (window as any).CFG;
const api: any = {};
api.open = async (key: string) => void (api.w = await ViewerWallet.open(cfg.mint, { store: localStore(key) }));
api.topUp = (n: number) => api.w.topUp(n).then(() => 'ok', (e: Error) => e.name + ': ' + e.message.slice(0, 60));
api.pay = (n: number) => api.w.pay(n).then(() => 'ok', (e: Error) => e.name + ': ' + e.message.slice(0, 60));
api.held = () => serializeProofs(api.w.proofs);
// What ~1,960 viewings watched to the end leave: their closed channels, each under its own key (local-store.ts).
api.fill = (key: string, record: string) => {
  let n = 0;
  try {
    for (;;) {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(key + '#' + id, record.replaceAll(cfg.id, id));
      n++;
    }
  } catch {
    return n;
  }
};
api.stored = (key: string) => {
  const out: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)!;
    if (k.startsWith(key + '#p:')) out.push(localStorage.getItem(k)!);
  }
  return out;
};
(window as any).api = api;
(window as any).ready = true;
`;
      before(async () => {
        dir = await mkdtemp(join(tmpdir(), 'ppk-audit-final-page-'));
        await writeFile(join(dir, 'entry.ts'), ENTRY);
        await build({ entryPoints: [join(dir, 'entry.ts')], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: join(dir, 'app.js'), nodePaths: [join(repo, 'node_modules')], logLevel: 'warning' });
        const bundle = await readFile(join(dir, 'app.js'));
        const id = (JSON.parse(record) as { channel_id: string }).channel_id;
        page = createServer((req, res) => {
          if (req.url === '/app.js') return void res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(bundle);
          res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><script>window.CFG=${JSON.stringify({ mint: MINT, id })}</script><script type="module" src="/app.js"></script>`);
        });
        pageUrl = await listen(page);
        browser = await chromium.launch({ executablePath: BROWSER, headless: true });
      });
      after(async () => {
        await browser?.close();
        if (page) await new Promise((r) => page.close(r));
        await rm(dir, { recursive: true, force: true });
      });
      const call = <T>(p: Page, fn: string, ...args: unknown[]) => p.evaluate(([f, a]) => (window as any).api[f as string](...(a as unknown[])), [fn, args] as const) as Promise<T>;

      it('Q2: with the origin\'s localStorage full of closed channels, a top-up and a per-key payment either complete with their proofs stored, or fail with nothing spent', async () => {
        const ctx = await browser.newContext();
        try {
          const p = await ctx.newPage();
          await p.goto(pageUrl);
          await p.waitForFunction(() => (window as unknown as { ready?: boolean }).ready, null, { timeout: 30_000 });
          const walletKey = `tube-wallet:${MINT}`;
          await call(p, 'open', walletKey);
          const closed = JSON.stringify({ ...(JSON.parse(record) as object), state: 'closed' });
          const filled = await call<number>(p, 'fill', `tube-channels:${MINT}`, closed);
          assert.ok(filled > 1000 && filled < 4000, `precondition: about 1,960 closed channels fill it (${filled})`);

          // The viewer tops up (the channels no longer open: each new record is refused), then a key is paid for per key.
          const topUpResult = await call<string>(p, 'topUp', 2000);
          const w = await ViewerWallet.open(MINT);
          const unspent = async (ps: Proof[]) => {
            const st = ps.length ? await w.wallet.checkProofsStates(ps) : [];
            return ps.filter((_, i) => st[i]?.state === 'UNSPENT');
          };
          const beforePay = deserializeProofs(await call<string[]>(p, 'held'));
          const payResult = await call<string>(p, 'pay', 8);
          const spentByPay = beforePay.length - (await unspent(beforePay)).length;

          // What the wallet holds now (in memory), and what the next page load reads (storage), as the mint sees them.
          const held = deserializeProofs(await call<string[]>(p, 'held'));
          const stored = deserializeProofs(await call<string[]>(p, 'stored', walletKey));
          const storedSecrets = new Set(stored.map((x) => x.secret));
          const onlyInMemory = (await unspent(held)).filter((x) => !storedSecrets.has(x.secret));
          assert.deepEqual(
            { payThrewAfterSpending: payResult !== 'ok' && spentByPay > 0, satsOnlyInMemory: sum(onlyInMemory) },
            { payThrewAfterSpending: false, satsOnlyInMemory: 0 },
            `${filled} closed channels filled localStorage. top-up: "${topUpResult}"; pay: "${payResult}". The minting or the swap happens first; the save then throws (QuotaExceededError) before the inputs' entries are removed: the minted proofs and the change live only in this page's memory (gone at the next load, which still lists the spent inputs), and pay's token is neither returned nor kept`,
          );
        } finally {
          await ctx.close();
        }
      });
    });
  });
});
