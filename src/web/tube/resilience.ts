/**
 * ppk·tube's side of GAPS P6 and D5, kept out of app.ts:
 *  - TubeMints: the viewer's money at every mint the site lists, one wallet
 *    and one set of payment channels per mint (stored under the same keys a
 *    single-mint page used), and the choice of mint for each video: one the
 *    creator accepts (the signed manifest, narrowed by what the key server's
 *    402 offers right now), the viewer's preferred mint if it qualifies,
 *    else the one holding most.
 *  - followCreators: videos seen through creators' key chains (NIP-D8 draft):
 *    a subscription to an identity covers its successor keys, a retired
 *    key's later events are dropped, and a re-announced video replaces the
 *    old key's version.
 */
import { channelStart } from '../../lib/min-buy.ts';
import { decodePaymentRequest } from '@cashu/cashu-ts';
import { CHANGE_LATER, ChannelPayer } from '../../lib/channel-payer.ts';
import { checksPossible } from '../give-away.ts';
import { localStore } from '../local-store.ts';
import { MultiMintWallet, chooseMint, normalizeMint } from '../../lib/multi-mint.ts';
import type { Manifest } from '../../lib/manifest.ts';
import type { ViewerWallet } from '../../lib/viewer-wallet.ts';
import { IdentityBook, asIdentity, type Querier } from '../../tube/identity.ts';
import type { VideoInfo } from '../../tube/nostr.ts';

/** Shared by the app's tabs, one key per proof or channel, so each tab writes only its own changes (local-store.ts). */
const ls = localStore;
const PREFER = 'ppkPreferMint';

export class TubeMints {
  private constructor(
    readonly wallets: MultiMintWallet,
    readonly payers: Map<string, ChannelPayer>,
    private readonly primary: string,
  ) {}

  /** Open a wallet and its channels at each mint; throws if none is reachable. */
  static async open(mints: string[], primary: string): Promise<TubeMints> {
    const urls = [...new Set([primary, ...mints].map(normalizeMint))];
    // Same storage keys as the single-mint page (`tube-wallet:<mint as configured>`), so nothing is stranded.
    const key = (prefix: string, m: string) => `${prefix}:${[primary, ...mints].find((x) => normalizeMint(x) === m) ?? m}`;
    const mw = await MultiMintWallet.open(urls, { store: (m) => ls(key('tube-wallet', m)), prefer: localStorage.getItem(PREFER) ?? undefined });
    if (!mw.mints.length) throw new Error('no mint is reachable');
    const payers = new Map<string, ChannelPayer>();
    // Change is swept later, each at its own moment, by the page's scheduler (give-away.ts scheduleChecks), which keeps
    // it alone and away from viewings (review 2026-12-23, item 6). Without Web Locks nothing is scheduled: swept at
    // the close, as until then. CHANGE_LATER is the one setting for it (an opt-in would read the viewer's here).
    const sweeps = CHANGE_LATER && checksPossible() ? { sweepsBy: 'caller' as const } : { changeDelaySec: [0, 0] as [number, number] };
    for (const m of mw.mints) payers.set(m, await ChannelPayer.load(mw.get(m)!, ls(key('tube-channels', m)), sweeps));
    return new TubeMints(mw, payers, normalizeMint(primary));
  }

  get mints() {
    return this.wallets.mints;
  }

  /** The primary mint's wallet and channels (or the first reachable). */
  active(): { wallet: ViewerWallet; channels: ChannelPayer } {
    const m = this.wallets.get(this.primary) ? this.primary : this.mints[0]!;
    return { wallet: this.wallets.get(m)!, channels: this.payers.get(m)! };
  }

  /** Settle channels left from an earlier visit, at every mint. */
  async settleAll() {
    // Not channels of viewings cut short (closed tab, reload): see ChannelPayer.settleOnLoad.
    for (const p of this.payers.values()) await p.settleOnLoad().catch(() => undefined);
  }

  /** Set aside by payments or top-ups a page left unfinished (audit Q2), at every mint: taken back only at the viewer's word. */
  get interrupted() {
    return this.mints.reduce((t, m) => t + this.wallets.get(m)!.interruptedBalance, 0);
  }

