/**
 * Network privacy for the browser apps (GAPS V1, D9): routes every request to
 * key servers, mirrors, seeders and the mint through an Oblivious HTTP relay
 * (lib/ohttp.ts), so none of them sees the viewer's address. Installed once,
 * before the app makes any request to a third party; the app's own code is
 * unchanged.
 *
 * Nostr relays too (tube/nostr-reads.ts): the app's reads and writes go
 * through the same relay to a gateway beside each Nostr relay, in place of a
 * WebSocket that showed the relay the viewer's address.
 */
import { verifyEvent, type Event as NostrEvent } from 'nostr-tools/pure';
import { defaultGateway, installOhttp, pinScope, pinsFromTags, type OhttpClient, type OhttpMode, type PinnedKey, type Prepared } from '../lib/ohttp.ts';
import { directPrepare } from './give-away.ts';

/**
 * What a site's config.json says about OHTTP: the relay it suggests, gateways
 * for targets that run none themselves (the mint), and the keys of the
 * gateways it vouches for (its mirrors, the mint's), by gateway URL.
 */
export interface OhttpConfig {
  relay: string;
  gateways?: Record<string, string>;
  keys?: Record<string, PinnedKey[]>;
  /** The Nostr keys of the relay's operator, if the site knows them: a search node under one of them is never reached through it. */
  operator?: string[];
}

const KEY = 'tube:ohttp';
/** Privacy first: with a relay available, a third party with no gateway is not contacted at all. */
export const DEFAULT_MODE: OhttpMode = 'require';

export function ohttpMode(): OhttpMode {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as OhttpMode | null;
    return v === 'require' || v === 'prefer' || v === 'off' ? v : DEFAULT_MODE;
  } catch {
    return DEFAULT_MODE;
  }
}

export interface NetworkPrivacy {
  config?: OhttpConfig;
  mode: OhttpMode;
  client?: OhttpClient;
  /** How each origin has been reached so far. */
  routes: Map<string, { route: 'ohttp' | 'direct'; reason?: string }>;
  /** Take the gateway keys a signed record pins (any record: those that pin nothing are ignored). */
  learn: (ev: NostrEvent) => void;
  /** Where signed records disagree about a server's keys, this signer's count (the creator of the video being watched). */
  focus: (pubkey: string | undefined) => void;
  /** A request made ready to send as the page goes (one synchronous call), routed as fetch routes it (give-away.ts). */
  prepare: (url: string, init: RequestInit) => Promise<Prepared | undefined>;
  /** Restore the plain fetch. */
  uninstall: () => void;
}

const originOf = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return '';
  }
};

/**
 * Install the fetch wrapper (unless the site names no relay, or the viewer
 * turned it off). `direct`: origins that already know the viewer (the
 * wallet's). `warm`: origins whose gateway keys to fetch now (the mints and
 * the site's mirrors), through the relay. `relays`: the Nostr relays the app
 * reads (their gateways' keys are checked now too).
 */
export function setupNetworkPrivacy(config: OhttpConfig | undefined, direct: string[] = [], warm: string[] = [], relays: string[] = []): NetworkPrivacy {
  const np: NetworkPrivacy = { config, mode: config ? ohttpMode() : 'off', routes: new Map(), learn: () => {}, focus: () => {}, prepare: directPrepare, uninstall: () => {} };
  if (!config || np.mode === 'off') return np;
  const inst = installOhttp({
    relay: config.relay,
    gateways: config.gateways,
    keys: config.keys,
    mode: np.mode,
    direct,
    warm: [...warm, ...relays.map((r) => originOf(r.replace(/^ws(s?):/i, 'http$1:')))],
    onEvent: (e) => np.routes.set(e.origin, { route: e.route, reason: e.reason }),
  });
  const client = (np.client = inst.client);
  const seen = new Set<string>();
  np.learn = (ev) => {
    if (seen.has(ev.id) || !ev.tags.some((t) => t[0] === 'ohttp') || !verifyEvent(ev)) return;
    seen.add(ev.id);
    // Pins only for the event's own servers, at their own gateway (a record cannot send a server's requests elsewhere).
    for (const [origin, keys] of pinsFromTags(ev.tags, pinScope(ev))) client.pin(defaultGateway(origin), keys, ev.pubkey);
  };
  np.focus = (pubkey) => client.focus(pubkey);
  np.prepare = inst.prepare;
  np.uninstall = inst.uninstall;
  return np;
}

