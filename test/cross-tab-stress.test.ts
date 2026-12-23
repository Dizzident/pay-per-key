/**
 * Audit 2026-12-22, R1 (docs/AUDIT-2026-12-22.md, "Re-audit of the fixes"):
 * tabs that write the shared stores at the same moment must not erase each
 * other's changes. The fix gives each proof, each Lightning payment in
 * flight and each channel a localStorage key of its own
 * (src/web/local-store.ts), so a tab writes only the keys of what it changed.
 *
 * Many rounds, two ways:
 *
 * - In Node, localStorage as Chromium has it: each tab (renderer process)
 *   reads and writes its own copy, and another tab's write reaches that copy
 *   only later, as a message. Here the messages wait in each tab's inbox and
 *   are delivered at random points, so tabs read, decide and write on stale
 *   copies, in every order. The same rounds with the store of before (one
 *   entry, read, merged and written at once) lose writes: the model shows the
 *   race it is meant to show.
 * - In Brave: rounds of tabs closed together (each giving its channel away at
 *   pagehide), and of payments in several tabs answered together.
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
import { deserializeProofs, serializeProofs, type Proof } from '@cashu/cashu-ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const BROWSER = process.env.PPK_BROWSER ?? '/usr/bin/brave';
const browserThere = await access(BROWSER).then(() => true, () => false);
const repo = fileURLToPath(new URL('../', import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** mulberry32: the rounds are the same every run. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------ localStorage as Chromium has it

type Msg = [key: string, value: string | null];

/** The browser's copy (what a page loaded now would read, and what the disk gets), and a copy per tab. */
class Origin {
  readonly shared = new Map<string, string>();
  readonly tabs: Tab[] = [];
  /** A new tab: its copy is what the browser holds now. */
  tab(): Tab {
    const t = new Tab(this);
    this.tabs.push(t);
    return t;
  }
  /** Every message delivered: every tab's copy is the browser's. */
  settle() {
    for (const t of this.tabs) t.deliver(Infinity);
  }
}

class Tab {
  readonly copy: Map<string, string>;
  readonly inbox: Msg[] = [];
  constructor(private readonly origin: Origin) {
    this.copy = new Map(origin.shared);
  }
  get(k: string) {
    return this.copy.get(k) ?? null;
  }
  /** Written to this tab's copy and the browser's at once; to the other tabs' copies later (their inboxes, in order). */
  write(k: string, v: string | null) {
    for (const m of [this.copy, this.origin.shared]) v === null ? m.delete(k) : m.set(k, v);
    for (const t of this.origin.tabs) if (t !== this) t.inbox.push([k, v]);
  }
  /** Take the first `n` messages waiting (between two of this tab's tasks). */
  deliver(n: number) {
    for (const [k, v] of this.inbox.splice(0, n)) v === null ? this.copy.delete(k) : this.copy.set(k, v);
  }
  /** The app's store (src/web/local-store.ts), over this tab's copy. */
  store(key: string): ProofStore {
    const prefix = `${key}#`;
    return {
      load: async () => this.get(key),
      save: async (d) => this.write(key, d || null),
      entries: {
        all: () => new Map([...this.copy].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v])),
        get: (id) => this.get(prefix + id),
        set: (id, d) => this.write(prefix + id, d),
        remove: (id) => this.write(prefix + id, null),
      },
    };
  }
  /** The store of before R1's fix: one entry, read, merged and written at once. */
  single(key: string): ProofStore {
    return { load: async () => this.get(key), save: async (d) => this.write(key, d || null), read: () => this.get(key) };
  }
}

type Kind = 'entries' | 'single';
const storeOf = (t: Tab, kind: Kind, key: string) => (kind === 'entries' ? t.store(key) : t.single(key));
/** Everything stored under `key` in the browser's copy, as a list (the single entry and every item's entry). */
function storedList(o: Origin, key: string): unknown[] {
  const single = o.shared.get(key);
  const items = [...o.shared].filter(([k]) => k.startsWith(`${key}#`)).map(([, v]) => JSON.parse(v) as unknown);
  return [...(single ? (JSON.parse(single) as unknown[]) : []), ...items];
}

