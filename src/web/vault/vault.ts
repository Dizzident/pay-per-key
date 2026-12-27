/**
 * The viewer's wallet, outside any video site (V5): its own origin, so a
 * site's scripts (or a bug in them) cannot read it, and clearing a site's data
 * cannot lose it. Secrets come from 12 words (NUT-13), so it can be rebuilt on
 * another device.
 *
 * Sites get money only by asking (postMessage from a page that opened this one
 * as a popup): the viewer approves each request, or lets a site take up to a
 * daily amount without asking. A site holds only what it was given. Sites can
 * also hand money back (deposit), which needs no approval.
 *
 * Protocol (both directions use postMessage with an exact target origin):
 *   vault → opener  { type: 'ppk-vault-ready' }
 *   opener → vault  { type: 'allowance', id, amount, purpose } | { type: 'deposit', id, token }
 *   vault → opener  { type: 'ppk-vault-reply', id, ok, token?, amount?, error? }
 *   opener → vault  { type: 'ppk-vault-got', id } (the reply is here) | { type: 'ppk-vault-gone', id } (nobody waits for it any more)
 *
 * Money given is kept here too until the site says it has it, and is taken
 * back otherwise: the tab may be gone, or have stopped waiting. (Kept without
 * the site's name.)
 */
import { ViewerWallet } from '../../lib/viewer-wallet.ts';
import { localStore } from '../local-store.ts';
import { isMnemonic, kvCounters, newMnemonic, seedOptions } from '../../lib/seed-wallet.ts';
import { setupNetworkPrivacy, type OhttpConfig } from '../network-privacy.ts';