  /** Take back every interrupted payment or top-up, at every mint (ViewerWallet.takeBackInterrupted). */
  async takeBackInterrupted() {
    let back = 0;
    for (const m of this.mints) back += await this.wallets.get(m)!.takeBackInterrupted().catch(() => 0);
    return back;
  }

  get inChannels() {
    return [...this.payers.values()].reduce((t, p) => t + p.lockedRemaining, 0);
  }

  /** Header text: total, channels, and how many mints it is spread over. */
  /** Is change waiting to be swept at any mint, kept by any tab? */
  get changeWaiting() {
    return [...this.payers.values()].some((p) => p.changeStored());
  }

  /** Change of closed channels waiting at the mint to be swept back (each at its own moment). */
  get changePending() {
    return [...this.payers.values()].reduce((t, p) => t + p.changePending, 0);
  }

  balanceText(): string {
    const held = this.inChannels;
    const change = this.changePending;
    const spread = this.mints.filter((m) => this.wallets.get(m)!.balance > 0).length;
    // Given by the mint, not stored yet (storage full, audit Q2): in this tab only until there is room.
    const unsaved = this.mints.reduce((t, m) => t + this.wallets.get(m)!.unsavedBalance, 0);
    const aside = this.interrupted;
    return `${this.wallets.balance}${held ? ` (+${held} in channels)` : ''}${change ? ` (+${change} change on its way back)` : ''}${unsaved ? ` (+${unsaved} not saved yet: storage full)` : ''}${aside ? ` (+${aside} set aside by an interrupted payment)` : ''}${spread > 1 ? ` at ${spread} mints` : ''}`;
  }

  get prefer() {
    return localStorage.getItem(PREFER) ?? '';
  }
  set prefer(mint: string) {
    if (mint) localStorage.setItem(PREFER, mint);
    else localStorage.removeItem(PREFER);
    this.wallets.prefer = mint || undefined;
  }

  /**
   * The wallet to pay this video with: at a mint the creator accepts (the
   * signed manifest's list, narrowed to what the key server's 402 offers now:
   * it leaves out mints where it holds its limit). Returns a reason if none.
   */
  async pickFor(m: Manifest, livePrice?: number): Promise<{ wallet: ViewerWallet; channels: ChannelPayer; why: string } | string> {
    let accepted = m.mints.map(normalizeMint);
    const offered = await fetch(`${m.keyServer}/content/${m.contentId}/key/0`)
      .then((r) => (r.status === 402 ? decodePaymentRequest(r.headers.get('X-Cashu') ?? '').mints : undefined))
      .catch(() => undefined);
    if (offered?.length) accepted = accepted.filter((x) => offered.map(normalizeMint).includes(x));
    const ours = this.mints.filter((x) => accepted.includes(x));
    if (!ours.length) return `The creator accepts ecash only from ${m.mints.join(', ')}${offered ? ` (right now: ${offered.join(', ')})` : ''}; this site's wallet has none of those.`;
    // (A stream's segments are filled in as they are made: the array has holes before the viewer joined. Review C6.)
    const price = Math.max(0, ...m.segments.filter(Boolean).map((s) => channelStart(m, s.index, livePrice)?.need ?? s.price));
    // One that can pay a key (or the minimum to start, lib/min-buy.ts); failing that, the fullest accepted one (the viewer tops it up).
    const mint = chooseMint(this.wallets.balances(), ours, price, this.prefer || undefined) ?? chooseMint(this.wallets.balances(), ours, 0)!;
    const w = this.wallets.get(mint)!;
    const why = `Paying with ecash from ${mint} (${w.balance} ${m.unit} there${this.prefer && normalizeMint(this.prefer) === mint ? ', your preferred mint' : ''}); the creator accepts ${accepted.length} mint${accepted.length === 1 ? '' : 's'}, you hold money at ${this.mints.filter((x) => this.wallets.get(x)!.balance > 0).length}`;
    return { wallet: w, channels: this.payers.get(mint)!, why };
  }