/** A channel record as ChannelPayer stores it (no money behind it: these rounds only write and forget). */
function fakeChannel(id: string, scope: string) {
  return {
    channel_id: id,
    sender_secret_key: '11'.repeat(32),
    keyServer: 'http://127.0.0.1:1',
    scope,
    state: 'open',
    status: 'open',
    balance: 3,
    used: 3,
    signature: 'sig',
    params: { capacity: 16, expiry_timestamp: Math.floor(Date.now() / 1000) + 3600, unit: 'sat', keyset_id: '00', funding_token_amount: 17 },
  };
}

describe('R1, many rounds: tabs on stale copies of localStorage (Chromium, modelled)', () => {
  /**
   * One round of channels: `tabs` tabs, each with a viewing (one channel of its own), all loaded with every channel.
   * In a random order, on stale copies: each tab's viewing ends with a give-away (its channel forgotten, or kept for
   * the check), a tab may turn "Check later" off meanwhile, and tabs read their leftovers. Returns what went wrong.
   */
  async function channelRound(kind: Kind, seed: number, tabs = 3): Promise<string[]> {
    const r = rng(seed);
    const o = new Origin();
    const key = 'tube-channels:m';
    const ids = Array.from({ length: tabs }, (_, i) => `${seed.toString(16)}${i}`.padStart(64, '0'));
    const untouched = `${seed.toString(16)}ff`.padStart(64, '0'); // a viewing left earlier (no tab's)
    o.shared.set(key, JSON.stringify([...ids.map((id, i) => fakeChannel(id, `v${i}`)), fakeChannel(untouched, 'old')]));
    // The tabs open together: each loads on a copy that may not have the others' first writes yet (moving the channels
    // of before into entries, say).
    const ts = Array.from({ length: tabs }, () => o.tab());
    const payers: ChannelPayer[] = [];
    for (const t of ts) {
      t.deliver(Math.floor(r() * (t.inbox.length + 1)));
      payers.push(await ChannelPayer.load(null as never, storeOf(t, kind, key)));
    }
    o.settle();
    const keep = ids.map(() => r() < 0.5);
    const offAt = r() < 0.3 ? Math.floor(r() * tabs) : -1; // "Check later" turned off in a tab, at some step
    let off = false;
    const order = [...ids.keys()].sort(() => r() - 0.5);
    for (let step = 0; step < order.length; step++) {
      for (const t of ts) t.deliver(Math.floor(r() * (t.inbox.length + 1)));
      const i = order[step]!;
      // The tab closes: GiveAway.fire. Keep: the setting as this tab reads it, which may not show yet that it went off.
      payers[i]!.giveUp(ids[i]!, keep[i] && !(off && r() < 0.5));
      if (step === offAt) {
        off = true;
        await payers[(i + 1) % tabs]!.forgetGiven(); // in another tab, the viewer turns "Check later" off
      }
      void payers[(i + 2) % tabs]!.leftOver;
    }
    o.settle();
    // The setting's second pass a moment later (app.ts forgetKept), as at each tick of the scheduler while it is off.
    if (off) await payers[0]!.forgetGiven();
    const stored = storedList(o, key) as { channel_id: string; state: string }[];
    const state = (id: string) => stored.filter((c) => c.channel_id === id).map((c) => c.state);
    const wrong: string[] = [];
    for (let i = 0; i < tabs; i++) {
      // Kept for the check, unless "Check later" went off: then nothing is kept, whatever a closing tab read.
      const want = keep[i] && !off ? ['given'] : [];
      if (JSON.stringify(state(ids[i]!)) !== JSON.stringify(want)) wrong.push(`tab ${i}'s channel stored as ${JSON.stringify(state(ids[i]!))}, not ${JSON.stringify(want)}`);
    }
    if (JSON.stringify(state(untouched)) !== '["open"]') wrong.push(`the earlier viewing's channel stored as ${JSON.stringify(state(untouched))}`);
    // A tab still open (the round's survivor, say) counts as left over only what is stored as left over.
    const left = payers.map((p) => p.leftOver);
    if (kind === 'entries' && left.some((x) => x !== 13)) wrong.push(`leftovers counted ${left.join(', ')}, not 13 (the earlier viewing's)`);
    return wrong;
  }

  it('channels: 300 rounds of give-aways (and "Check later" turned off) on stale copies lose nothing and bring nothing back', async () => {
    const wrong: string[] = [];
    for (let seed = 1; seed <= 300; seed++) for (const w of await channelRound('entries', seed, 2 + (seed % 3))) wrong.push(`round ${seed}: ${w}`);
    assert.deepEqual(wrong, []);
  });

  it('control: the same rounds with one entry for all channels (the store of before) do lose writes', async () => {
    let lost = 0;
    for (let seed = 1; seed <= 300; seed++) if ((await channelRound('single', seed, 2 + (seed % 3))).length) lost++;
    console.log(`    (rounds that went wrong with one entry: ${lost} of 300)`);
    assert.ok(lost > 30, `the model shows the race: ${lost} of 300 rounds went wrong with one entry`);
  });

  describe('the wallet (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
    /**
     * Rounds of payments in `tabs` tabs on stale copies, each tab paying 1 sat from its own proofs (a swap at the mint
     * each), and a tab loaded later paying from proofs other tabs hold too. Then: every proof a tab holds is stored,
     * nothing else is, and nothing stored is spent.
     */
    async function walletRounds(kind: Kind, seed: number, rounds: number, tabs = 3) {
      const r = rng(seed);
      const o = new Origin();
      const key = 'tube-wallet:m';
      const funder = await ViewerWallet.open(MINT);
      await funder.topUp(40 * tabs + 40);
      const ts = Array.from({ length: tabs }, () => o.tab());
      const ws = await Promise.all(ts.map((t) => ViewerWallet.open(MINT, { store: storeOf(t, kind, key) })));
      for (const w of ws) await w.add(funder.wallet.decodeToken((await funder.pay(32)).token).proofs);
      o.settle();
      // A tab opened later: it holds what the others hold, and spends some of it.
      const lateTab = o.tab();
      const late = await ViewerWallet.open(MINT, { store: storeOf(lateTab, kind, key) });
      ts.push(lateTab);
      ws.push(late);
      let refused = 0;
      for (let round = 0; round < rounds; round++) {
        const order = [...ws.keys()].filter((i) => i < tabs || r() < 0.3).sort(() => r() - 0.5);
        for (const i of order) {
          for (const t of ts) t.deliver(Math.floor(r() * (t.inbox.length + 1)));
          // A proof another tab has spent, its removal not seen yet here: the mint refuses it, as it would.
          await ws[i]!.pay(1).catch(() => refused++);
        }
      }
      o.settle();
      for (const w of ws) await w.add([]); // each tab's next change: it takes the others' removals
      const held = new Map<string, Proof>();
      for (const w of ws) for (const p of (w as unknown as { proofs: Proof[] }).proofs) held.set(p.secret, p);
      const items = new Map([...o.shared].filter(([k]) => k.startsWith(`${key}#`)).map(([k, v]) => [k.slice(key.length + 1), v]));
      const single = o.shared.get(key) ?? null;
      const next = await ViewerWallet.open(MINT, { store: { load: async () => single, save: async () => undefined, entries: { all: () => new Map(items), get: (id) => items.get(id) ?? null, set: () => undefined, remove: () => undefined } } });
      const stored = (next as unknown as { proofs: Proof[] }).proofs;
      const storedSecrets = new Set(stored.map((p) => p.secret));
      const states = await next.wallet.checkProofsStates(stored);
      return {
        lostFromStorage: [...held.values()].filter((p) => !storedSecrets.has(p.secret)).length,
        storedNotHeld: stored.filter((p) => !held.has(p.secret)).length,
        spentInStorage: stored.filter((_, i) => states[i]?.state === 'SPENT').length,
        refused,
      };
    }

    it('wallet: 8 rounds of payments in 4 tabs on stale copies: every tab’s change stored, nothing spent brought back', async () => {
      const got = await walletRounds('entries', 7, 8);
      console.log(`    (payments the mint refused, a proof another tab had spent: ${got.refused})`);
      assert.deepEqual({ ...got, refused: 0 }, { lostFromStorage: 0, storedNotHeld: 0, spentInStorage: 0, refused: 0 });
    });

    it('control: the same rounds with one entry for all proofs (the store of before) lose change or bring spent proofs back', async () => {
      const got = await walletRounds('single', 7, 8);
      console.log(`    (with one entry: ${JSON.stringify(got)})`);
      assert.ok(got.lostFromStorage + got.spentInStorage > 0, `the model shows the race: ${JSON.stringify(got)}`);
    });
  });
});