type Child = Node | string | number | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, unknown> = {}, ...children: (Child | Child[])[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') el.className = String(v);
    else if (k === 'value' || k === 'disabled') (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

const config = (await (await fetch('config.json')).json()) as { mint: string; unit?: string; ohttp?: OhttpConfig };
// The mint sees top-ups and allowances through the OHTTP relay, not from this address (GAPS V1).
setupNetworkPrivacy(config.ohttp);
const unit = config.unit ?? 'sat';
const kv = { get: (k: string) => localStorage.getItem(k), set: (k: string, v: string) => localStorage.setItem(k, v) };
const P = `vault:${config.mint}:`;
let words = localStorage.getItem(`${P}words`);
if (!words) localStorage.setItem(`${P}words`, (words = newMnemonic()));
const counters = kvCounters(kv, `${P}counter:`);
const open = (w: string) =>
  ViewerWallet.open(config.mint, {
    unit,
    walletOptions: seedOptions(w, counters),
    store: localStore(`${P}proofs`),
  });
let wallet = await open(words);

/** What each site may take without asking: per day. */
interface Allowance {
  perDay: number;
  day: string;
  usedToday: number;
  total: number;
}
const allowances = (): Record<string, Allowance> => JSON.parse(localStorage.getItem(`${P}allowances`) ?? '{}');
const saveAllowances = (a: Record<string, Allowance>) => localStorage.setItem(`${P}allowances`, JSON.stringify(a));
const today = () => new Date().toISOString().slice(0, 10);
/** Count `amount` as given to `origin` (and set its daily allowance, if `perDay`). Returns what gives it back. */
function record(origin: string, amount: number, perDay?: number): () => void {
  const all = allowances();
  const a = all[origin] ?? { perDay: 0, day: today(), usedToday: 0, total: 0 };
  if (a.day !== today()) Object.assign(a, { day: today(), usedToday: 0 });
  if (perDay !== undefined) a.perDay = perDay;
  a.usedToday += amount;
  a.total += amount;
  all[origin] = a;
  saveAllowances(all);
  const day = a.day;
  return () => {
    const now = allowances();
    const b = now[origin];
    if (!b) return;
    if (b.day === day) b.usedToday = Math.max(0, b.usedToday - amount);
    b.total = Math.max(0, b.total - amount);
    saveAllowances(now);
  };
}
const withinAllowance = (origin: string, amount: number) => {
  const a = allowances()[origin];
  return !!a && a.perDay > 0 && (a.day === today() ? a.usedToday : 0) + amount <= a.perDay;
};

const app = document.getElementById('app')!;
const popup = !!window.opener && location.hash === '#popup';
const pending: { origin: string; id: string; amount: number; purpose: string }[] = [];
let note = '';
let problem = '';

function render() {
  const rows = Object.entries(allowances());
  app.replaceChildren(
    h('h1', {}, 'Your wallet'),
    h('div', { class: 'muted small' }, `Ecash from ${config.mint}. Kept here, on its own origin: video sites see only what you give them.`),
    h('div', { class: 'balance', id: 'vault-balance' }, `${wallet.balance} ${unit}`),
    ...(note ? [h('p', { class: 'ok', id: 'vault-note' }, note)] : []),
    ...(problem ? [h('p', { class: 'bad', id: 'vault-problem' }, problem)] : []),
    ...(wallet.interruptedBalance
      ? [
          h(
            'p',
            { class: 'small' },
            `${wallet.interruptedBalance} ${unit} are set aside by a top-up or payment that was interrupted (the page went before its result was saved, or the mint did not say what became of it). They are not taken back by themselves: taking them back asks the mint what became of it, and has it swap them if nothing did (one fee), so that nothing can later. That tells the mint that whoever made it is back now. `,
            h('button', { class: 'secondary', id: 'vault-take-back', onclick: () => void takeBack() }, 'Take it back'),
          ),
        ]
      : []),
    ...pending.map((r) =>
      h(
        'div',
        { class: 'panel request' },
        h('strong', {}, r.origin),
        ` asks for ${r.amount} ${unit}`,
        h('div', { class: 'muted small' }, r.purpose),
        h('p', {}, h('button', { id: 'allow-once', onclick: () => void decide(r, 'once') }, 'Allow once'), h('button', { id: 'allow-daily', onclick: () => void decide(r, 'daily') }, `Allow, and up to ${Math.max(100, r.amount * 4)} ${unit} a day without asking`), h('button', { class: 'secondary', id: 'deny', onclick: () => void decide(r, 'deny') }, 'Deny')),
      ),
    ),
    h('p', {}, h('button', { id: 'vault-topup', onclick: topUp }, `Top up 100 (test mint)`)),
    h('h2', {}, 'Sites'),
    rows.length
      ? h('table', {}, rows.map(([o, a]) => h('tr', {}, h('td', {}, o), h('td', { class: 'small' }, `${a.total} ${unit} given${a.perDay ? `; up to ${a.perDay} a day without asking` : '; asks every time'}`), h('td', {}, a.perDay ? h('button', { class: 'secondary', onclick: () => revoke(o) }, 'Always ask') : null))))
      : h('p', { class: 'muted small' }, 'No site has asked for money yet.'),
    h('h2', {}, 'Backup'),
    h('p', { class: 'small muted' }, 'These 12 words rebuild this wallet anywhere: the mint re-signs everything that was yours (NUT-09/13). Anyone who has them can spend it.'),
    h('details', {}, h('summary', {}, 'Show the words'), h('p', { class: 'words', id: 'words' }, words)),
    h('details', {}, h('summary', {}, 'Restore from words'), h('textarea', { id: 'restore-words', rows: 3, placeholder: '12 words' }), h('p', {}, h('button', { class: 'danger', id: 'restore', onclick: restore }, 'Restore'))),
  );
}

async function topUp() {
  try {
    await wallet.topUp(100);
    note = 'Topped up 100.';
    problem = '';
  } catch (e) {
    // Paid, not received yet (PaidNotReceived): kept, and "Take it back" below claims it. Anything else: as it says.
    note = '';
    problem = (e as Error).name === 'PaidNotReceived' ? (e as Error).message : `Top-up failed: ${(e as Error).message}`;
  }
  render();
}

/** Settle, with the mint, top-ups (and payments) a page left unfinished (ViewerWallet.takeBackInterrupted). */
async function takeBack() {
  const back = await wallet.takeBackInterrupted();
  note = back ? `Took back ${back} ${unit}.` : '';
  problem = wallet.interruptedBalance ? `${wallet.interruptedBalance} ${unit} are still set aside: the mint could not tell yet. Try again later.` : '';
  render();
}

function revoke(origin: string) {
  const all = allowances();
  if (all[origin]) all[origin]!.perDay = 0;
  saveAllowances(all);
  render();
}

async function restore() {
  const w = (document.getElementById('restore-words') as HTMLTextAreaElement).value;
  if (!isMnemonic(w)) {
    note = '';
    app.prepend(h('p', { class: 'bad' }, 'Those are not 12 valid words (the last word is a checksum).'));
    return;
  }
  const next = w.trim().toLowerCase().split(/\s+/).join(' ');
  // Nothing is cleared (round 10, F2): what the words derive is rebuilt from the mint, and everything else stays (a
  // top-up claimed on random outputs after a collision, a record of one left unfinished, proofs from other words).
  // The same words: this wallet, not a second one on the same store.
  if (next !== words) {
    words = next;
    localStorage.setItem(`${P}words`, words);
    wallet = await open(words);
  }
  const found = await wallet.restoreFromWords(counters);
  note = `Restored ${found} ${unit} from the words.`;
  render();
}

function reply(origin: string, msg: Record<string, unknown>) {
  (window.opener as Window | null)?.postMessage({ type: 'ppk-vault-reply', ...msg }, origin);
}
/** Requests answered with money, by site and id: the entry that keeps it. */
const waiting = new Map<string, string>();
const closeSoon = () => popup && !pending.length && !unconfirmed.size && setTimeout(() => window.close(), 400);

/** Money given that the site has not confirmed yet: one entry for each. */
const GIVEN = `${P}given:`;
/** The site's confirmation comes at once if it comes at all. */
const CONFIRM_MS = 5_000;
const unconfirmed = new Map<string, { back: () => void; timer: ReturnType<typeof setTimeout> }>();
const confirmed = (id: string) => {
  clearTimeout(unconfirmed.get(id)?.timer);
  unconfirmed.delete(id);
  localStorage.removeItem(GIVEN + id);
};
/** The site did not say that it has the money: back into the wallet, unless it was spent after all. */
async function reclaim(id: string, token: string) {
  const u = unconfirmed.get(id);
  clearTimeout(u?.timer);
  unconfirmed.delete(id);
  const r = await wallet.takeBack(token);
  if ('back' in r && r.back !== undefined) {
    u?.back();
    note = `The site did not take ${r.back} ${unit}: they are back in the wallet.`;
  }
  if (('back' in r && r.back !== undefined) || 'spent' in r) localStorage.removeItem(GIVEN + id); // (else: asked again the next time this page opens)
  render();
}
/** What an earlier visit gave and nobody confirmed. */
async function reclaimEarlier() {
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!).filter((k) => k?.startsWith(GIVEN));
  for (const k of keys) {
    const { token, at } = JSON.parse(localStorage.getItem(k) ?? '{}') as { token?: string; at?: number };
    if (token && Date.now() - (at ?? 0) > 60_000) await reclaim(k.slice(GIVEN.length), token).catch(() => undefined); // (younger: another window of this wallet may be waiting for it)
  }
}

async function grant(origin: string, id: string, amount: number, perDay?: number) {
  // Counted before anything is awaited (audit round 6, C2): of requests posted at once, each is checked against
  // what those before it took (withinAllowance), not only against what was taken before they all arrived. Given
  // back if the withdrawal fails.
  const giveBack = record(origin, amount, perDay);
  let token: string | undefined;
  try {
    token = await wallet.withdraw(amount);
    const key = crypto.randomUUID();
    localStorage.setItem(GIVEN + key, JSON.stringify({ token, at: Date.now() }));
    waiting.set(`${origin} ${id}`, key);
    unconfirmed.set(key, { back: giveBack, timer: setTimeout(() => void reclaim(key, token!).finally(closeSoon), CONFIRM_MS) });
    reply(origin, { id, ok: true, token, amount });
    note = `Gave ${amount} ${unit} to ${origin}.`;
  } catch (e) {
    giveBack();
    // (Withdrawn, and no room to note it: nobody else has it.)
    if (token) await wallet.takeBack(token).catch(() => undefined);
    // (Not the wallet's own words: they say what it holds, which is not the site's to know.)
    const short = /insufficient balance/.test((e as Error).message);
    if (short) problem = (e as Error).message;
    reply(origin, { id, ok: false, error: short ? 'the wallet does not hold enough' : (e as Error).message });
  }
  render();
  closeSoon();
}

async function decide(r: (typeof pending)[number], how: 'once' | 'daily' | 'deny') {
  const at = pending.indexOf(r);
  if (at < 0) return; // decided already: a second click while the first is at the mint pays nothing (review 55, M10)
  pending.splice(at, 1);
  if (how === 'deny') {
    reply(r.origin, { id: r.id, ok: false, error: 'the viewer said no' });
    render();
    return closeSoon();
  }
  render(); // its buttons go now, not when the mint has answered
  await grant(r.origin, r.id, r.amount, how === 'daily' ? Math.max(100, r.amount * 4) : undefined);
}

window.addEventListener('message', (e: MessageEvent) => {
  // Only the page that opened us, at the origin the browser vouches for.
  if (!popup || e.source !== window.opener || typeof e.data !== 'object' || !e.data) return;
  if (e.origin === 'null') return; // a sandboxed page: nothing can be sent back to it alone
  const m = e.data as { type?: string; id?: string; amount?: number; purpose?: string; token?: string };
  const id = String(m.id ?? '');
  if (m.type === 'allowance') {
    const amount = Number(m.amount);
    if (!Number.isInteger(amount) || amount <= 0 || amount > 10_000) return reply(e.origin, { id, ok: false, error: 'bad amount' });
    if (withinAllowance(e.origin, amount)) return void grant(e.origin, id, amount);
    pending.push({ origin: e.origin, id, amount, purpose: String(m.purpose ?? '').slice(0, 200) });
    window.focus();
    render();
  } else if (m.type === 'ppk-vault-got' || m.type === 'ppk-vault-gone') {
    const asked = pending.findIndex((r) => r.origin === e.origin && r.id === id);
    if (asked >= 0) {
      pending.splice(asked, 1);
      problem = `${e.origin} has stopped waiting for its answer. Ask again there.`;
      render();
    }
    const key = waiting.get(`${e.origin} ${id}`);
    waiting.delete(`${e.origin} ${id}`);
    if (key && m.type === 'ppk-vault-got') (confirmed(key), closeSoon());
    // ('gone' as the money was on its way: it is taken back when the time for the confirmation is up.)
  } else if (m.type === 'deposit' && typeof m.token === 'string') {
    void wallet.receive(m.token, undefined, { proven: true }).then(
      (amount) => {
        reply(e.origin, { id, ok: true, amount });
        note = `${e.origin} returned ${amount} ${unit}.`;
        render();
        closeSoon();
      },
      (err: Error) => reply(e.origin, { id, ok: false, error: err.message }),
    );
  }
});

render();
void reclaimEarlier();
if (popup) (window.opener as Window).postMessage({ type: 'ppk-vault-ready' }, '*'); // carries nothing: the opener then sends its request to our exact origin
