/**
 * "Search the whole index" on the Network & wallet page: the browser's parts
 * of full-search.ts put together (IndexedDB, the search worker, the wallet,
 * the Nostr pool, the routes to search nodes), and its settings: what it
 * costs, whose index it is, what it reveals and to whom, before anything is
 * downloaded or paid.
 */
import { directFetch } from '../../lib/ohttp.ts';
import type { ViewerWallet } from '../../lib/viewer-wallet.ts';
import { REVEALS, formatBytes } from '../../tube/dsearch/client.ts';
import type { RelayPool } from '../../tube/nostr.ts';
import { ohttpMode, type NetworkPrivacy } from '../network-privacy.ts';
import type { DiscoverContext } from './discover-ui.ts';
import { FullSearch, type IndexSource } from './full-search.ts';
import { BrowserIndexStore } from './index-store.ts';
import { workerEngine } from './search-engine.ts';
import { SearchRoutes } from './search-routes.ts';
import { webHash } from './web-hash.ts';

const KEY = 'tube:fullSearch';
const LOCK = 'ppk-full-search';

export interface FullSearchContext {
  h: DiscoverContext['h'];
  source?: IndexSource;
  privacy: NetworkPrivacy;
  pool: () => RelayPool;
  wallet: (mint: string) => ViewerWallet | undefined;
  during: <T>(fn: () => Promise<T>) => Promise<T>;
  /** The wallet's balance may have changed. */
  paid: () => void;
}

/** One swap's fee at this wallet's mint, for up to 8 proofs. */
function swapFee(w: ViewerWallet): number {
  try {
    return w.wallet.getFeesForKeyset(8, w.wallet.keysetId).toNumber();
  } catch {
    return 1;
  }
}