/** The network page's section: what the relay and the servers can see, and the setting. */
export function networkPrivacyPanel(np: NetworkPrivacy): HTMLElement {
  const el = (tag: string, text = '', attrs: Record<string, string> = {}) => {
    const e = document.createElement(tag);
    e.textContent = text;
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    return e;
  };
  const box = el('div');
  box.append(el('h2', 'Network privacy (Oblivious HTTP)'));
  if (!np.config) {
    box.append(el('p', 'This site names no OHTTP relay: key servers, mirrors and the mint see your address.', { class: 'small' }));
    return box;
  }
  box.append(
    el(
      'p',
      `Requests to key servers, mirrors, seeders, the mint and the Nostr relays go through the relay at ${np.config.relay}, encrypted to each server's gateway. The relay sees your address and which server you talk to, but not what you ask for; the server sees what you ask for, but not your address. Each gateway's key comes from a record you can check (the creator's or seeder's signed note, or this site's settings), never from the relay. Payments are already unlinkable ecash. Every page asks one Nostr relay every 15 s, the relays in turn, the same for everyone (on a video's page, for seeders' new offers); your comments and lists go with those requests and reach the relay a random 15 s to 2 min later.`,
      { class: 'small' },
    ),
  );
  const choice = (val: OhttpMode, label: string, note: string) => {
    const l = el('label', '', { class: 'radio' });
    const i = el('input', '', { type: 'radio', name: 'ohttp', value: val }) as HTMLInputElement;
    i.checked = np.mode === val;
    i.onchange = () => {
      localStorage.setItem(KEY, JSON.stringify(val));
      location.reload(); // the wrapper is installed once, before anything else is fetched
    };
    l.append(i, ` ${label} `, el('span', note, { class: 'muted small' }));
    return l;
  };
  box.append(
    choice('require', 'Required', '(default: a server whose gateway key is not pinned in a signed record is not contacted)'),
    choice('prefer', 'Preferred', '(such a server is reached with the key the relay gives, which a dishonest relay could swap, or else directly)'),
    choice('off', 'Off', '(every server sees your address; a little faster)'),
  );
  if (np.routes.size) {
    const table = el('table', '', { class: 'net' });
    const body = el('tbody');
    for (const [origin, r] of np.routes) {
      const tr = el('tr');
      const g = np.client?.state(np.client.gatewayFor(origin));
      const key =
        g?.key === 'pinned'
          ? `key pinned by ${g.from.map((f) => (f === 'site' ? 'this site' : `${f.slice(0, 8)}…`)).join(', ')}; ${g.check === 'ok' ? 'the same key everyone gets' : g.check === 'failed' ? `REFUSED: ${g.reason}` : 'consistency check pending'}`
          : (g?.reason ?? '');
      tr.append(el('td', origin, { class: 'small mono' }), el('td', r.route === 'ohttp' ? `through the relay (${key})` : (r.reason ?? 'direct'), { class: 'small' }));
      body.append(tr);
    }
    table.append(body);
    box.append(table);
  }
  const s = np.client?.stats;
  if (s) box.append(el('p', `${s.viaRelay} requests through the relay (${(s.bytesDown / 1e6).toFixed(1)} MB down, ${(s.bytesUp / 1e3).toFixed(0)} kB up), ${s.direct} direct (this site and the relay).`, { class: 'muted small' }));
  return box;
}
