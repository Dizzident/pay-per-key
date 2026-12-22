/**
 * Network privacy for the browser apps (GAPS V1, D9): routes every request to
 * key servers, mirrors, seeders and the mint through an Oblivious HTTP relay
 * (lib/ohttp.ts), so none of them sees the viewer's address. Installed once,
 * before the app makes any request to a third party; the app's own code is
 * unchanged.
 */
import { installOhttp, type OhttpClient, type OhttpMode } from '../lib/ohttp.ts';

/** What a site's config.json says about OHTTP: the relay it suggests, and gateways for targets that run none themselves (the mint). */
export interface OhttpConfig {
  relay: string;
  gateways?: Record<string, string>;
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
}

/**
 * Install the fetch wrapper (unless the site names no relay, or the viewer
 * turned it off). `direct`: origins that already know the viewer (the
 * wallet's). `warm`: origins whose gateway keys to fetch now (the mints and
 * the site's mirrors), through the relay.
 */
export function setupNetworkPrivacy(config: OhttpConfig | undefined, direct: string[] = [], warm: string[] = []): NetworkPrivacy {
  const np: NetworkPrivacy = { config, mode: config ? ohttpMode() : 'off', routes: new Map() };
  if (!config || np.mode === 'off') return np;
  np.client = installOhttp({
    relay: config.relay,
    gateways: config.gateways,
    mode: np.mode,
    direct,
    warm,
    onEvent: (e) => np.routes.set(e.origin, { route: e.route, reason: e.reason }),
  }).client;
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
      `Requests to key servers, mirrors, seeders and the mint go through the relay at ${np.config.relay}, encrypted to each server's gateway. The relay sees your address and which server you talk to, but not what you ask for; the server sees what you ask for, but not your address. Payments are already unlinkable ecash.`,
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
    choice('require', 'Required', '(default: a server with no gateway is not contacted)'),
    choice('prefer', 'Preferred', '(a server with no gateway is contacted directly, and sees your address)'),
    choice('off', 'Off', '(every server sees your address; a little faster)'),
  );
  if (np.routes.size) {
    const table = el('table', '', { class: 'net' });
    const body = el('tbody');
    for (const [origin, r] of np.routes) {
      const tr = el('tr');
      tr.append(el('td', origin, { class: 'small mono' }), el('td', r.route === 'ohttp' ? 'through the relay' : (r.reason ?? 'direct'), { class: 'small' }));
      body.append(tr);
    }
    table.append(body);
    box.append(table);
  }
  const s = np.client?.stats;
  if (s) box.append(el('p', `${s.viaRelay} requests through the relay (${(s.bytesDown / 1e6).toFixed(1)} MB down, ${(s.bytesUp / 1e3).toFixed(0)} kB up), ${s.direct} direct (this site and the relay).`, { class: 'muted small' }));
  return box;
}