// ------------------------------------------------------------------ Brave

/** What each tab runs: the app's own classes over the app's own store. */
const ENTRY = `
import { deserializeProofs, serializeProofs } from '@cashu/cashu-ts';
import { ViewerWallet } from ${JSON.stringify(`${repo}src/lib/viewer-wallet.ts`)};
import { ChannelPayer } from ${JSON.stringify(`${repo}src/lib/channel-payer.ts`)};
import { localStore } from ${JSON.stringify(`${repo}src/web/local-store.ts`)};
const cfg = (window as any).CFG;
const api: any = {};
api.openWallet = async () => void (api.w = await ViewerWallet.open(cfg.mint, { store: localStore('stress:proofs') }));
api.add = (proofs: string[]) => api.w.add(deserializeProofs(proofs));
api.pay = async (n: number) => (await api.w.pay(n)).token.length;
api.touch = () => api.w.add([]);
api.held = () => serializeProofs(api.w.proofs);
// A viewing in this tab whose channel is given away at pagehide (GiveAway.fire: forgotten, or kept for the check).
api.watch = async (id: string, keep: boolean) => {
  api.payer = await ChannelPayer.load(null as never, localStore('stress:channels'));
  addEventListener('pagehide', () => api.payer.giveUp(id, keep));
  return api.payer.list().length;
};
(window as any).api = api;
(window as any).ready = true;
`;

