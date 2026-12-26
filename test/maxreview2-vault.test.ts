/**
 * Review of the fixes in 4503fd2 (MAXREVIEW2.md): the wallet on its own origin (src/web/vault/vault.ts) keeps what it
 * gives until the site says that it has it (src/web/vault-client.ts). Both run here as they are, in a stand-in for the
 * browser's windows. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { takeFromVault } from '../src/web/vault-client.ts';
import { mintProxy } from './maxreview-lib.ts';
import { bodyOf, listen, noMint, sleep, until } from './reviewret-lib.ts';

/** As much of an element as the vault's page uses. */
class El {
  attrs: Record<string, string> = {};
  kids: (El | string)[] = [];
  on: Record<string, () => void> = {};
  className = '';
  value = '';
  disabled = false;
  constructor(readonly tag: string) {}
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
  addEventListener(k: string, f: () => void) {
    this.on[k] = f;
  }
  append(...c: (El | string)[]) {
    this.kids.push(...c);
  }
  prepend(...c: (El | string)[]) {
    this.kids.unshift(...c);
  }
  replaceChildren(...c: (El | string)[]) {
    this.kids = c;
  }
  find(id: string): El | undefined {
    if (this.attrs.id === id) return this;
    for (const k of this.kids) {
      const x = k instanceof El ? k.find(id) : undefined;
      if (x) return x;
    }
    return undefined;
  }
  get text(): string {
    return this.kids.map((k) => (typeof k === 'string' ? k : k.text)).join('');
  }
}

describe('money that the wallet gives a site', { skip: noMint, timeout: 60_000 }, () => {
  it('is not gone when the mint’s rate limit turns the site’s request away once', async (t) => {
    const behind = await mintProxy();
    t.after(behind.close);
    let limit: (path: string) => boolean = () => false;
    const mint = await listen(async (req, res) => {
      const body = await bodyOf(req);
      if (limit(req.url ?? '')) return void res.writeHead(429, { 'Content-Type': 'application/json' }).end('{"detail":"Rate limit exceeded."}');
      const r = await fetch(behind.url + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body: new Uint8Array(body) }) });
      res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text());
    });
    t.after(mint.close);
    const VAULT = 'http://vault.test';
    const SITE = 'http://site.test';
    // Two windows: what one posts, the other's listeners get, with the sender's origin.
    type Listener = (e: { source: unknown; origin: string; data: unknown }) => void;
    const listeners = { vault: new Set<Listener>(), site: new Set<Listener>() };
    let loading: 'vault' | 'site' = 'vault';
    const siteWindow = { postMessage: (data: unknown, to: string) => void queueMicrotask(() => (to === '*' || to === SITE) && [...listeners.site].forEach((f) => f({ source: vaultWindow, origin: VAULT, data }))) };
    const vaultWindow = { closed: false, postMessage: (data: unknown, to: string) => void queueMicrotask(() => to === VAULT && [...listeners.vault].forEach((f) => f({ source: siteWindow, origin: SITE, data }))) };
    const app = new El('div');
    const kept = new Map<string, string>();
    const real = globalThis.fetch;
    const g = globalThis as unknown as Record<string, unknown>;
    const put = (k: string, v: unknown) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
    put('Node', El);
    put('document', { createElement: (tag: string) => new El(tag), getElementById: (id: string) => (id === 'app' ? app : app.find(id)) });
    put('location', { hash: '#popup', origin: VAULT, href: `${VAULT}/#popup` });
    put('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k), key: (i: number) => [...kept.keys()][i] ?? null, get length() { return kept.size; } });
    put('window', {
      opener: siteWindow, focus: () => undefined, close: () => (vaultWindow.closed = true),
      open: () => (setTimeout(() => siteWindow.postMessage({ type: 'ppk-vault-ready' }, '*'), 10), vaultWindow),
      addEventListener: (k: string, f: Listener) => void (k === 'message' && listeners[loading].add(f)),
      removeEventListener: (k: string, f: Listener) => void listeners.site.delete(f),
    });
    g.fetch = ((u: Parameters<typeof fetch>[0], o?: RequestInit) => (u === 'config.json' ? Promise.resolve(new Response(JSON.stringify({ mint: mint.url }))) : real(u, o))) as typeof fetch;
    t.after(async () => {
      await sleep(500); // (the page closes its window a moment later)
      g.fetch = real;
      for (const k of ['Node', 'document', 'location', 'localStorage', 'window']) delete g[k];
    });
    await import('../src/web/vault/vault.ts');
    loading = 'site';
    const holds = () => Number(/^(\d+)/.exec(app.find('vault-balance')!.text)![1]);
    app.find('vault-topup')!.on.click!();
    assert.ok(await until(() => holds() === 100), 'control: the wallet has 100 sat');
    const pocket = await ViewerWallet.open(mint.url);
    /** What the site's page does (src/web/tube/app.ts, "Top up" with a wallet), and what it then holds. */
    const topUp = async (amount: number) => {
      vaultWindow.closed = false;
      const before = holds();
      const answer = takeFromVault(VAULT, { amount, purpose: 'videos' }, pocket).then((n) => `received ${n}`, (e: Error) => e.message);
      assert.ok(await until(() => !!app.find('allow-once')), 'control: the viewer is asked');
      app.find('allow-once')!.on.click!();
      assert.ok(await until(() => holds() < before), 'control: the wallet pays');
      return answer;
    };
    const well = await topUp(20);
    assert.ok(pocket.balance >= 19, `control: with the mint there (${well})`);
    const had = holds() + pocket.balance;
    // The mint's rate limit turns the site's request away, once, right after the wallet's own.
    let swaps = 0;
    limit = (path) => path.startsWith('/v1/swap') && ++swaps === 2;
    const failed = await topUp(50);
    limit = () => false;
    // Longer than the wallet waits for the site's word (5 s), and a second visit of the page would find nothing either.
    await until(() => holds() + pocket.balance >= had - 3, 9_000);
    const kept2 = [...kept.keys()].filter((k) => k.includes('given:')).length;
    t.diagnostic(`the site says "${failed}"; the wallet says "${app.find('vault-note')?.text}", holds ${holds()} and keeps ${kept2} tokens given; the site holds ${pocket.balance} and ${pocket.interruptedBalance} set aside; before: ${had} together`);
    vaultWindow.closed = true;
    assert.ok(holds() + pocket.balance + pocket.interruptedBalance >= had - 3, 'the site said "got it" before its own wallet had it, so neither keeps the token (unspent at the mint)');
  });
});
