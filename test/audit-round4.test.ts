/**
 * Audit 2026-12-22, check of round 4 (integrate at 00f2508):
 * docs/AUDIT-2026-12-22.md, "Round 4 check (00f2508)".
 *
 * THESE TESTS FAIL ON PURPOSE on 00f2508 (B1 to B3), and on 9e7ea09 and
 * 3f1cfd8 (B1, B1b, B2 and B4; B3 passes there, fixed by 9842eba): each one
 * states what should hold and shows, in its failure message, what happens
 * instead. They change nothing in src/. On 1fc6fcc (round 5) B1, B1b, B2
 * and B3 pass; B4 is marked todo ("open until op records move to
 * IndexedDB: next round"), its check unchanged: it reports as a todo until
 * that fix lands, and passes then.
 *
 * - B1: the wallet takes any HttpResponseError below 500 for the mint's
 *   refusal (`refused()` in src/lib/viewer-wallet.ts). cashu-ts also throws
 *   HttpResponseError, with the response's own status, when a 200's body is
 *   cut off or cannot be read ("bad response", status 200). So the mint
 *   swaps, the connection drops after the headers, and the wallet reads
 *   "the mint did nothing": atMint drops the operation's record, the
 *   wallet keeps its inputs (spent at the mint), and what the mint signed
 *   (the change and the payment) is lost, with no record to take it back.
 * - B1b: the same through adopt(): the restored change of a channel is
 *   swapped in, the answer is cut off, adopt() takes it for a refusal, asks
 *   NUT-07 (spent, by that very swap), drops the proofs and returns; the
 *   channel, the only other record, is then forgotten. A1's money loss by
 *   another way.
 * - B2: a channel's change taken in by a second swap-in, after a first one
 *   that never reached the mint (the mint not answering then), is shown
 *   twice at the next load: in the balance, and as set aside (the first
 *   swap-in's record, whose inputs the second swap spent). "Take it back"
 *   returns nothing. A display error, until then.
 * - B3: A3 across two renderers (Brave). Deciding under the operation's
 *   Web Lock does not mean deciding from storage as it is: the lock is
 *   handed over before the other tab's localStorage writes reach this
 *   renderer's copy. A tab whose check lands as another tab's payment
 *   finishes still reads the finished payment's record and takes it for
 *   left behind (about 1 time in 3 here); when its copy still has the
 *   record as first written, with its room (about 1 in 30), it writes it
 *   back. "Take it back" then writes its change again, spent since. The
 *   test fixes the moment (the lock request waits for the other tab's
 *   lock, granted right after its release); the stale read is Brave's.
 * - B4: 9842eba's wait under the lock (lateWrites, 1 s) bounds how late
 *   another renderer's writes may be; it does not order them. With another
 *   page of the site writing large values to localStorage, a second "Take
 *   it back" granted the lock as the first lets it go still reads the
 *   record after the wait: it asks the mint again and writes back what the
 *   first took back and spent. Without that load the same forced handoff
 *   passes.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright-core';
import { deserializeProofs, getTokenMetadata, type Proof } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const sum = (ps: Proof[]) => ps.reduce((t, p) => t + p.amount.toNumber(), 0);
const BROWSER = process.env.PPK_BROWSER ?? '/usr/bin/brave';
const browserThere = await access(BROWSER).then(() => true, () => false);
const repo = fileURLToPath(new URL('../', import.meta.url));
const listen = (s: Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What each tab runs (B3, B4): the app's ViewerWallet over the app's localStorage store (src/web/local-store.ts). */
const ENTRY = `
import { serializeProofs } from '@cashu/cashu-ts';
import { ViewerWallet } from ${JSON.stringify(`${repo}src/lib/viewer-wallet.ts`)};
import { localStore } from ${JSON.stringify(`${repo}src/web/local-store.ts`)};
const cfg = (window as any).CFG;
const store = () => localStore('audit:proofs');
const api: any = {};
const native = window.fetch.bind(window);
let gate: Promise<void> | undefined;
let open = () => {};
window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.endsWith('/v1/restore')) api.restores = (api.restores ?? 0) + 1;
  if (gate && url.endsWith('/v1/swap')) {
    api.atMint = true;
    await gate;
  }
  // B4: the mint swaps, and its answer is lost; nor does it answer when asked (NUT-09) right after.
  if (api.lost && url.endsWith('/v1/swap')) {
    await native(input, init);
    throw new TypeError('the answer was lost');
  }
  if (api.lost && url.endsWith('/v1/restore')) throw new TypeError('the mint does not answer');
  return native(input, init);
}) as typeof fetch;
api.openWallet = async () => void (api.w = await ViewerWallet.open(cfg.mint, { store: store() }));
// Tab A: a payment (here: taking in a token, one swap, written down first), held at the mint until released.
api.startReceive = (token: string) => {
  api.atMint = false;
  gate = new Promise<void>((r) => (open = r));
  api.receiving = api.w.receive(token);
};
api.release = () => {
  gate = undefined;
  open();
  return api.receiving;
};
api.withdraw = () => api.w.withdraw();
// Tab B: a page load whose check of A's operation (Web Locks, ifAvailable) lands just as A lets the lock go.
// Modelled by waiting for the lock instead: granted right after A's release. Nothing else is changed.
api.startLoad = () => {
  const locks = navigator.locks as any;
  const request = locks.request;
  api.waiting = false;
  locks.request = function (name: string, a: any, b?: any) {
    if (typeof name === 'string' && name.startsWith('ppk-op:') && b && a?.ifAvailable) {
      api.waiting = true;
      return request.call(locks, name, b);
    }
    return request.apply(locks, arguments as any);
  };
  api.loading = ViewerWallet.open(cfg.mint, { store: store() })
    .then((v) => v.interruptedBalance)
    .finally(() => (locks.request = request));
};
api.loaded = () => api.loading;
api.records = () => Object.keys(localStorage).filter((k) => k.startsWith('audit:proofs#o:')).length;
// Tab C, later: "Take it back", then what the wallet holds.
api.takeBack = async () => {
  const v = await ViewerWallet.open(cfg.mint, { store: store() });
  const back = await v.takeBackInterrupted();
  return { back, held: serializeProofs((v as any).proofs) };
};
// B4. Tab P: a token taken in on store \`key\` and left behind (the mint swapped; its answer was lost, and it did not
// answer when asked right after): its record stays, for "Take it back".
api.leaveOne = async (key: string, token: string) => {
  const w = await ViewerWallet.open(cfg.mint, { store: localStore(key) });
  api.lost = true;
  try {
    await w.receive(token);
  } catch {
    /* recorded */
  } finally {
    api.lost = false;
  }
  return Object.keys(localStorage).filter((k) => k.startsWith(key + '#o:')).length;
};
// Tabs B and C: loaded; both show the payment as set aside.
api.load = async (key: string) => {
  api.v = await ViewerWallet.open(cfg.mint, { store: localStore(key) });
  return api.v.interruptedBalance;
};
// Tab C: "Take it back" (it waits under the lock for late writes, lateWrites, then settles), then spends all.
api.takeBackNow = () => api.v.takeBackInterrupted();
api.spendAll = () => api.v.withdraw();
// Tab B: "Take it back" too, its request for the lock landing as C lets it go (modelled as in B3: waiting for it).
api.takeBackLate = () => {
  const locks = navigator.locks as any;
  const request = locks.request;
  api.waiting = false;
  api.restores = 0;
  locks.request = function (name: string, a: any, b?: any) {
    if (typeof name === 'string' && name.startsWith('ppk-op:') && b && a?.ifAvailable) {
      api.waiting = true;
      return request.call(locks, name, b);
    }
    return request.apply(locks, arguments as any);
  };
  api.late = api.v.takeBackInterrupted().finally(() => (locks.request = request));
};
api.lateDone = async () => ({ back: await api.late, restores: api.restores });
// Tab F: another page of the site writing large values to localStorage meanwhile (\`size\` characters, two keys).
api.flood = async (ms: number, size: number) => {
  const end = performance.now() + ms;
  const v = 'y'.repeat(size);
  let n = 0;
  while (performance.now() < end) {
    localStorage.setItem('audit:big' + (n % 2), v + n);
    n++;
    await new Promise((r) => setTimeout(r, 0));
  }
  localStorage.removeItem('audit:big0');
  localStorage.removeItem('audit:big1');
  return n;
};
api.heldIn = async (key: string) => serializeProofs(((await ViewerWallet.open(cfg.mint, { store: localStore(key) })) as any).proofs);
(window as any).api = api;
(window as any).ready = true;
`;

