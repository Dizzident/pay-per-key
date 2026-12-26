/**
 * Adversarial review of 5938476..HEAD (MAXREVIEW.md): the wallet on its own origin (src/web/vault/vault.ts, `decide`
 * changed by 97a8d5c) and the site that asks it for money (src/web/vault-client.ts). Both run here as they are, in a
 * stand-in for the browser's windows. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { vaultRequest } from '../src/web/vault-client.ts';
import { MINT, noMint, sleep, until } from './reviewret-lib.ts';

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

describe('money that the viewer hands from the wallet to a site', { skip: noMint, timeout: 60_000 }, () => {
  it('is not gone when the site has stopped waiting (after three minutes) as the viewer says yes', async (t) => {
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
    g.fetch = ((u: Parameters<typeof fetch>[0], o?: RequestInit) => (u === 'config.json' ? Promise.resolve(new Response(JSON.stringify({ mint: MINT }))) : real(u, o))) as typeof fetch;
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
    const pocket = await ViewerWallet.open(MINT);
    const ask = async (amount: number, waitMs: number, decideAfterMs: number) => {
      vaultWindow.closed = false;
      const answer = vaultRequest(VAULT, { type: 'allowance', amount, purpose: 'videos' }, waitMs);
      assert.ok(await until(() => !!app.find('allow-once')), 'control: the viewer is asked');
      await sleep(decideAfterMs);
      const before = holds();
      if (!app.find('allow-once')) return `asked no more; the site: ${JSON.stringify(await answer)}`;
      app.find('allow-once')!.on.click!();
      assert.ok(await until(() => holds() < before), 'the wallet pays');
      await sleep(300);
      const r = await answer;
      if (r.ok && r.token) await pocket.receive(r.token);
      return r.ok ? 'the site has it' : `the site: "${r.error}"`;
    };
    // (The wait is 180 s in the app: the default of `vaultRequest`.)
    const inTime = await ask(20, 180_000, 50);
    assert.ok(pocket.balance >= 19, `control: a viewer who decides in time (${inTime})`);
    const had = holds() + pocket.balance;
    const late = await ask(50, 400, 600);
    t.diagnostic(`a viewer who decides after the wait: the wallet says "${app.find('vault-note')?.text}" and holds ${holds()}; ${late}; its pocket holds ${pocket.balance}`);
    // The site's tab is closed while the viewer decides: nobody is told, and nobody confirms.
    vaultWindow.closed = false;
    const abandoned = vaultRequest(VAULT, { type: 'allowance', amount: 30, purpose: 'videos' });
    assert.ok(await until(() => !!app.find('allow-once')), 'control: the viewer is asked');
    listeners.site.clear();
    const left = holds();
    app.find('allow-once')!.on.click!();
    assert.ok(await until(() => holds() < left), 'control: the wallet pays');
    assert.ok(await until(() => holds() >= left - 3, 10_000), `and has it back, but for the mint's fees (${left}, now ${holds()}; ${app.find('vault-note')?.text})`);
    vaultWindow.closed = true;
    await abandoned; // (its timers end)
    const lost = had - holds() - pocket.balance;
    assert.ok(lost <= 2, `${lost} sat are in neither: the token was posted to a page that no longer listens, and nothing keeps a copy`);
  });
});