  /**
   * The network page's wallet section: balance per mint, the preferred mint, a top-up and an empty button per mint.
   * `around` runs each top-up (the app keeps scheduled sweeps and checks away from it: ViewingActivity.during).
   */
  panel(onChange: () => void, around: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn()): HTMLElement {
    const el = (tag: string, text = '', attrs: Record<string, string> = {}) => {
      const e = document.createElement(tag);
      e.textContent = text;
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
      return e;
    };
    const box = el('div');
    box.append(el('p', 'Your money is spread over these mints (test mints; their invoices settle themselves). A mint can fail or freeze what it holds, so keep only what you need at each. Each video is paid at a mint its creator accepts: your preferred one if it can pay, else the one holding most.', { class: 'small' }));
    const table = el('table', '', { class: 'net' });
    for (const m of this.mints) {
      const w = this.wallets.get(m)!;
      const tr = el('tr');
      const radio = el('input', '', { type: 'radio', name: 'prefer-mint', title: 'Prefer this mint' }) as HTMLInputElement;
      radio.checked = normalizeMint(this.prefer || '') === m;
      radio.onchange = () => ((this.prefer = m), onChange());
      const top = el('button', 'Top up 100', { class: 'secondary' });
      top.onclick = async () => {
        top.setAttribute('disabled', '');
        await around(() => w.topUp(100)).catch(() => undefined);
        onChange();
      };
      const empty = el('button', 'Empty', { class: 'secondary' });
      empty.onclick = async () => (await w.clear(), onChange());
      const cells = [radio, el('span', m), el('span', `${w.balance} sat${w.pendingBalance ? ` (+${w.pendingBalance} in flight)` : ''}`), top, empty];
      for (const c of cells) {
        const td = el('td');
        td.append(c);
        tr.append(td);
      }
      table.append(tr);
    }
    box.append(table);
    for (const [m, why] of this.wallets.offline) box.append(el('p', `${m}: unreachable (${why})`, { class: 'muted small' }));
    if (this.prefer) {
      const clear = el('button', 'No preference: pay where I hold most', { class: 'secondary' });
      clear.onclick = () => ((this.prefer = ''), onChange());
      box.append(clear);
    }
    return box;
  }
}

/** The identities this browser follows through key rotations (pins kept in localStorage, trust on first use). */
export const identities = new IdentityBook({ get: (k) => localStorage.getItem(`tube:id:${k}`), set: (k, v) => localStorage.setItem(`tube:id:${k}`, v) });

/** Authors to query for these subscriptions/channels: every key of each one's chain. */
export async function authorsFor(q: Querier, pubkeys: string[]): Promise<string[]> {
  await identities.resolve(q, pubkeys);
  return identities.expand(pubkeys);
}

/**
 * Videos as their creators' identities stand now: events by a key after it
 * was retired are dropped, and of one identity's announcements of the same
 * video the newest key's wins. Each dropped address is returned with the
 * entry that replaces it (so an old link still opens the video).
 */
export async function followCreators<E extends { v: VideoInfo }>(q: Querier, entries: E[]): Promise<{ kept: E[]; replaced: Map<string, E> }> {
  await identities.resolve(q, entries.map((e) => e.v.pubkey));
  const valid = entries.filter((e) => identities.accepts(e.v.event));
  const keptInfos = identities.latestPerIdentity(valid.map((e) => e.v));
  const kept = valid.filter((e) => keptInfos.includes(e.v));
  const replaced = new Map<string, E>();
  for (const e of entries) {
    if (kept.includes(e)) continue;
    const winner = kept.find((k) => k.v.d === e.v.d && identities.identityOf(k.v.pubkey) === identities.identityOf(e.v.pubkey));
    if (winner) replaced.set(e.v.address, winner);
  }
  return { kept, replaced };
}

/** The video as its identity's, for site rules (invites, blocks, per-video decisions). */
export const forSiteRules = (v: VideoInfo) => asIdentity(v, identities.identityOf(v.pubkey));