/**
 * Swaps reach the mint and the mint answers 200, but the connection drops
 * after the headers: the body stops part-way (as undici and browsers report
 * it, a TypeError while reading). Records what the mint signed and what the
 * swaps spent.
 */
function cutSwapAnswers() {
  const native = globalThis.fetch;
  const seen = { swaps: 0, inputs: 0, signed: 0 };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!(url.startsWith(MINT) && url.endsWith('/v1/swap'))) return native(input, init);
    const req = JSON.parse(String(init?.body)) as { inputs: { amount: number }[] };
    const res = await native(input, init);
    const text = await res.text();
    if (res.status === 200) {
      seen.swaps++;
      seen.inputs += req.inputs.reduce((t, p) => t + Number(p.amount), 0);
      seen.signed += (JSON.parse(text) as { signatures: { amount: number }[] }).signatures.reduce((t, s) => t + Number(s.amount), 0);
    }
    const half = new TextEncoder().encode(text.slice(0, Math.floor(text.length / 2)));
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(half);
          c.error(new TypeError('terminated (the connection dropped)'));
        },
      }),
      { status: res.status, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
  return { seen, restore: () => void (globalThis.fetch = native) };
}

describe('audit: round 4 check (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-audit-round4-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', ohttp: false, referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'round 4' });
  });
  after(async () => {
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });
  const keyUrl = (i: number) => `${ks.url}/content/${video.contentId}/key/${i}`;

  it('B1: a payment whose answer is cut off after the mint swapped is not lost (a 200 is not a refusal)', async () => {
    const st = new Quota().store();
    const w = await ViewerWallet.open(MINT, { store: st });
    await w.topUp(200);
    const start = w.balance;

    const cut = cutSwapAnswers();
    let token: string | undefined;
    let error = '';
    try {
      token = (await w.pay(20)).token;
    } catch (e) {
      error = `${(e as Error).name}: ${(e as Error).message} (status ${(e as { status?: number }).status})`;
    } finally {
      cut.restore();
    }
    assert.equal(cut.seen.swaps, 1, 'precondition: the mint swapped');
    const fee = cut.seen.inputs - cut.seen.signed;
    const recordsLeft = [...st.m.keys()].filter((k) => k.startsWith('o:')).length;

    // What the viewer has: the next load, after "Take it back", plus the token if the payment returned one.
    const x = await ViewerWallet.open(MINT, { store: st });
    const back = await x.takeBackInterrupted();
    const held = (x as unknown as { proofs: Proof[] }).proofs;
    const states = await x.wallet.checkProofsStates(held);
    const unspent = sum(held.filter((_, i) => states[i]?.state === 'UNSPENT'));
    const spent = held.filter((_, i) => states[i]?.state === 'SPENT');
    const paid = token ? getTokenMetadata(token).amount.toNumber() : 0; // what the payment sent (with the fee to redeem it)
    assert.deepEqual(
      { lostSat: start - fee - unspent - paid, spentProofsInWallet: spent.length },
      { lostSat: 0, spentProofsInWallet: 0 },
      `the mint swapped ${cut.seen.inputs} sat of inputs for ${cut.seen.signed} sat of outputs (fee ${fee}); the answer's body was cut off after its 200. pay() threw "${error}"; records left: ${recordsLeft}; taken back at the next load: ${back}; the wallet holds ${spent.length} spent proofs (${sum(spent)} sat, shown in its balance: ${x.balance}). cashu-ts reports an unreadable 200 as HttpResponseError with status 200, which refused() (status < 500) reads as the mint's refusal: atMint drops the record and never asks the mint (NUT-09) what it signed`,
    );
  });

  it('B1b: the change of a channel swept before the page went is not lost when its swap-in answer is cut off', async () => {
    const q = new Quota();
    const ws = q.store();
    const cs = q.store();
    const w = await ViewerWallet.open(MINT, { store: ws });
    await w.topUp(64);
    const p = await ChannelPayer.load(w, cs);
    assert.equal((await p.buy(ks.url, keyUrl(0), 1, { capacity: 16, lifetime: 3600 })).res.status, 200);
    // The page goes while the sweep of the change is at the mint (as A1): the mint sweeps, the wallet never hears.
    (w as unknown as { add: (ps: Proof[]) => Promise<void> }).add = async () => {
      throw new Error('the page went');
    };
    await p.settle();
    w.pageGone();
    p.pageGone();
    const rec = JSON.parse([...cs.m.values()][0]!) as { status: string; sweep_outputs?: unknown[] };
    assert.ok(rec.status === 'closed' && rec.sweep_outputs?.length, 'precondition: the channel is stored, its sweep written down');

    // The next visit: "Close all" restores the swept change and swaps it in; that swap's answer is cut off.
    const w2 = await ViewerWallet.open(MINT, { store: ws });
    const p2 = await ChannelPayer.load(w2, cs);
    const before = w2.balance + w2.unsavedBalance;
    const cut = cutSwapAnswers();
    let settled = '';
    try {
      settled = JSON.stringify(await p2.settle());
    } catch (e) {
      settled = `threw ${(e as Error).message}`;
    } finally {
      cut.restore();
    }
    assert.equal(cut.seen.swaps, 1, 'precondition: the mint swapped the restored change in');
    const channelKept = [...cs.m.keys()].some((k) => k !== '!moved');

    // Everything the viewer can still get: the next load, "Take it back", and "Close all" again if the channel stayed.
    const w3 = await ViewerWallet.open(MINT, { store: ws });
    const p3 = await ChannelPayer.load(w3, cs);
    const back = await w3.takeBackInterrupted();
    if (channelKept) await p3.settle();
    const gained = w3.balance + w3.unsavedBalance - before;
    assert.deepEqual(
      { changeLost: cut.seen.signed - gained },
      { changeLost: 0 },
      `the mint swapped the channel's ${cut.seen.inputs} sat of change for ${cut.seen.signed} sat of fresh outputs; the answer's body was cut off after its 200. settle: ${settled}; channel kept: ${channelKept}; taken back at the next load: ${back}; back in the wallet in all: ${gained}. adopt() reads the HttpResponseError (status 200) as a refusal, asks NUT-07 (spent: by that swap), swaps nothing, drops the proofs and returns; settleNow then forgets the channel`,
    );
  });

  it('B2: a channel\'s change taken in on a retry, after a first swap-in that never reached the mint, is not also shown as set aside', async () => {
    const q = new Quota();
    const ws = q.store();
    const cs = q.store();
    const w = await ViewerWallet.open(MINT, { store: ws });
    await w.topUp(64);
    const p = await ChannelPayer.load(w, cs);
    assert.equal((await p.buy(ks.url, keyUrl(0), 1, { capacity: 16, lifetime: 3600 })).res.status, 200);
    (w as unknown as { add: (ps: Proof[]) => Promise<void> }).add = async () => {
      throw new Error('the page went');
    };
    await p.settle();
    w.pageGone();
    p.pageGone();

    // The next visit, "Close all": the sweep's outputs are restored, but the swap that takes them in never reaches
    // the mint, and the mint does not answer when asked (NUT-09) either.
    const w2 = await ViewerWallet.open(MINT, { store: ws });
    const p2 = await ChannelPayer.load(w2, cs);
    const before = w2.balance;
    const native = globalThis.fetch;
    let restores = 0;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(MINT) && url.endsWith('/v1/swap')) return Promise.reject(new TypeError('fetch failed (never sent)'));
      if (url.startsWith(MINT) && url.endsWith('/v1/restore') && restores++ > 0) return Promise.reject(new TypeError('fetch failed (the mint does not answer)'));
      return native(input, init);
    }) as typeof fetch;
    try {
      await p2.settle();
    } catch {
      /* kept for later */
    } finally {
      globalThis.fetch = native;
    }
    assert.equal([...cs.m.keys()].filter((k) => k !== '!moved').length, 1, 'precondition: the channel is kept for later (A1)');
    assert.equal([...ws.m.keys()].filter((k) => k.startsWith('o:')).length, 1, 'precondition: the first swap-in is recorded, its outcome unknown');
    // The mint answers again: "Close all" once more takes the change in.
    const r = await p2.settle();
    assert.ok(r.returned > 0, 'precondition: the change is taken in by a second swap with the same inputs');

    // The next load.
    const w3 = await ViewerWallet.open(MINT, { store: ws });
    const balance = w3.balance - before;
    const aside = w3.interruptedBalance;
    const back = await w3.takeBackInterrupted();
    const has = w3.balance - before;
    assert.deepEqual(
      { shownAtLoad: balance + aside, has },
      { shownAtLoad: has, has },
      `the second swap-in spent the same inputs, so the first cannot have happened; yet the next load shows its ${aside} sat as set aside, on top of the ${balance} sat already in the balance. "Take it back" then asks the mint (NUT-09) about outputs it never saw, and returns ${back}`,
    );
  });

  describe('B3, B4: two renderers (Brave)', { skip: !browserThere && `no browser at ${BROWSER}` }, () => {
    let browser: Browser;
    let page: Server;
    let pageUrl: string;
    let dir: string;
    before(async () => {
      dir = await mkdtemp(join(tmpdir(), 'ppk-audit-round4-page-'));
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
      await new Promise((r) => page?.close(r));
      await rm(dir, { recursive: true, force: true });
    });
    const tab = async (ctx: Awaited<ReturnType<Browser['newContext']>>): Promise<Page> => {
      const p = await ctx.newPage();
      await p.goto(pageUrl);
      await p.waitForFunction(() => (window as unknown as { ready?: boolean }).ready, null, { timeout: 30_000 });
      return p;
    };
    const call = <T>(p: Page, fn: string, ...args: unknown[]) => p.evaluate(([f, a]) => (window as any).api[f as string](...(a as unknown[])), [fn, args] as const) as Promise<T>;
    const flag = (p: Page, name: string) => p.waitForFunction((n) => (window as any).api[n] === true, name, { timeout: 15_000 });

    it('B3: a tab that loads as another tab (another renderer) finishes a payment does not take it for one left behind', { timeout: 300_000 }, async () => {
      const funder = await ViewerWallet.open(MINT);
      await funder.topUp(2000);
      const ctx = await browser.newContext();
      try {
        const [a, b, c] = [await tab(ctx), await tab(ctx), await tab(ctx)];
        await call(a, 'openWallet');
        // Each try: A takes in a token (one swap); B loads while it is at the mint, and its check of A's
        // operation is granted the lock as A lets it go. Until B writes a finished payment's record back
        // (seen in about 1 try in 30 here: only when B's copy still has the record as first written, with
        // its room), at most 250 tries.
        let tries = 0;
        let records = 0;
        let shownAside = 0;
        let takenInB = 0;
        while (tries < 250 && records === 0) {
          tries++;
          const { token } = await funder.pay(5);
          await call(a, 'startReceive', token);
          await flag(a, 'atMint');
          await call(b, 'startLoad');
          await flag(b, 'waiting');
          await call(a, 'release'); // A's payment finishes: its change stored, its record removed, then its lock let go
          shownAside = await call<number>(b, 'loaded');
          if (shownAside > 0) takenInB++;
          await sleep(150);
          records = await call<number>(c, 'records');
        }
        // A goes on paying from its change (here: all of it, redeemed by someone else); later the viewer takes back
        // what is shown as set aside.
        await funder.receive(await call<string>(a, 'withdraw'));
        await sleep(300);
        const { back, held } = await call<{ back: number; held: string[] }>(c, 'takeBack');
        const proofs = deserializeProofs(held);
        const states = await funder.wallet.checkProofsStates(proofs);
        const spent = proofs.filter((_, i) => states[i]?.state === 'SPENT');
        assert.deepEqual(
          { finishedPaymentTakenForLeftBehind: records > 0, spentProofsInWallet: spent.length },
          { finishedPaymentTakenForLeftBehind: false, spentProofsInWallet: 0 },
          `in ${takenInB} of ${tries} tries, B (another renderer) took A's finished payment for one left behind (shown set aside in B's tab); in the last it also wrote the record back (${records} record in storage; ${shownAside} sat shown set aside). B decided under the payment's lock, from the record as its localStorage copy had it: A removed the record before letting the lock go, but the lock reached B first. "Take it back" (tab C) then took back ${back} sat: the payment's change again, which A had spent: ${spent.length} spent proofs (${sum(spent)} sat) in the wallet`,
        );
      } finally {
        await ctx.close();
      }
    });

    it('B4: a second "Take it back", in another renderer, landing as the first lets the lock go, neither asks the mint again nor writes back what the first took back and spent (another page writing to storage meanwhile)', { timeout: 600_000 }, async () => {
      const funder = await ViewerWallet.open(MINT);
      await funder.topUp(800);
      let ctx = await browser.newContext();
      try {
      /** What a page loaded now reads (a new tab's copy is the browser's). */
      const fresh = async (key: string) => {
        const d = await tab(ctx);
        try {
          return deserializeProofs(await call<string[]>(d, 'heldIn', key));
        } finally {
          await d.close();
        }
      };
        // Each try on a store of its own. Until the second take-back acts on what it read, at most 15 tries.
        let tries = 0;
        let late = { back: 0, restores: 0 };
        let first = 0;
        let spent: Proof[] = [];
        let held: Proof[] = [];
        while (tries < 15 && late.back === 0) {
          tries++;
          // (New tabs each time: the browser keeps about 2 GB of the writes below for the tabs that hear of them.)
          await ctx.close();
          ctx = await browser.newContext();
          const [p, b, c, f] = [await tab(ctx), await tab(ctx), await tab(ctx), await tab(ctx)];
          const key = `audit:b4-${tries}`;
          const { token } = await funder.pay(30);
          assert.equal(await call<number>(p, 'leaveOne', key, token), 1, 'precondition: one operation left behind');
          for (const t of [b, c]) await t.waitForFunction((k) => Object.keys(localStorage).some((x) => x.startsWith(k + '#o:')), key, { timeout: 30_000 }); // its record has reached B's and C's copies
          assert.ok((await call<number>(b, 'load', key)) > 0 && (await call<number>(c, 'load', key)) > 0, 'precondition: both tabs show it set aside');
          // Another page of the site writes large values meanwhile (as in the measurements: 3 MB each).
          const flooding = call<number>(f, 'flood', 4000, 1_500_000);
          await sleep(300);
          const firstBack = call<number>(c, 'takeBackNow'); // C holds the lock, waits lateWrites (1 s), settles
          await sleep(150);
          await call(b, 'takeBackLate'); // B's take-back, granted the lock as C lets it go
          await flag(b, 'waiting');
          first = await firstBack;
          await funder.receive(await call<string>(c, 'spendAll')); // C goes on to spend what it took back
          late = await call<{ back: number; restores: number }>(b, 'lateDone');
          await flooding;
          await sleep(1500);
          held = await fresh(key);
          const states = held.length ? await funder.wallet.checkProofsStates(held) : [];
          spent = held.filter((_, i) => states[i]?.state === 'SPENT');
        }
        assert.deepEqual(
          { secondTakeBackActed: late.back > 0, restoresBySecond: late.restores, spentProofsInStorage: spent.length },
          { secondTakeBackActed: false, restoresBySecond: 0, spentProofsInStorage: 0 },
          `try ${tries}: C took back ${first} sat and spent it; B, granted the lock as C let it go, waited 1 s (lateWrites) and still read the record from its copy of storage: it asked the mint again (${late.restores} restore) and took back ${late.back} sat more, writing back ${spent.length} proofs C had spent (${sum(spent)} sat; a page loaded now holds ${held.length}). The wait bounds how late another renderer's writes may be; with another page writing large values, they were later than 1 s`,
        );
      } finally {
        await ctx.close();
      }
    });
  });
});