export function fullSearchUi(ctx: FullSearchContext): { full: FullSearch; panel: () => HTMLElement } {
  const { h, privacy } = ctx;
  const store = new BrowserIndexStore();
  // For every viewer, now, whatever the setting (search-engine.ts says why).
  const script = fetch(new URL('./fullsearch-worker.js', import.meta.url)).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`the search worker's script could not be loaded (${r.status})`))));
  script.catch(() => undefined);
  const relay = privacy.config && { url: privacy.config.relay, pubkey: privacy.config.operator?.[0] ?? '', family: privacy.config.operator ?? [] };
  const mode = ohttpMode();
  const draws = new Set<() => void>();
  const full: FullSearch = new FullSearch({
    source: ctx.source,
    setting: {
      get on() {
        return localStorage.getItem(KEY) === '1';
      },
      set on(v: boolean) {
        if (v) localStorage.setItem(KEY, '1');
        else localStorage.removeItem(KEY);
      },
    },
    query: (f) => ctx.pool().query(f),
    routes: new SearchRoutes({ mode, relay, direct: directFetch }),
    wallet: (mint, unit) => {
      const w = ctx.wallet(mint);
      return w && w.unit === unit ? { mintUrl: w.mintUrl, unit: w.unit, pay: (n) => w.pay(n), get balance() { return w.balance; }, fee: () => swapFee(w) } : undefined;
    },
    store,
    engine: workerEngine(script),
    hash: webHash,
    during: ctx.during,
    lock: async (fn) => {
      if (!navigator.locks) return { done: await fn() };
      return navigator.locks.request(LOCK, { ifAvailable: true }, async (l) => (l ? { done: await fn() } : undefined));
    },
    changed: () => (ctx.paid(), draws.forEach((d) => d())),
  });
  // Turned off, or deleted, in another tab: here too.
  addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    void store.refresh().then(() => (e.newValue === '1' ? full.start() : full.turn(false)));
  });

  const button = (id: string, label: string, onclick: () => void, secondary = false) => h('button', { id, onclick, ...(secondary && { class: 'secondary' }) }, label);

  function panel(): HTMLElement {
    const box = h('section', { id: 'full-search' });
    const draw = () => {
      if (!box.isConnected && drawn) return void draws.delete(draw);
      const s = full.source;
      const held = full.ready;
      const o = full.offer;
      const p = full.progress;
      const kept = full.kept;
      const whose = s ? `${s.by} (key ${s.publisher.slice(0, 12)}…)` : '';
      const docs = (r: NonNullable<typeof held>) => Number(r.event.tags.find((t) => t[0] === 'docs')?.[1] ?? 0).toLocaleString('en');
      const on = h('input', { type: 'checkbox', id: 'full-search-on', checked: full.on, disabled: !s && !full.on }) as HTMLInputElement;
      on.onchange = () => void full.turn(on.checked);
      const seen = full.exposed
        ? 'Network privacy is off, so the search node also sees your address.'
        : 'The network-privacy relay, which knows your address, sees which search node you ask, when, and how much comes back: that you downloaded an index of this size, or an update.';
      const parts: (HTMLElement | null)[] = [
        h('h2', {}, 'Search the whole index'),
        h(
          'label',
          { class: 'radio' },
          on,
          ' Download the whole search index, and search it on this device ',
          h(
            'span',
            { class: 'muted small' },
            s
              ? '(off unless you turn it on. Without it, a search covers the listings this browser has loaded. Turning it on asks for the size and the price, and shows them here; nothing is downloaded or paid until you agree)'
              : '(this site names no publisher of an index)',
          ),
        ),
      ];
      if (s)
        parts.push(
          h('p', { class: 'small' }, `Whose index: ${whose}, named by this site. The publisher chooses which videos are in it, so it can leave one out; it cannot make one up, or say a video matches words it does not hold: every result is its creator’s signed announcement, checked here. The nodes that send the index cannot change it.`),
          h(
            'details',
            { class: 'small' },
            h('summary', {}, 'What it reveals, and to whom'),
            h('p', {}, REVEALS.full),
            h('p', {}, `${seen} The Nostr relays see that someone asks for the newest index, when you turn this on or check for an update. The mint sees someone pay a search node a few times in a row. This site sees none of it. No one learns the words you search for: with this on, nothing a search sends depends on them (the relays are polled as on every page, whatever the page is). Results show no preview picture until you ask, “Send searches to relays too” is set aside, and a video you open is asked for as always.`),
          ),
        );
      if (full.on && held)
        parts.push(
          h('p', { class: 'ok', id: 'full-search-ready' }, `Searching ${docs(held)} videos: the index of ${held.by}, made ${new Date(held.event.created_at * 1000).toLocaleString()}.`),
          full.newPublisher && s ? h('p', { class: 'warn' }, `This site now names another publisher: ${whose}. Yours stays in use, without updates, until you take the new one or delete it.`) : null,
        );
      if (full.message) parts.push(h('p', { class: full.message.bad ? 'warn' : 'ok', id: 'full-search-message' }, full.message.text));
      if (full.busy === 'looking') parts.push(h('p', { class: 'muted' }, 'Asking for the newest index, its size and its price…'));
      else if (full.busy === 'opening' && !p) parts.push(h('p', { class: 'muted' }, 'Opening the index…'));
      if (p)
        parts.push(h('p', { id: 'full-search-progress' }, `Downloading: ${p.done} of ${p.of} parts here${p.spent ? `, ${p.spent} sat paid` : ''}. `, h('progress', { max: String(p.of), value: String(p.done) }), ' ', button('full-search-stop', 'Stop', () => full.stop(), true), h('span', { class: 'muted small' }, ' (what is here stays; closing this page loses at most the part on its way)')));
      else if (full.on && o && !full.busy) {
        const cost = o.limit
          ? `${o.price === o.dearest ? o.price : `${o.price} to ${o.dearest}`} ${o.unit} to the search node${o.price === o.dearest ? '' : ' (they differ in price)'}, plus the mint’s fees: at most ${o.limit} ${o.unit} in all, and it stops to ask you again rather than pay more.`
          : 'The search node asks no payment.';
        parts.push(
          h('p', { id: 'full-search-offer' }, `${o.newPublisher ? `A new publisher’s index (${whose}), in place of yours: ` : o.update ? 'To fetch: ' : 'The whole index: '}${formatBytes(o.bytes)} in ${o.packs} part${o.packs === 1 ? '' : 's'}, for ${o.docs.toLocaleString('en')} videos, made ${new Date(o.createdAt * 1000).toLocaleString()}. ${cost} From ${o.node}.`),
          o.keeps ? null : h('p', { class: 'warn small' }, 'This browser has no room to keep it: it would last for this visit only, and the next would pay again.'),
          button('full-search-download', o.keeps ? o.label : `${o.label}, for this visit only`, () => {
            void navigator.storage?.persist?.().catch(() => false); // (or the browser may clear it, and it was paid for)
            void full.download({ visitOnly: !o.keeps });
          }),
        );
      }
      if (full.on && s && !full.busy && !p) parts.push(h('p', {}, button('full-search-look', held ? 'Check for an update' : 'Ask again', () => void full.look(), true), h('span', { class: 'muted small' }, ' (never done by itself: each check shows the relays and a search node that someone with an index is here)')));
      if ((kept.bytes || kept.pageOnly) && !p)
        parts.push(h('p', { class: 'small', id: 'full-search-kept' }, `${formatBytes(kept.bytes)} kept on this device${kept.pageOnly ? `, ${formatBytes(kept.pageOnly)} in this page only` : ''}. `, button('full-search-delete', 'Delete it', () => void full.remove(), true)));
      box.replaceChildren(...parts.filter((x): x is HTMLElement => !!x));
    };
    let drawn = false;
    draw();
    drawn = true;
    draws.clear(); // (one panel on the page at a time)
    draws.add(draw);
    // What is kept, though the setting may be off.
    setTimeout(() => void full.peek(), 0);
    return box;
  }
  return { full, panel };
}