/** Everything stored under `key` in a tab's localStorage, read here (not by the app's code). */
const storedUnder = (p: Page, key: string) =>
  p.evaluate((k) => {
    const items: [string, string][] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const x = localStorage.key(i)!;
      if (x.startsWith(`${k}#`)) items.push([x.slice(k.length + 1), localStorage.getItem(x)!]);
    }
    return { single: localStorage.getItem(k), items };
  }, key);

describe('R1, many rounds in Brave (the app’s store)', { skip: (!browserThere && `no browser at ${BROWSER}`) || (!mintUp && `no mint at ${MINT}`) }, () => {
  let browser: Browser;
  let page: Server;
  let pageUrl: string;
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ppk-stress-page-'));
    await writeFile(join(dir, 'entry.ts'), ENTRY);
    await build({ entryPoints: [join(dir, 'entry.ts')], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: join(dir, 'app.js'), nodePaths: [join(repo, 'node_modules')], logLevel: 'warning' });
    const bundle = await readFile(join(dir, 'app.js'));
    page = createServer((req, res) => {
      if (req.url === '/app.js') return void res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(bundle);
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><script>window.CFG=${JSON.stringify({ mint: MINT })}</script><script type="module" src="/app.js"></script>`);
    });
    pageUrl = await new Promise<string>((r) => page.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(page.address() as { port: number }).port}`)));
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

  it('channels: 12 rounds of three tabs closed together, each giving its channel away: nothing comes back, nothing else is lost', async () => {
    const r = rng(5);
    const wrong: string[] = [];
    const ctx = await browser.newContext();
    try {
      const c = await tab(ctx);
      for (let round = 0; round < 12; round++) {
        const ids = [0, 1, 2].map((i) => `${round.toString(16)}a${i}`.padStart(64, '0'));
        const other = `${round.toString(16)}bb`.padStart(64, '0'); // a viewing left earlier
        const keep = ids.map(() => r() < 0.5);
        // The channels as an earlier version kept them (one entry): the tabs move them into entries as they load.
        await c.evaluate((d) => localStorage.setItem('stress:channels', d), JSON.stringify([...ids.map((id, i) => fakeChannel(id, `v${i}`)), fakeChannel(other, 'old')]));
        const ts: Page[] = [];
        for (let i = 0; i < 3; i++) {
          const p = await tab(ctx);
          await call(p, 'watch', ids[i], keep[i]);
          ts.push(p);
        }
        await Promise.all(ts.map((p) => p.close({ runBeforeUnload: false })));
        await sleep(300);
        const saved = await storedUnder(c, 'stress:channels');
        const stored = [...(JSON.parse(saved.single ?? '[]') as unknown[]), ...saved.items.map(([, d]) => JSON.parse(d) as unknown)] as { channel_id: string; state: string }[];
        const state = (id: string) => stored.filter((x) => x.channel_id === id).map((x) => x.state);
        ids.forEach((id, i) => {
          const want = keep[i] ? ['given'] : [];
          if (JSON.stringify(state(id)) !== JSON.stringify(want)) wrong.push(`round ${round}: tab ${i}'s channel stored as ${JSON.stringify(state(id))}, not ${JSON.stringify(want)}`);
        });
        if (JSON.stringify(state(other)) !== '["open"]') wrong.push(`round ${round}: the earlier viewing's channel stored as ${JSON.stringify(state(other))}`);
        await c.evaluate(() => localStorage.clear());
      }
    } finally {
      await ctx.close();
    }
    assert.deepEqual(wrong, []);
  });

  it('wallet: 6 rounds of payments in three tabs answered together: every tab’s change stored, nothing spent brought back', async () => {
    const funder = await ViewerWallet.open(MINT);
    await funder.topUp(150);
    const ctx = await browser.newContext();
    try {
      const ts = [await tab(ctx), await tab(ctx), await tab(ctx)];
      const c = await tab(ctx);
      for (const p of ts) await call(p, 'openWallet');
      for (const p of ts) {
        await call(p, 'add', serializeProofs(funder.wallet.decodeToken((await funder.pay(32)).token).proofs));
        await sleep(50);
      }
      // Each round: one payment per tab, the swaps' answers held and released together (when all have come, or 400 ms
      // after the first: a payment covered by a proof of its exact amount needs no swap).
      let batch: { n: number; release: () => void; done: Promise<void> } | undefined;
      await ctx.route('**/v1/swap', async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        const response = await route.fetch();
        const body = await response.body();
        if (!batch) {
          let release!: () => void;
          const done = new Promise<void>((res) => (release = res));
          batch = { n: 0, release, done };
          setTimeout(release, 400);
        }
        const b = batch;
        if (++b.n === ts.length) b.release();
        await b.done;
        if (batch === b) batch = undefined;
        await route.fulfill({ response, body });
      });
      for (let round = 0; round < 6; round++) await Promise.all(ts.map((p) => call(p, 'pay', 1)));
      await ctx.unroute('**/v1/swap');
      await sleep(200);
      for (const p of ts) {
        await call(p, 'touch');
        await sleep(50);
      }
      const held = deserializeProofs((await Promise.all(ts.map((p) => call<string[]>(p, 'held')))).flat());
      const saved = await storedUnder(c, 'stress:proofs');
      const items = new Map(saved.items);
      const next = await ViewerWallet.open(MINT, { store: { load: async () => saved.single, save: async () => undefined, entries: { all: () => new Map(items), get: (id) => items.get(id) ?? null, set: () => undefined, remove: () => undefined } } });
      const stored = (next as unknown as { proofs: Proof[] }).proofs;
      const storedSecrets = new Set(stored.map((p) => p.secret));
      const heldSecrets = new Set(held.map((p) => p.secret));
      const states = await next.wallet.checkProofsStates(stored);
      assert.deepEqual(
        {
          lostFromStorage: held.filter((p) => !storedSecrets.has(p.secret)).length,
          storedNotHeld: stored.filter((p) => !heldSecrets.has(p.secret)).length,
          spentInStorage: stored.filter((_, i) => states[i]?.state === 'SPENT').length,
        },
        { lostFromStorage: 0, storedNotHeld: 0, spentInStorage: 0 },
      );
    } finally {
      await ctx.close();
    }
  });
});
