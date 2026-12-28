/**
 * ppk·tube: a video site with no backend. Everything on screen is assembled in
 * the browser from servers the viewer chooses:
 *   - Nostr relays: who published what (signed announcements, profiles, comments)
 *   - Blossom mirrors: the encrypted video, addressed by hash
 *   - the creator's key server: per-segment keys, sold for ecash (HTTP 402)
 *   - a Cashu mint: the viewer's anonymous wallet
 * Nothing from a relay is trusted as HTML; every check that matters is done here.
 */
import { listFilter, parseRetainerList, readHistory, recordFilter } from '../../tube/retainer-events.ts';
import { DAY_LOSSES, SeederBook } from '../seeder-book.ts';
import { mountChat } from './chat-ui.ts';
import { announcedOrigins, cardPrice, priceCheck } from './listing.ts';
import Hls from 'hls.js';
import { generateSecretKey } from 'nostr-tools/pure';
import { npubEncode } from 'nostr-tools/nip19';
import { bytesToHex, sha256Hex } from '../../lib/iso.ts';
import { hlsMaster, hlsPlaylist, levelCount, segmentAt, verifyManifest, type Manifest, type SignedManifest } from '../../lib/manifest.ts';
import { ViewerWallet } from '../../lib/viewer-wallet.ts';
import { CHANGE_LATER, ChannelPayer } from '../../lib/channel-payer.ts';
import { CHANNEL_SEGMENTS, KeySession, type SessionEvent } from '../session.ts';
import { leaveOutPaying, payingLoader } from '../paying-loader.ts';
import { redeemAllKept, takeFromVault, vaultRequest } from '../vault-client.ts';
import {
  KIND,
  PPK_TAG,
  commentEvent,
  parseProfile,
  parseVideo,
  parseLive,
  parseKeyRelease,
  parseSeedOffer,
  parseStorageOffer,
  pubkeyOf,
  tagValues,
  wantTemplate,
  type NostrEvent,
  type SeedOffer,
  type StorageOffer,
  type Profile,
  type VideoInfo,
  type LiveInfo,
  isLiveNow,
} from '../../tube/nostr.ts';
import { livePlaylist, liveManifest, liveSegment, liveStaleSeconds, verifyLiveEnd, verifyLiveEntry, verifyLiveStart, type LiveStart, type LiveWindow, type Signed } from '../../lib/live.ts';
import { channelStart } from '../../lib/min-buy.ts';
import { StartGate } from '../start-gate.ts';
import { commissionTerms, describePolicy, judgeVideo, sponsors, type SitePolicy } from '../../tube/site.ts';
import { POW_COMMENT_HINT, commentPow, loadPowWorker, powFor, progressText, signWithWork, splitComments } from './pow-client.ts';
import { cheapestFor, plan, videoValue } from '../../lib/backup-math.ts';
import { TubeMints, authorsFor, followCreators, forSiteRules, identities } from './resilience.ts';
import { discovery, type CardOptions } from './discover-ui.ts';
import { fullSearchUi } from './full-search-ui.ts';
import type { IndexSource } from './full-search.ts';
import { networkPrivacyPanel, setupNetworkPrivacy, type OhttpConfig } from '../network-privacy.ts';
import { relayPools } from './nostr-reads.ts';
import { NOSTR_POLL_MS, pageAuthors, postTooLarge } from '../../tube/nostr-ohttp.ts';
import { Drafts, KEPT_TEXT, askBeforeClosing, postOutcome, waitingText } from './post-status.ts';
import { olderThan, readComments } from './comment-reads.ts';
import { GiveAway, checkLaterOff, checksPossible, scheduleChecks } from '../give-away.ts';
import { ViewingActivity } from '../viewing-activity.ts';

loadPowWorker(new URL('./pow-worker.js', import.meta.url));

// ------------------------------------------------------------------ helpers

type Child = Node | string | number | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, unknown> = {}, ...children: (Child | Child[])[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') el.className = String(v);
    else if (k === 'value' || k === 'checked' || k === 'disabled') (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
const $ = (id: string) => document.getElementById(id)!;
const safeUrl = (u: string | undefined) => (u && /^https?:\/\//.test(u) ? u : undefined);
const origin = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return u;
  }
};
const short = (s: string, n = 8) => (s.length > n ? `${s.slice(0, n)}…` : s);
const fmtDuration = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
function ago(unix: number) {
  const s = Math.max(1, Math.floor(Date.now() / 1000) - unix);
  for (const [unit, n] of [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]] as const)
    if (s >= n) return `${Math.floor(s / n)} ${unit}${Math.floor(s / n) > 1 ? 's' : ''} ago`;
  return 'just now';
}
const perMinute = (v: VideoInfo) => Math.round((v.price.amount * 60) / (v.price.perSeconds || 4));
const totalPrice = (v: VideoInfo) => Math.ceil(v.duration / (v.price.perSeconds || 4)) * v.price.amount;

// ------------------------------------------------------------------ state

interface ServerInfo {
  url: string;
  name: string;
  note: string;
}
interface Config {
  mint: string;
  /** Every mint this site's wallet keeps money at (GAPS P6); `mint` is the primary. */
  mints?: string[];
  relays: ServerInfo[];
  mirrors: ServerInfo[];
  /** This site's curation, sponsorship and commission policy. */
  site: SitePolicy;
  /** The viewer's wallet on its own origin (V5): this page then holds only what the viewer gives it. */
  vault?: string;
  /** The OHTTP relay this site suggests (GAPS V1): key servers, mirrors, seeders and the mint never see the viewer's address. */
  ohttp?: OhttpConfig;
  /** Whose search index viewers can download (full-search.ts): turning it on is the viewer's choice to trust this publisher. */
  search?: IndexSource;
}
const config = (await (await fetch('config.json')).json()) as Config;
// Before any request to a third party: from here on, fetch() to other origins goes through the relay.
// Direct: the wallet's origin. The Nostr relays are read through the relay too (nostr-reads.ts).
const privacy = setupNetworkPrivacy(config.ohttp, config.vault ? [config.vault] : [], [...(config.mints ?? [config.mint]), ...config.mirrors.map((m) => m.url)], config.relays.map((r) => r.url));
const site = config.site;
document.title = site.name;
document.documentElement.style.setProperty('--accent', site.accent);
$('site-name').textContent = site.name;
$('fine').textContent = site.sponsor?.enabled
  ? `No account, no tracking. ${site.name} pays creators for what you watch, and shows one short ad per video.`
  : 'No ads, no account, no tracking. You pay creators directly, a few sats a minute.';
const fmtMsat = (msat: number) => (msat % 1000 ? `${(msat / 1000).toFixed(1)} sat` : `${msat / 1000} sat`);

const store = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem(`tube:${k}`);
      return v === null ? d : (JSON.parse(v) as T);
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown) {
    localStorage.setItem(`tube:${k}`, JSON.stringify(v));
  },
};
/**
 * Token-paid seeders in "Per segment" mode (docs/SEEDING.md): off unless the viewer turns them on. They link no two
 * viewings (test/linkability.test.ts), but the mint sees a seeder take the viewer's token a moment after it is made,
 * so it learns that the viewing bought bytes from that seeder, whose public offers name the few videos it holds: free
 * mirrors show the mint nothing. Privacy first: the default stays the most private.
 */
const SEED_TOKENS_DEFAULT = false;
const settings = {
  disabledRelays: new Set(store.get<string[]>('disabledRelays', [])),
  disabledMirrors: new Set(store.get<string[]>('disabledMirrors', [])),
  subs: new Set(store.get<string[]>('subs', [])),
  // A channel per viewing: links nothing more than per-segment tokens (test/linkability.test.ts) at ~4 mint swaps per video instead of 2 per key.
  mode: store.get<'online' | 'locked' | 'channel'>('mode', 'online'), // privacy first: channels stay opt-in until shown to link nothing more (GAPS V2)
  budget: store.get<number>('budget', 40),
  /** The most that a creator's minimum to start may be without asking (start-gate.ts). Only on this device. */
  startUpTo: store.get<number>('startUpTo', 10),
  /** Channel mode: keys prepaid per signature (1, 8, or 0 for a whole channel). */
  ahead: store.get<number>('ahead', 1),
  /** Buy encrypted bytes from paid seeders when no free mirror can serve them. */
  seeders: store.get<boolean>('seeders', true),
  /** Pay seeders a fresh token per segment, in "Per segment" mode and where a seeder has no channel (docs/SEEDING.md: what it shows the mint). */
  seedTokens: store.get<boolean>('seedTokens', SEED_TOKENS_DEFAULT),
  /** Opt-in: keep channels given away at pagehide, and check later (alone, at random moments) that the give-away arrived. */
  checkGiven: store.get<boolean>('checkGiven', false),
};
/**
 * "Check later" needs Web Locks to keep the tabs' checks apart (sharedChecks):
 * where this page has none (not a secure context), it is off whatever is
 * stored, nothing is kept for a check and none runs (audit RS1).
 */
const checkable = checksPossible();
/** The setting as stored now (another tab may have changed it), and only where checks can run. */
const checkOn = () => checkable && store.get<boolean>('checkGiven', false);
/**
 * Viewings in progress, in this tab and others of this site, and the time of the last payment or settle: the opt-in
 * check runs only when none is in progress and none paid or settled in the last 10 minutes, playing or paused (audit
 * S4). The time is written to this device only while the check is on or change waits to be swept (the same
 * scheduler sweeps it), and removed once its 10 minutes are over.
 */
const activity = new ViewingActivity(undefined, { enabled: () => checkOn() || !!tubeMints?.changeWaiting });
/**
 * The opt-in check, turned on or off. Off: every channel kept for a check is
 * forgotten (in every tab's storage), and nothing more is checked or sent.
 * Once more a moment later: a tab closing at the very moment it went off may
 * still have kept its channel, its write not yet seen here (audit RS2).
 */
function setCheckGiven(on: boolean) {
  settings.checkGiven = on;
  saveSettings();
  if (!on) forgetKept();
}
function forgetKept() {
  activity.forgetStored(); // the time of the last payment, kept for the check (viewing-activity.ts)
  const all = () => (tubeMints ? [...tubeMints.payers.values()] : []);
  void checkLaterOff(all()).catch(() => undefined);
  setTimeout(() => void (checkOn() || checkLaterOff(all()).catch(() => undefined)), 3000);
}

function saveSettings() {
  store.set('disabledRelays', [...settings.disabledRelays]);
  store.set('disabledMirrors', [...settings.disabledMirrors]);
  store.set('subs', [...settings.subs]);
  store.set('mode', settings.mode);
  store.set('budget', settings.budget);
  store.set('startUpTo', settings.startUpTo);
  store.set('ahead', settings.ahead);
  store.set('seeders', settings.seeders);
  store.set('seedTokens', settings.seedTokens);
  store.set('checkGiven', settings.checkGiven);
}

/** What this device remembers of paid seeders between viewings (seeder-book.ts): kept here only, sent nowhere. */
const seederBook = new SeederBook({ get: () => store.get<unknown>('seederBook', undefined), set: (d) => store.set('seederBook', d) });

/** Paid seeders seen this session (for the network page), by base URL. */
const seenSeeders = new Map<string, SeedOffer>();

const relayName = (url: string) => config.relays.find((r) => r.url === url)?.name ?? url;
const mirrorName = (url: string) => config.mirrors.find((m) => origin(m.url) === origin(url))?.name ?? (seenSeeders.has(origin(url)) ? `seeder ${seenSeeders.get(origin(url))!.name ?? short(npubEncode(seenSeeders.get(origin(url))!.seller), 14)}` : origin(url));
const enabledRelays = () => config.relays.map((r) => r.url).filter((u) => !settings.disabledRelays.has(u));
// Every signed record read may pin OHTTP gateway keys for the servers it names (GAPS V1).
// Relays are reached through OHTTP gateways unless network privacy is off (nostr-reads.ts).
const relayPool = relayPools(privacy);
const newPool = () => Object.assign(relayPool(enabledRelays()), { onVerified: privacy.learn });
let pool = newPool();
function resetPool() {
  pool.close();
  pool = newPool();
  videos.clear();
}

const videos = new Map<string, { v: VideoInfo; seenOn: string[] }>();
/** Live streams (docs/LIVE.md), shown as videos to the pages that list and play them: `v` from liveAsVideo. */
const lives = new Map<string, { v: VideoInfo; seenOn: string[]; live: LiveInfo }>();
/** A stream in a video's shape: its start record stands where a manifest would; it has no length yet. */
const liveAsVideo = (l: LiveInfo): VideoInfo => ({
  event: l.event,
  address: l.address,
  pubkey: l.pubkey,
  d: l.d,
  title: l.title,
  summary: l.summary,
  publishedAt: l.starts,
  hashtags: l.hashtags,
  duration: 0,
  manifestSha256: l.startSha256,
  manifestUrls: l.startUrls,
  thumbnails: l.image ? [l.image] : [],
  price: l.price,
  priceListed: true,
  keyServer: l.keyServer,
  mint: l.mint,
  commission: l.commission,
});
const isLive = (v: VideoInfo) => v.event.kind === KIND.live;

/** Streams live now on the selected relays, that this site carries. */
async function loadLive(extra: { authors?: string[] } = {}) {
  // (Older pages only for the listing everyone gets: how many pages a channel's read takes would say which channel. Review-dec F8.)
  const res = await pool.query([{ kinds: [KIND.live], '#t': [PPK_TAG], limit: 50, ...(extra.authors ? { authors: extra.authors } : {}) }], undefined, { pages: extra.authors ? 1 : 4 });
  const out: { v: VideoInfo; seenOn: string[]; live: LiveInfo }[] = [];
  for (const ev of res.events) {
    const live = parseLive(ev);
    if (!live) continue;
    const e = { v: liveAsVideo(live), seenOn: res.seenOn.get(ev.id) ?? [], live };
    if (!judgeVideo(site, forSiteRules(e.v)).ok) continue;
    lives.set(live.address, e);
    if (isLiveNow(live)) out.push(e); // (a 'live' that lapsed: a stream that died without saying so)
  }
  await loadProfiles(out.map((e) => e.v.pubkey));
  return out.sort((a, b) => b.v.publishedAt - a.v.publishedAt);
}
const profiles = new Map<string, Profile>();
const serverLists = new Map<string, string[]>();
/** Per mirror: segments served and refused this browsing session, and the last refusal. */
const mirrorStats = new Map<string, { served: number; refused: number; last?: string }>();

async function loadVideos(extra: { authors?: string[]; search?: string; tag?: string } = {}) {
  // A creator who moved to a new key (GAPS D5) is still the same creator: query every key of its chain.
  if (extra.authors) extra = { ...extra, authors: await authorsFor(pool, extra.authors) };
  const filter = { kinds: [KIND.video], '#t': [extra.tag ?? PPK_TAG], limit: 200, ...(extra.authors ? { authors: extra.authors } : {}), ...(extra.search ? { search: extra.search } : {}) };
  const res = await pool.query([filter], undefined, { pages: extra.authors || extra.search || extra.tag ? 1 : 8 });
  const out: { v: VideoInfo; seenOn: string[] }[] = [];
  for (const ev of res.events) {
    const v = parseVideo(ev);
    // The site's own relay already enforces its policy; applying it here too
    // covers sites that read general relays.
    if (!v) continue;
    out.push({ v, seenOn: res.seenOn.get(ev.id) ?? [] });
  }
  // Through creators' key chains: retired keys' later events dropped, re-announced videos replace the old ones.
  const { kept, replaced } = await followCreators(pool, out);
  out.splice(0, out.length, ...kept.filter((e) => judgeVideo(site, forSiteRules(e.v)).ok));
  for (const e of out) videos.set(e.v.address, e);
  for (const [old, e] of replaced) if (out.includes(e)) videos.set(old, e);
  discover.indexVideos(out); // public listings, for search on this device
  await loadProfiles(out.map((e) => e.v.pubkey));
  renderTopics();
  return { list: out.sort((a, b) => b.v.publishedAt - a.v.publishedAt), errors: res.errors };
}

async function loadProfiles(pubkeys: string[]) {
  // Everyone on the page, every time, not only those not seen lately: whether and what the relay is asked
  // depends on the page alone, not on what this browser remembers, which would let its gateway tie this page
  // to earlier ones (review-dec, review-dec2 finding 15). At most what one request holds (pageAuthors), so the
  // number of requests does not tell a busy page from a quiet one (finding 16).
  const all = pageAuthors(pubkeys);
  if (!all.length) return;
  noteProfiles((await pool.query([{ kinds: [KIND.profile, KIND.blossomServers], authors: all }])).events);
}
function noteProfiles(events: NostrEvent[]) {
  for (const ev of events) {
    if (ev.kind === KIND.profile) {
      const p = parseProfile(ev);
      if (p) profiles.set(ev.pubkey, p);
    } else serverLists.set(ev.pubkey, tagValues(ev, 'server').filter((u) => safeUrl(u)));
  }
}

const nameOf = (pk: string) => profiles.get(pk)?.name || `anon·${pk.slice(0, 4)}`;

function avatar(pk: string, size = 36) {
  const hue = parseInt(pk.slice(0, 4), 16) % 360;
  const initials = nameOf(pk)
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
  return h('span', { class: 'avatar', style: `width:${size}px;height:${size}px;background:hsl(${hue} 55% 38%);font-size:${size * 0.38}px` }, initials);
}

/**
 * An <img> that falls through its candidate URLs (skipping mirrors the viewer
 * switched off). Fetched with the page's fetch, which goes through the OHTTP
 * relay (network-privacy.ts), not as a plain image request: otherwise the
 * mirror would see the viewer's address with every thumbnail, and on For you
 * or search results the set of thumbnails shows what the viewer is shown.
 * Loaded only when it comes into view, like loading="lazy".
 */
const thumbObserver = typeof IntersectionObserver === 'function'
  ? new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        thumbObserver?.unobserve(e.target);
        (e.target as HTMLImageElement & { load?: () => void }).load?.();
      }
    }, { rootMargin: '200px' })
  : undefined;
function thumb(v: VideoInfo) {
  const urls = v.thumbnails.map(safeUrl).filter((u): u is string => !!u && !settings.disabledMirrors.has(origin(u)));
  const img = h('img', { alt: '' }) as HTMLImageElement & { load?: () => void };
  const give = () => img.replaceWith(h('div', { class: 'nothumb' }, 'no preview'));
  img.load = async () => {
    for (const url of urls) {
      try {
        const r = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
        const type = r.headers.get('content-type') ?? '';
        if (!r.ok || (type && !type.startsWith('image/'))) continue;
        const blob = await r.blob();
        const src = URL.createObjectURL(blob.type.startsWith('image/') ? blob : new Blob([blob], { type: 'image/jpeg' }));
        img.onload = () => URL.revokeObjectURL(src);
        img.onerror = () => URL.revokeObjectURL(src);
        img.src = src;
        return;
      } catch {
        // next mirror (unreachable, or no OHTTP gateway while OHTTP is required)
      }
    }
    give();
  };
  if (!urls.length) queueMicrotask(give);
  else if (thumbObserver) thumbObserver.observe(img);
  else void img.load();
  return img;
}

// ------------------------------------------------------------------ wallet

/** The wallet and channels in use: the primary mint's, or the mint the video being watched is paid at. */
let wallet: ViewerWallet | undefined;
/** Open payment channels (their keys are money, so they are kept next to the wallet). */
let channels: ChannelPayer | undefined;
/** Money at every mint the site lists (GAPS P6; resilience.ts). */
let tubeMints: TubeMints | undefined;
async function openWallet() {
  try {
    tubeMints = await TubeMints.open(config.mints ?? [config.mint], config.mint);
    ({ wallet, channels } = tubeMints.active());
    // Storage full (audit Q2): say so, plainly, as it happens; the header shows what is not saved yet.
    for (const m of tubeMints.mints)
      tubeMints.wallets.get(m)!.onStorage((problem) => {
        if (problem) alertBar(problem);
        refreshBalance();
      });
    // Nothing is playing yet, so settle every channel left from an earlier
    // visit (e.g. a closed tab): unused prepaid credit and change come back.
    // Busy while it talks to the mint, as a top-up is, not only from when it ends (round 4, finding 11).
    const mints = tubeMints;
    void activity.during(() => mints.settleAll()).then(refreshBalance, () => undefined);
    // Money from the external wallet that an earlier visit could not redeem.
    const pocket = wallet;
    if (Object.keys(localStorage).some((k) => k.startsWith('ppk-from-wallet:'))) void activity.during(() => redeemAllKept(pocket)).then(refreshBalance, () => undefined);
    // Change whose mint retires its keyset within a week (round 3): its own moment waits for a quiet one, which a
    // short visit never has; nothing else brings it back without tying it to this visit, so the viewer decides.
    const urgent = [...tubeMints.payers.values()].reduce((t, p) => t + p.changeUrgent, 0);
    if (urgent) alertBar(`${urgent} sat of change from earlier videos is still on its way back, and its mint retires it within a week: it comes back by itself only while this site is open and no video has played for 10 minutes. "Close all" under Payment channels takes it back now (the mint can then tell those videos and this visit are one viewer's).`);
  } catch {
    wallet = undefined;
  }
  refreshBalance();
}
function refreshBalance() {
  $('balance').textContent = wallet && tubeMints ? tubeMints.balanceText() : 'mint offline';
}
/** Close every channel of a viewing (key server and seeders) and take the change back; logs what came back. */
async function settleViewing(s: KeySession, say?: (msg: string) => void) {
  const r = await s.settleChannels().catch(() => ({ closed: 0, returned: 0, later: 0, peers: [] as string[] }));
  if (r.closed) {
    const to = r.peers.map((u) => `the channel to ${u === s.manifest.keyServer ? 'the key server' : mirrorName(u)}`);
    const back = [r.returned || !r.later ? `${r.returned} sat change back in your wallet` : '', r.later ? `${r.later} sat change comes back later, at a moment of its own` : ''].filter(Boolean).join('; ');
    say?.(`closed ${to.length ? to.join(' and ') : `${r.closed} payment channel${r.closed === 1 ? '' : 's'}`}: ${back}`);
  }
  refreshBalance();
}
// With an external wallet (config.vault), this page is a pocket: it holds only
// what the viewer hands it, and can give the rest back.
const vault = localStorage.getItem('ppkUseVault') === '1' ? safeUrl(config.vault) : undefined;
const topupLabel = vault ? 'Add 50 from your wallet' : 'Top up 100';
$('topup').textContent = topupLabel;
$('topup').addEventListener('click', async (e) => {
  const btn = e.currentTarget as HTMLButtonElement;
  if (!wallet) await openWallet();
  if (!wallet) return;
  btn.disabled = true;
  btn.textContent = vault ? 'Asking your wallet…' : 'Paying invoice…';
  try {
    // A request to the mint like a viewing's: no scheduled sweep or check next to it (viewing-activity.ts).
    await activity.during(async () => {
      if (vault) {
        await takeFromVault(vault, { amount: 50, purpose: `${site.name}: money to watch videos with (it can spend only this)` }, wallet!, refreshBalance);
      } else await wallet!.topUp(100);
    });
  } catch (err) {
    // Paid, not received yet (PaidNotReceived): kept on this device, not failed; its message says so.
    alertBar((err as Error).name === 'PaidNotReceived' ? (err as Error).message : `${vault ? '' : 'Top-up failed: '}${(err as Error).message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = topupLabel;
    refreshBalance();
  }
});
// The button is disabled in the HTML until this handler exists: a click before it would be lost.
($('topup') as HTMLButtonElement).disabled = false;
$('topup').removeAttribute('title');
if (vault) {
  const back = h('button', { class: 'secondary', id: 'return', title: 'Hand everything this site holds back to your wallet (change still on its way back from finished videos comes here at its own moment: return it once it is here)' }, 'Return');
  $('topup').after(back);
  back.addEventListener('click', async () => {
    if (!wallet || !wallet.balance) return;
    back.disabled = true;
    await activity.during(async () => {
      const token = await wallet!.withdraw();
      const r = await vaultRequest(vault, { type: 'deposit', token });
      if (!r.ok) {
        await wallet!.receive(token).catch(() => undefined); // still ours: take it back
        alertBar(`Could not return the money: ${r.error}`);
        return;
      }
      // Change waiting for its own moment is not swept for this: that would show the mint those viewings' change
      // together, and next to this (review 2026-12-23 round 2). It comes here later; the viewer returns it then.
      const waiting = tubeMints?.changePending ?? 0;
      if (waiting) alertBar(`Returned. ${waiting} sat of change from finished videos is still on its way back, each part at its own moment; return it once it is here.`);
    });
    back.disabled = false;
    refreshBalance();
  });
}

function alertBar(text: string) {
  const bar = $('alert');
  bar.textContent = text;
  bar.hidden = false;
  setTimeout(() => (bar.hidden = true), 6000);
}

// ------------------------------------------------------------------ views

const view = $('view');
const show = (...c: Child[]) => view.replaceChildren(...c.filter((x): x is Node | string | number => x !== null && x !== undefined && x !== false).map((x) => (typeof x === 'number' ? String(x) : x)));
let cleanup: (() => void) | undefined;

function card(e: { v: VideoInfo; seenOn: string[] }, compact = false, o: CardOptions = {}) {
  const { v, seenOn } = e;
  const relays = enabledRelays().length;
  return h(
    'a',
    { class: compact ? 'card compact' : 'card', href: `#/${isLive(v) ? 'live' : 'watch'}/${v.pubkey}/${encodeURIComponent(v.d)}` },
    h(
      'div',
      { class: 'thumb' },
      o.preview === false ? h('div', { class: 'nothumb' }, 'preview not fetched') : thumb(v),
      isLive(v) ? h('span', { class: 'dur live' }, 'LIVE') : h('span', { class: 'dur' }, fmtDuration(v.duration)),
      !isLive(v) && sponsors(site, v) ? h('span', { class: 'price free' }, 'Free · ad-supported') : h('span', { class: 'price' }, cardPrice(v)),
    ),
    h(
      'div',
      { class: 'meta' },
      compact ? null : avatar(v.pubkey),
      h(
        'div',
        {},
        h('div', { class: 'title' }, v.title),
        h('div', { class: 'by' }, (!profiles.get(v.pubkey)?.name && o.by) || nameOf(v.pubkey)),
        h('div', { class: 'sub' }, ago(v.publishedAt), ' · ', o.where ?? h('span', { class: seenOn.length < relays ? 'warn' : '' }, `on ${seenOn.length} of ${relays} relays`)),
      ),
    ),
  );
}

function grid(list: { v: VideoInfo; seenOn: string[] }[], empty: string) {
  return list.length ? h('div', { class: 'grid' }, list.map((e) => card(e))) : h('p', { class: 'muted' }, empty);
}

function relayErrors(errors: Map<string, string>) {
  return errors.size ? h('p', { class: 'warn small' }, [...errors].map(([u, e]) => `${relayName(u)}: ${e}. `)) : null;
}

async function home(opts: { tag?: string; search?: string } = {}) {
  show(h('p', { class: 'muted' }, 'Asking relays…'));
  const [{ list, errors }, onAir] = await Promise.all([loadVideos(opts), opts.search || opts.tag ? Promise.resolve([]) : loadLive().catch(() => [])]);
  const heading = opts.search ? `Results for “${opts.search}”` : opts.tag ? `#${opts.tag}` : 'Latest videos';
  show(
    h('h1', {}, heading),
    h(
      'p',
      { class: 'muted small' },
      `${site.tagline} Assembled in your browser from ${enabledRelays().length} relay${enabledRelays().length === 1 ? '' : 's'}; newest first. `,
      h('a', { href: '#/site' }, `What ${site.name} carries`),
      ' · ',
      h('a', { href: '#/about' }, 'How discovery works'),
    ),
    relayErrors(errors),
    onAir.length ? h('section', { class: 'live-now' }, h('h2', {}, 'Live now'), grid(onAir, '')) : null,
    grid(list, opts.search ? 'Nothing matched. (Relays that support NIP-50 search the text; others are filtered here.)' : 'No videos found on the selected relays.'),
  );
}

async function subscriptions() {
  if (!settings.subs.size) {
    show(h('h1', {}, 'Subscriptions'), h('p', { class: 'muted' }, 'You are not subscribed to anyone yet. Subscriptions are kept only in this browser: no server knows whom you follow.'));
    return;
  }
  show(h('p', { class: 'muted' }, 'Asking relays…'));
  // Asked for every video and filtered here, so relays can't tell whom you follow (GAPS D3).
  const all = await loadVideos();
  const subs = new Set([...settings.subs].map((p) => identities.identityOf(p)));
  const { list, errors } = { ...all, list: all.list.filter((e) => subs.has(identities.identityOf(e.v.pubkey))) };
  show(
    h('h1', {}, 'Subscriptions'),
    h('p', { class: 'muted small' }, 'Stored only in this browser. Relays are asked for every video, the same request as the home page, so they cannot tell whom you follow.'),
    relayErrors(errors),
    grid(list, 'No videos yet from the creators you follow.'),
  );
}

function subscribeButton(pk: string) {
  const btn = h('button', { class: 'subscribe' });
  const paint = () => {
    const on = settings.subs.has(pk);
    btn.textContent = on ? 'Subscribed' : 'Subscribe';
    btn.classList.toggle('on', on);
  };
  btn.onclick = () => {
    if (settings.subs.has(pk)) settings.subs.delete(pk);
    else settings.subs.add(pk);
    saveSettings();
    paint();
  };
  paint();
  return btn;
}

async function channel(pk: string) {
  show(h('p', { class: 'muted' }, 'Asking relays…'));
  const { list, errors } = await loadVideos({ authors: [pk] });
  await loadProfiles([pk]);
  const p = profiles.get(pk);
  show(
    h(
      'div',
      { class: 'channel-head' },
      avatar(pk, 72),
      h('div', {}, h('h1', {}, nameOf(pk)), h('div', { class: 'muted small mono' }, npubEncode(pk)), h('p', {}, p?.about ?? '')),
      subscribeButton(pk),
    ),
    h('p', { class: 'muted small' }, `Hosts video on: ${(serverLists.get(pk) ?? []).map(mirrorName).join(', ') || 'unknown'}. Anyone can mirror it elsewhere.`),
    relayErrors(errors),
    grid(list, 'No videos found from this creator on the selected relays.'),
  );
}

// ------------------------------------------------------------------ watch

async function fetchManifest(v: VideoInfo, log: (s: string, cls?: string) => void): Promise<{ manifest: Manifest; url: string } | string> {
  const candidates = [
    ...v.manifestUrls,
    ...(serverLists.get(v.pubkey) ?? []).map((s) => `${s.replace(/\/$/, '')}/${v.manifestSha256}.json`),
  ]
    .map(safeUrl)
    .filter((u): u is string => !!u && !settings.disabledMirrors.has(origin(u)));
  for (const url of [...new Set(candidates)]) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        log(`manifest: ${mirrorName(url)} refused (${res.status} ${res.headers.get('X-Reason') ?? ''})`, 'bad');
        continue;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (sha256Hex(bytes) !== v.manifestSha256) {
        log(`manifest: ${mirrorName(url)} served different bytes than the creator announced; skipped`, 'bad');
        continue;
      }
      const check = verifyManifest(JSON.parse(new TextDecoder().decode(bytes)) as SignedManifest);
      if (!check.ok) return `manifest rejected: ${check.reason}`;
      log(`manifest from ${mirrorName(url)}: hash matches the signed announcement`, 'ok');
      return { manifest: check.manifest, url };
    } catch (e) {
      log(`manifest: ${mirrorName(url)} unreachable (${(e as Error).message})`, 'bad');
    }
  }
  return 'no mirror could serve the manifest';
}

/** What a viewer knows of a stream: entries `first` … `next − 1` are checked and in the manifest view. */
interface LiveState {
  start: LiveStart;
  first: number;
  next: number;
  /** Segments in all, once the end record is in. */
  total?: number;
  /** Every entry is in: the playlist ends, and the viewing can settle at its last key. */
  ended: boolean;
  /** When the newest entry was made (the creator's clock), and the key server's time when it said so. */
  newestMadeAt?: number;
  serverNow?: number;
}

/** "12 s", "3 min": a short span for labels. */
const span = (sec: number) => (sec < 90 ? `${Math.round(sec)} s` : `${Math.round(sec / 60)} min`);

/** An entry or end record that fails its check: the window is not trusted, and nothing more is bought. */
class LiveRejected extends Error {}

/**
 * The next entries of a stream from the key server its start record names
 * (through OHTTP when on, as its keys are), each checked before it is used.
 * Without `from`: the newest few, where a viewer who just arrived starts.
 */
async function liveFetch(m: Manifest, st: LiveState, from: number | undefined, add: (seg: ReturnType<typeof liveSegment>) => void, signal?: AbortSignal) {
  const res = await fetch(`${m.keyServer}/live/${m.contentId}${from === undefined ? '' : `?from=${from}`}`, { credentials: 'omit', signal });
  if (!res.ok) throw new Error(`the key server answered ${res.status}`);
  // Its clock, not this device's, to judge how old the newest segment is (a device's clock may be off).
  const date = Date.parse(res.headers.get('Date') ?? '');
  st.serverNow = Number.isFinite(date) ? date / 1000 : Date.now() / 1000;
  const w = (await res.json()) as LiveWindow;
  // Given up while its answer was read (an aborted request's body may already be in): it changes nothing. What
  // follows is synchronous (review round 4).
  if (signal?.aborted) throw signal.reason;
  for (const e of w.entries ?? []) {
    const ok = verifyLiveEntry(e, st.start);
    if (!ok.ok) throw new LiveRejected(`segment entry ${e?.body?.index}: ${ok.reason}`);
    if (from === undefined && st.next === 0 && st.first === 0) st.first = st.next = ok.value.index;
    if (ok.value.index < st.next) continue; // already have it
    // Out of order, or with a gap: not a window the packager writes (review C5).
    if (ok.value.index !== st.next) throw new LiveRejected(`entries skip from ${st.next} to ${ok.value.index}`);
    add(liveSegment(ok.value, st.start));
    st.next++;
    st.newestMadeAt = ok.value.madeAt;
  }
  if (w.end) {
    const end = verifyLiveEnd(w.end, st.start);
    if (!end.ok) throw new LiveRejected(`end record: ${end.reason}`);
    st.total = end.value.segments;
  }
  st.ended = st.total !== undefined && st.next >= st.total;
}

/** A stream's start record (pinned by hash in the announcement, as a video's manifest is), then its newest entries. */
async function fetchLive(v: VideoInfo, log: (s: string, cls?: string) => void): Promise<{ manifest: Manifest; url: string; stream: LiveState } | string> {
  const candidates = [...v.manifestUrls, ...(serverLists.get(v.pubkey) ?? []).map((s) => `${s.replace(/\/$/, '')}/${v.manifestSha256}.json`)]
    .map(safeUrl)
    .filter((u): u is string => !!u && !settings.disabledMirrors.has(origin(u)));
  for (const url of [...new Set(candidates)]) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        log(`start record: ${mirrorName(url)} refused (${res.status})`, 'bad');
        continue;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (sha256Hex(bytes) !== v.manifestSha256) {
        log(`start record: ${mirrorName(url)} served different bytes than the creator announced; skipped`, 'bad');
        continue;
      }
      const check = verifyLiveStart(JSON.parse(new TextDecoder().decode(bytes)) as Signed<LiveStart>);
      if (!check.ok) return `start record rejected: ${check.reason}`;
      if (check.value.streamId !== v.d) return 'the start record is of another stream than the announcement'; // (review C8)
      log(`start record from ${mirrorName(url)}: hash matches the signed announcement`, 'ok');
      const manifest = liveManifest(check.value);
      const stream: LiveState = { start: check.value, first: 0, next: 0, ended: false };
      try {
        await liveFetch(manifest, stream, undefined, (seg) => void (manifest.segments[seg.index] = seg));
      } catch (e) {
        return `the stream's entries: ${(e as Error).message}`;
      }
      if (stream.next === 0) return 'the stream has no segments yet';
      // Nothing is bought of a stream that has ended or stopped: what it would sell is its last few segments, old
      // (review M2: a stream that died without its end record stays announced for a while).
      if (stream.total !== undefined) return `this stream has ended (${stream.total} segments). Replays are not offered yet`;
      const age = (stream.serverNow ?? 0) - (stream.newestMadeAt ?? 0);
      if (age > liveStaleSeconds(stream.start)) return `this stream has stopped: its newest segment was made ${span(age)} ago, and it has not said it ended`;
      log(`joined the stream at segment ${stream.first} (${stream.next - stream.first} ready)`, 'ok');
      return { manifest, url, stream };
    } catch (e) {
      log(`start record: ${mirrorName(url)} unreachable (${(e as Error).message})`, 'bad');
    }
  }
  return 'no mirror could serve the start record';
}

/** Bumped at each navigation: a watch page still loading when the viewer moved on stops at its next step (review P1). */
let navigation = 0;
/** "Keep watching" a stream: the keys already bought, for the next viewing of it (a segment is never paid twice). */
let carried: { address: string; keys: Map<number, ArrayBuffer> } | undefined;

async function watch(pk: string, d: string, live = false) {
  const nav = navigation;
  const gone = () => nav !== navigation;
  const address = `${live ? KIND.live : KIND.video}:${pk}:${d}`;
  const known = () => (live ? lives : videos).get(address);
  let entry = known();
  show(h('p', { class: 'muted' }, 'Loading…'));
  // (Not asked again when known from the listing, as for a video: asking the relay for this creator now would tell
  // it which stream was opened. Whether the stream has ended comes from its signed window.)
  if (!entry) {
    await (live ? loadLive({ authors: [pk] }) : loadVideos({ authors: [pk] }));
    if (gone()) return; // (the viewer moved on: this page draws nothing over the next)
    entry = known() ?? (live ? undefined : discover.fromIndex(address)); // (from the downloaded index only if no relay has it now)
  }
  if (!entry) {
    show(h('p', { class: 'warn' }, `This ${live ? 'stream' : 'video'} was not found on the selected relays.`));
    return;
  }
  const { v, seenOn } = entry;
  if (!live) discover.watched(v); // kept only if the viewer keeps a history, and only in this browser
  // An old link to a creator's retired key opens the successor's announcement (GAPS D5).
  pk = v.pubkey;
  privacy.focus(pk); // where signed records disagree about a server's OHTTP key, this creator's count
  await loadProfiles([pk]);
  if (gone()) return;
  const moved = identities.note(pk);

  // No controls until the player is ready (manifest, wallet, mint and stream attached): a play
  // pressed earlier can be lost outright, because attaching the stream resets the element and
  // drops its queued play event. Controls appear with data-ready once playing will work.
  const video = h('video', { playsinline: '' }) as HTMLVideoElement;
  let wantPlay = false; // a play that got through anyway (a script calling play() early)
  video.addEventListener('play', () => (wantPlay = true), { once: true });
  const strip = h('div', { class: 'strip' });
  const status = h('div', { class: 'status' }, 'Loading the player…');
  /** The question before a first payment that the viewer has to agree to (start-gate.ts). */
  const askBox = h('div', { class: 'ask-start', hidden: '' });
  /** Quality: automatic (hls.js picks by measured bandwidth) or fixed. Filled in once the manifest is known. */
  const quality = h('select', { class: 'quality', title: 'Quality. Every quality uses the same keys: switching never buys a key twice.', hidden: true }) as HTMLSelectElement;
  const log = h('ol', { class: 'log' });
  const ledger = h('dl', { class: 'ledger' });
  const checks = h('ul', { class: 'checks' });
  /** The creator's retained seeders and their record (docs/RETAINERS.md); empty if it has none. */
  const deliveryBox = h('div', {});
  const addLog = (text: string, cls = '') => log.prepend(h('li', { class: cls }, `${new Date().toLocaleTimeString()}  ${text}`));
  const check = (ok: boolean | null, ...text: Child[]) => checks.append(h('li', { class: ok === null ? '' : ok ? 'ok' : 'bad' }, ok === null ? '• ' : ok ? '✓ ' : '✗ ', ...text));

  const missing = enabledRelays().filter((r) => !seenOn.includes(r));
  check(true, 'Announcement signed by ', h('a', { href: `#/c/${pk}` }, nameOf(pk)), ` (${short(npubEncode(pk), 16)})`);
  if (moved) check(moved.ok, moved.text);
  check(
    missing.length ? null : true,
    seenOn.length ? `Found on ${seenOn.map(relayName).join(', ')}` : 'Found in the downloaded search index',
    missing.length ? `; not returned by ${missing.map(relayName).join(', ')}` : '',
  );

  const sponsored = !live && sponsors(site, v); // (a site's sponsorship is per video)
  const terms = discover.referral(v, commissionTerms(site, v)); // the site, or a curator if the viewer chose to credit them
  const ad = sponsored && site.sponsor?.ad ? h('div', { class: 'ad', hidden: '' }) : null;

  const chatBox = h('section', { class: 'chat' });
  let stopChat = () => {};
  const commentsBox = h('section', { class: 'comments' });
  const upNext = h('aside', { class: 'upnext' }, h('h3', {}, 'More videos'));
  for (const e of [...videos.values()].filter((e) => e.v.address !== address).sort((a, b) => b.v.publishedAt - a.v.publishedAt).slice(0, 8)) upNext.append(card(e, true));

  show(
    h(
      'div',
      { class: 'watch' },
      h(
        'div',
        { class: 'primary' },
        h('div', { class: 'player' }, video, ad),
        strip,
        quality,
        status,
        askBox,
        h('h1', { class: 'vtitle' }, v.title),
        h(
          'div',
          { class: 'channel-row' },
          h('a', { href: `#/c/${pk}`, class: 'who' }, avatar(pk, 40), h('div', {}, h('div', { class: 'name' }, nameOf(pk)), h('div', { class: 'muted small' }, profiles.get(pk)?.about ?? ''))),
          subscribeButton(pk),
        ),
        h(
          'div',
          { class: 'desc' },
          h(
            'div',
            { class: 'small strong' },
            live ? `Live · started ${ago(v.publishedAt)} · ` : `${ago(v.publishedAt)} · ${fmtDuration(v.duration)} · `,
            sponsored
              ? h('span', { class: 'freebadge' }, `Free to watch: ${site.name} pays the creator${v.priceListed ? ` ${perMinute(v)} ${v.price.unit}/min` : ''}`)
              : v.priceListed ? `${v.price.amount} ${v.price.unit} per ${v.price.perSeconds} s (${perMinute(v)} ${v.price.unit}/min${live ? '' : `, about ${totalPrice(v)} ${v.price.unit} for all of it`})` : cardPrice(v),
          ),
          h('p', {}, v.summary),
          h('div', {}, v.hashtags.map((t) => h('a', { class: 'tag', href: `#/t/${encodeURIComponent(t)}` }, `#${t}`))),
        ),
        chatBox,
        h('div', { class: 'panels' }, h('details', { class: 'panel', open: '' }, h('summary', {}, 'Why you can trust what plays'), checks, deliveryBox), h('div', { class: 'panel' }, h('h3', {}, 'This viewing'), ledger, log)),
        commentsBox,
      ),
      upNext,
    ),
  );
  void loadComments(v, commentsBox);

  const refreshLedger = () => {
    ledger.replaceChildren(
      ...(
        [
          ['Keys bought', String(session?.keys.size ?? 0)],
          ...(sponsored ? [[`Paid by ${site.name}`, `${session?.sponsored ?? 0} sat`] as const] : []),
          ['Paid by you to the creator', `${(session?.spent ?? 0) - (session?.bandwidth ?? 0) - (session?.seedFees ?? 0)} sat`],
          ...(session?.bandwidth ? [['Paid to seeders for bandwidth', `${session.bandwidth} sat`] as const] : []),
          ...(session?.seedFees ? [['Mint fees for seeder tokens (in your budget)', `${session.seedFees} sat`] as const] : []),
          ['Your total incl. mint fees', `${session?.cost ?? 0} sat`],
          ...(session?.inChannels ? [['Waiting in a channel (comes back)', `${session.inChannels} sat`] as const] : []),
          [`Commission to ${terms.to}`, terms.percent > 0 ? `${fmtMsat(session?.commissionMsat ?? 0)} (${terms.percent}%)` : 'none'],
          ['Your wallet', wallet ? `${wallet.balance} sat` : '–'],
        ] as const
      ).flatMap(([k, val]) => [h('dt', {}, k), h('dd', {}, val)]),
    );
    refreshBalance();
  };
  let session: KeySession | undefined;
  refreshLedger();

  const got = live ? await fetchLive(v, addLog) : await fetchManifest(v, addLog);
  if (gone()) return;
  if (typeof got === 'string') {
    check(false, got);
    status.textContent = `Cannot play: ${got}`;
    status.classList.add('bad');
    return;
  }
  const { manifest: m, url: manifestUrl } = got;
  const stream: LiveState | undefined = (got as { stream?: LiveState }).stream;
  check(
    true,
    stream
      ? `Start record matches the hash in the announcement, and its signature is valid; each segment's entry is signed by the same key and checked as it arrives`
      : `Manifest matches the hash in the announcement, and its signature is valid`,
  );
  // A stream is not paid by prepaid batch: a batch covers the rest of what is watched, and a stream has no
  // rest to bound it; its unused keys, locked to the creator, could not come back (review M1). Per segment
  // instead, the default: channels stay the viewer's own choice (privacy first; review round 2).
  const mode = stream && settings.mode === 'locked' ? 'online' : settings.mode;
  if (stream) {
    const S = stream.start.segmentSeconds;
    check(
      null,
      [
        `Live: keys are bought as the stream is made, from where you joined (segment ${stream.first}).`,
        settings.mode === 'locked' ? 'Prepaid batches are not used for streams (their unused keys could not come back): paying per segment instead.' : '',
        mode === 'channel'
          ? `Leaving it for another page here settles its channel and brings the change back; closing the tab mid-stream gives what is left in the channel, up to ${CHANNEL_SEGMENTS} keys' worth (about ${span(CHANNEL_SEGMENTS * S)} of the stream), to the creator, as for a video left part-way.`
          : 'Each key is paid on its own, so leaving costs nothing more.',
        `Your budget of ${settings.budget} ${m.unit} covers about ${span(Math.floor(settings.budget / Math.max(1, stream.start.price)) * S)}; then you can choose to keep watching.`,
        'The key server sees when you joined and left, as it does for a video.',
      ]
        .filter(Boolean)
        .join(' '),
    );
  }
  // A minimum to start (lib/min-buy.ts): what the first payment is, wherever in the video it starts first (or in the stream).
  const least = stream ? channelStart(m, stream.first, stream.start.price) : channelStart(m, 0);
  const needsChannel = !!stream && mode !== 'channel';
  if (least)
    check(
      null,
      `${nameOf(pk)} asks at least ${least.need} ${m.unit} to start, the same for everybody (it is in what was signed). It pays for the first keys, and does not come back if you stop early. ${
        stream ? 'Such a stream is sold by payment channel only.' : mode === 'channel' ? 'A new channel, about once a minute or later, begins with a payment like it.' : 'What follows is paid in steps of about as much, within your budget.'
      } Your setting: up to ${settings.startUpTo} ${m.unit} without asking.`,
    );
  const gate = new StartGate(
    () => ({ auto: settings.startUpTo, budget: settings.budget }),
    (q) => {
      askBox.hidden = !q;
      if (!q) return askBox.replaceChildren();
      askBox.replaceChildren(
        h('div', {}, `${nameOf(pk)} asks at least ${q.amount} ${m.unit} to start this ${stream ? 'stream' : 'video'}. It does not come back, also if you stop early. Nothing is paid until you agree.`),
        ...(q.byChannel
          ? [h('div', { class: 'small' }, 'It is sold by payment channel only, and you pay another way. By channel, the key server sees that the keys of this viewing are bought by one viewer, and the mint sees the channel open and close. It links no other viewing. This is for this stream alone: your setting stays as it is.')]
          : []),
        h('button', { class: 'agree-start', onclick: () => (gate.yes(q.amount, q.byChannel), void video.play().catch(() => undefined)) }, `${q.byChannel ? 'Use a channel here, and pay' : 'Pay'} ${q.amount} ${m.unit} to start`),
      );
      status.textContent = `Waiting for you: ${q.amount} ${m.unit} at least to start.`;
    },
  );
  const maxPrice = stream ? stream.start.price : Math.max(...m.segments.map((s) => s.price));
  const priced = priceCheck(v, maxPrice, m.unit);
  check(priced.ok, priced.text);
  if (priced.ok === false) return;
  check(null, `Keys come from the creator’s own key server (${m.keyServer}); it is paid in ecash and never learns who you are`);
  check(null, 'Each encrypted segment is checked against its hash before paying, and each key against the decrypted result before playing');
  check(null, sponsored ? `${site.name} pays for this video${site.sponsor?.ad ? ' and shows a short ad first' : ''}; if its budget runs out, you pay` : 'You pay the creator directly');
  check(null, `Commission: ${terms.percent > 0 ? `${terms.percent}% of each payment goes to ${terms.to}, out of the creator's share` : 'none'} (${terms.why})`);

  if (!wallet) await openWallet();
  if (gone()) return;
  if (!wallet) {
    status.textContent = 'No wallet: the mint is not reachable.';
    status.classList.add('bad');
    return;
  }
  // Pay at a mint the creator accepts: the preferred one, else the one holding most (GAPS P6).
  const pick = await tubeMints!.pickFor(m, stream?.start.price);
  if (gone()) return;
  if (typeof pick === 'string') {
    check(false, pick);
    return;
  }
  ({ wallet, channels } = pick);
  if (tubeMints!.mints.length > 1) check(null, pick.why);
  if (m.chat) {
    stopChat = mountChat(chatBox, m, { wallet: () => wallet, budget: () => settings.budget, spent: () => session?.cost ?? 0, creator: nameOf(pk), live: !!stream, paid: refreshLedger });
    cleanup = stopChat; // (until the player is ready: then below)
  }

  // Mirror order: the creator's servers and the announced locations, minus
  // anything switched off; mirrors that refused earlier go to the back.
  const mirrorBases = [...new Set([...(serverLists.get(pk) ?? []), ...announcedOrigins(v)].map(origin))].filter((o) => safeUrl(o));
  const penalty = new Map<string, number>();
  const sources = (i: number, level: number) =>
    mirrorBases
      .filter((b) => !settings.disabledMirrors.has(b))
      .sort((a, b) => (penalty.get(a) ?? 0) - (penalty.get(b) ?? 0))
      .map((b) => `${b}/${segmentAt(m, level, i)!.cipherSha256}`);

  /** A cell per segment (a stream's grow as its entries arrive, from where the viewer joined). */
  const cells = new Map<number, HTMLElement>();
  const addCell = (i: number) => {
    const c = h('i', { class: 'cell pending', title: `segment ${i}: not bought` });
    cells.set(i, c);
    strip.append(c);
  };
  for (let i = stream?.first ?? 0; i < m.segments.length; i++) addCell(i);
  /** A viewing cut short gives what is left in its channels to the creator (give-away.ts): made ready as it plays, sent as the page goes. */
  let giveAway: GiveAway | undefined;
  /** Settle this viewing's channels (once), then take the give-away off pagehide. Set once the session exists. */
  let settleOnce: (() => Promise<void>) | undefined;
  /** This viewing, for the opt-in check's idea of busy (viewing-activity.ts, audit S4). */
  const viewingId = crypto.randomUUID();
  const onEvent = (e: SessionEvent) => {
    if (e.type === 'channel' || (e.type === 'segment' && e.state === 'verified')) void giveAway?.arm();
    // A payment of this viewing (a key, a channel or a prepaid batch, a seeder's segment): in progress, paused or not.
    if ((e.type === 'segment' && (e.state === 'paying' || e.state === 'verified')) || e.type === 'channel' || e.type === 'prepaid' || e.type === 'at-mint' || (e.type === 'mirror' && e.paid)) activity.active(viewingId);
    // Every key bought: settle now, a buffer's length before the video ends, not at its end. A tab closed while
    // the close is under way loses that channel's change (the give-away comes after the close has begun: review
    // C1), and the viewer is less likely to close it now than in the seconds after the end.
    // (A stream: once it has ended and its last key is bought.)
    if (e.type === 'segment' && e.state === 'verified' && session && (stream ? stream.ended && session.keys.has(stream.next - 1) : session.keys.size === m.segments.length)) void settleOnce?.();
    if (e.type === 'segment') {
      const cell = cells.get(e.index);
      if (cell) {
        cell.className = `cell ${e.state}`;
        cell.title = `segment ${e.index}: ${e.state}${e.detail ? ` (${e.detail})` : ''}`;
      }
      if (e.state === 'verified') addLog(`segment ${e.index}: ${/^(paid by|already paid)/.test(e.detail ?? '') ? e.detail : `you paid ${e.detail}`}, key verified (${e.ms?.toFixed(0)} ms)`, 'ok');
      if (e.state === 'failed') addLog(`segment ${e.index}: ${e.detail}`, 'bad');
      if (e.state === 'fetching' && e.detail) status.textContent = `Buffering segment ${e.index}: ${e.detail}. Waiting for a free mirror${settings.seeders && (mode === 'channel' || (mode === 'online' && settings.seedTokens)) ? ' or a seeder' : ''}…`;
    } else if (e.type === 'busy') {
      announceDemand();
      void lateRetainers();
    } else if (e.type === 'mirror' && e.later) {
      if (e.detail) addLog(`segment ${e.index}: ${mirrorName(e.url)}: ${e.detail}`, /taken back after all/.test(e.detail) ? 'ok' : 'bad'); // an earlier token's outcome
    } else if (e.type === 'mirror') {
      const b = origin(e.url);
      const s = mirrorStats.get(b) ?? { served: 0, refused: 0 };
      if (e.ok) s.served++;
      else {
        s.refused++;
        s.last = e.detail;
        penalty.set(b, (penalty.get(b) ?? 0) + 1);
        if (!(e.busy && s.refused > 1)) addLog(`segment ${e.index}: ${mirrorName(e.url)} refused (${e.detail}); trying the next source`, 'bad'); // busy: said once
      }
      mirrorStats.set(b, s);
      if (e.ok) addLog(`segment ${e.index}: encrypted bytes from ${mirrorName(e.url)}${e.how === 'ticket' ? ', for a ticket (paid ahead by the creator)' : ''}${e.paid ? `, bought for ${e.paid} sat ${e.how === 'token' ? 'with a fresh ecash token' : 'by channel signature'}` : ''}${e.detail ? `; ${e.detail}` : ''}, hash ok`, e.paid ? 'ok' : '');
    } else if (e.type === 'sponsor-declined') {
      addLog(`${site.name} stopped paying (${e.reason}); you pay from here`, 'bad');
      status.textContent = `${site.name} stopped paying: ${e.reason}. Your wallet pays from here.`;
    } else if (e.type === 'channel') {
      addLog(`opened a payment channel to ${nameOf(pk)}: up to ${e.capacity} sat, one mint swap; from here each key costs a signature, no mint call`, 'ok');
    } else if (e.type === 'release') {
      addLog(`buying keys as shares from release agents (${e.reason}): any ${e.threshold} of ${e.agents}; each share is useless alone, and a wrong one is caught by the manifest hash`, 'ok');
    } else if (e.type === 'prepaid') {
      addLog(`prepaid ${e.count} ${session?.opts.release && (session.opts.release.prefer || !session.keys.size) ? 'shares' : 'keys'} (${e.amount} sat) in one swap, locked so only the payee can redeem them (refundable to you after an hour)`, 'ok');
    } else if (e.type === 'stopped') {
      status.textContent = `Stopped: ${e.reason}`;
      status.classList.add('bad');
      hls.stopLoad();
      // A stream bought nothing more from here: its channel settles now, its change back, not left to a closed tab.
      if (stream) void settleOnce?.();
      // A stream has no end to bound the budget: the viewer chooses to go on (review C1). A new viewing,
      // from the newest segment, with the keys bought so far. (The key server can tell it follows on.)
      if (stream && !stream.ended && /\bbudget of \d+ \S+ reached/.test(e.reason))
        status.append(
          ' ',
          h(
            'button',
            { class: 'keep-watching', onclick: () => ((carried = { address: v.address, keys: new Map(session?.keys) }), void route()) },
            `Keep watching: another ${settings.budget} ${m.unit}`,
          ),
        );
    }
    refreshLedger();
  };
  // Paid seeders: anyone may offer this video's encrypted segments for a
  // price. Used only when no free mirror can serve a segment; their bytes are
  // checked against the manifest like any mirror's.
  const offers = new Map<string, SeedOffer>();
  const noteOffer = (ev: NostrEvent) => {
    const o = parseSeedOffer(ev);
    if (!o || o.unit !== m.unit || o.mint !== wallet!.mintUrl || !safeUrl(o.url)) return void offers.delete(ev.pubkey);
    if (!offers.has(o.seller)) addLog(`${mirrorName(o.url) === origin(o.url) ? `seeder ${o.name ?? short(npubEncode(o.seller), 14)}` : mirrorName(o.url)} offers this video at ${o.price} ${o.unit} per segment`);
    offers.set(o.seller, o);
    seenSeeders.set(origin(o.url), o);
  };
  // (Not for a stream: no seeder offers one, and the query would tell the relay which stream is watched. Review P3.)
  const stopOffers = stream ? () => undefined : pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [v.manifestSha256] }], noteOffer);
  const seederList = () =>
    settings.seeders
      ? [...offers.values()]
          .filter((o) => o.expires > Date.now() / 1000 && o.price <= maxPrice)
          .map((o) => ({ o, r: Math.random() }))
          .sort((a, b) => a.o.price - b.o.price || a.r - b.r) // cheapest; ties spread at random
          .map(({ o }) => ({ url: o.url, price: o.price }))
      : [];
  let lastWant = 0;
  const announceDemand = () => {
    // (At most one per poll: through OHTTP a post goes with the next poll of the offers, so it adds no request. Review-dec F4.)
    if (stream || Date.now() - lastWant < NOSTR_POLL_MS) return;
    lastWant = Date.now();
    // Signed by a throwaway key: says "this video is wanted", not who wants it.
    // Mined in a worker first: seeders count it only with proof of work (GAPS D8). Not sent if the viewer has moved on by then.
    const page = pool.pageToken();
    void powFor(KIND.want, enabledRelays(), site.spam?.pow?.want)
      .then((bits) => signWithWork(wantTemplate(v.manifestSha256, mirrorBases), bytesToHex(generateSecretKey()), bits))
      .then((ev) => pool.publish(ev, undefined, page))
      .catch(() => undefined);
    addLog('free mirrors are busy: told seeders this video is in demand (anonymous note)', 'bad');
  };

  // Release agents holding shares of the keys, if the creator entrusted them: the
  // fallback when the creator's key server is down or blocked. Terms count only
  // from the video's own author.
  // (Not for a stream: its keys are made as it goes, and no agent holds them. Review P3.)
  // Seeders the creator pays ahead (docs/RETAINERS.md): its signed list, and its record of what they delivered.
  // (For a stream, those of all of this creator's streams are asked for: the query does not name the one.)
  const askRetainers = async () =>
    (await pool.query([listFilter(pk, stream ? undefined : m.contentId)], undefined, { waited: true }).catch(() => ({ events: [] as NostrEvent[] }))).events
      .sort((a, b) => b.created_at - a.created_at)
      .map((e) => parseRetainerList(e))
      .find((l) => l?.creator === pk && l.manifestSha256 === v.manifestSha256 && l.contentId === m.contentId);
  let retainers = await askRetainers();
  let askedRetainers = Date.now();
  if (gone()) return void stopOffers();
  let retained: { seller: string; url: string }[] = [];
  const useRetainers = () => {
    retained = (retainers?.retained ?? []).filter((x) => safeUrl(x.url)).map(({ seller, url }) => ({ seller, url }));
    if (!retained.length) return;
    addLog(`${retained.length === 1 ? 'a seeder is' : `${retained.length} seeders are`} paid ahead by the creator: with each key you buy comes a ticket for one segment at one of them, which cannot be traced to the purchase`);
    void pool.query([recordFilter(pk, stream ? undefined : v.manifestSha256)]).then(({ events }) => {
      const hist = readHistory(events, pk, v.manifestSha256);
      deliveryBox.replaceChildren(
        h('div', { class: 'small strong' }, 'Seeders this creator retains'),
        ...retainers!.retained.map((x) => {
          const t = hist.sellers.get(x.seller);
          return h('div', { class: 'small' }, `${x.name ?? short(npubEncode(x.seller), 14)}: ${t ? `${t.delivered} segment${t.delivered === 1 ? '' : 's'} delivered for viewers’ tickets, passed ${t.passed} of ${t.tests} secret tests` : 'no record yet'}`);
        }),
        h('div', { class: hist.complete ? 'muted small' : 'small bad' }, hist.complete ? `${hist.records.length} signed record${hist.records.length === 1 ? '' : 's'}, unbroken${hist.first ? ` since number ${hist.first} (the sums before that are the creator's word here: relays send only the newest)` : ''}. The creator counts; each delivery is backed by a ticket anyone can check.` : `The record does not add up: ${hist.problems.join('; ')}.`),
      );
    }).catch(() => undefined);
  };
  useRetainers();
  /** A stream may be joined before its creator has retained anyone: asked again when the mirrors are busy, a minute apart at least. */
  const lateRetainers = async () => {
    if (!stream || retained.length || Date.now() - askedRetainers < 60_000) return;
    askedRetainers = Date.now();
    const l = await askRetainers();
    if (!l || gone() || !session) return;
    retainers = l;
    useRetainers();
    if (retained.length) session.opts.retained = { creator: pk, ticketKey: l.ticketKey, sellers: retained };
  };
  const releaseEv = stream
    ? undefined
    : (await pool.query([{ kinds: [KIND.keyRelease], authors: [pk], '#d': [m.contentId] }], undefined, { waited: true }).catch(() => ({ events: [] as NostrEvent[] }))).events.sort((a, b) => b.created_at - a.created_at)[0];
  // The viewer moved on while this page loaded: it starts nothing (no session, no polling, no cleanup of the next page's).
  if (gone()) return void stopOffers();
  const release = releaseEv ? parseKeyRelease(releaseEv) : undefined;
  const preferAgents = localStorage.getItem('ppkPreferAgents') === '1';
  if (release)
    addLog(`keys are also held by ${release.agents.length} release agents (any ${release.threshold} can release one${preferAgents ? '; you chose to buy from them' : ', used if the key server is unreachable'})`);
  session = new KeySession(m, manifestUrl, wallet, {
    live: !!stream,
    release: release && release.author === pk ? { terms: release, author: pk, prefer: preferAgents } : undefined,
    budget: settings.budget,
    mode,
    approveStart: (amount, byChannel) => gate.approve(amount, byChannel),
    channels,
    aheadSegments: settings.ahead,
    onEvent,
    sources,
    seeders: seederList,
    seederBook,
    ...(retained.length && { retained: { creator: pk, ticketKey: retainers!.ticketKey, sellers: retained } }),
    seedPayer: channels,
    seedTokens: settings.seedTokens,
    relayed: privacy.mode !== 'off',
    referral: terms.percent > 0 ? { pubkey: terms.pubkey, percent: terms.percent } : undefined,
    sponsor: sponsored
      ? async (index) => {
          const r = await fetch('/api/sponsor', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: v.address, index }) });
          const body = (await r.json()) as { key?: string; paid?: number; credited?: number; error?: string };
          if (!r.ok || !body.key) return { refused: body.error ?? `HTTP ${r.status}` };
          return { key: Uint8Array.from(atob(body.key), (c) => c.charCodeAt(0)).buffer, paid: body.paid ?? 0, credited: body.credited ?? 0 };
        }
      : undefined,
  });
  const s = session;
  /** Asked as the page opens, not only at play; the site asks nothing of the viewer while it pays itself. */
  if (least && !sponsored && gate.asks(least.need, needsChannel)) void gate.approve(least.need, needsChannel);
  // Kept watching after the budget: the keys bought before are this viewing's too (it rejoins a little behind
  // where the last one stopped). Only on this device: the key server is not asked again.
  if (stream && carried?.address === v.address)
    for (const [i, k] of carried.keys) {
      s.keys.set(i, k);
      const c = cells.get(i);
      if (c) (c.className = 'cell verified'), (c.title = `segment ${i}: verified (bought before you kept watching)`);
    }
  carried = undefined;
  // The setting as stored now: another tab may have turned it off since this page loaded.
  giveAway = new GiveAway(s, privacy.prepare, { keep: checkOn });
  // pagehide: the tab closes or the page is left. freeze (Chromium): a hidden page is about to be
  // frozen, and may then be discarded with no pagehide. Not visibilitychange: a tab switch is not leaving.
  // Its channels closed at the mint now (the key server closes a give-away at once): a check in another tab waits
  // 10 minutes from here, as after a settle (review item 10). A synchronous localStorage write, done first.
  const leave = () => (activity.settledOutside(), void giveAway?.fire());
  const stay = () => (removeEventListener('pagehide', leave), document.removeEventListener('freeze', leave));
  addEventListener('pagehide', leave);
  document.addEventListener('freeze', leave);
  // The give-away stays on pagehide until the settle has ended: a tab closed while it runs gives what is still
  // open away, rather than leave it for "Close all" (review R5).
  let settled: Promise<void> | undefined;
  // In progress from its start (before its first key), until 10 minutes after it settles (viewing-activity.ts).
  activity.active(viewingId);
  settleOnce = () => (settled ??= settleViewing(s, (msg) => addLog(msg, 'ok')).then(refreshLedger).finally(() => (stay(), void activity.ended(viewingId))));

  // One playlist per quality level (all with the same key URIs), under a master playlist when there is more than one.
  const blobUrl = (text: string) => URL.createObjectURL(new Blob([text], { type: 'application/vnd.apple.mpegurl' }));
  // A stream's playlist is written afresh from the checked entries each time hls.js reloads it (never fetched).
  const liveUrl = stream && `${m.keyServer}/live/${m.contentId}.m3u8`;
  const variants = stream ? [liveUrl!] : Array.from({ length: levelCount(m) }, (_, l) => blobUrl(hlsPlaylist(m, (seg) => s.segmentUrl(seg.index, l), l)));
  const playlist = variants.length > 1 ? blobUrl(hlsMaster(m, (l) => variants[l]!)) : variants[0]!;
  const livePlaylistFor = stream && ((u: string) => (u === liveUrl ? livePlaylist(m, stream.start, stream.first, stream.ended, (seg) => s.segmentUrl(seg.index, 0)) : undefined));
  const hls = new Hls({
    loader: payingLoader(s, livePlaylistFor || undefined) as unknown as typeof Hls.DefaultConfig.loader,
    autoStartLoad: false,
    maxBufferLength: 8,
    maxMaxBufferLength: 12,
    startLevel: 0, // lowest quality first, then up: much faster first frame on slow links (docs/PERFORMANCE.md)
    // A stream: play two segments behind the newest (hls.js's default is 3 target durations, 9 s here).
    // Behind by more after a stall, it catches up by playing a little faster: never by jumping ahead, which
    // would skip segments whose keys are already bought (docs/LIVE.md, "Delay").
    ...(stream && { liveSyncDuration: stream.start.segmentSeconds * 2, maxLiveSyncPlaybackRate: 1.1 }),
    keyLoadPolicy: { default: { maxTimeToFirstByteMs: 20_000, maxLoadTimeMs: 30_000, timeoutRetry: null, errorRetry: null } },
  });
  hls.on(Hls.Events.ERROR, (_e, data) => {
    if (data.fatal && !s.stopped) {
      status.textContent = `Playback error: ${data.details}`;
      status.classList.add('bad');
    }
  });
  leaveOutPaying(hls);
  hls.loadSource(playlist);
  hls.attachMedia(video);
  if (variants.length > 1) {
    const formats = [m.video, ...(m.renditions ?? [])];
    quality.replaceChildren(h('option', { value: '-1' }, 'Auto quality'), ...formats.map((f, l) => h('option', { value: String(l) }, f ? `${f.height}p (${Math.round(f.bandwidth / 1000)} kbit/s)` : `level ${l}`)));
    quality.hidden = false;
    quality.onchange = () => {
      const ours = Number(quality.value);
      hls.currentLevel = ours < 0 ? -1 : hls.levels.findIndex((x) => x.uri === variants[ours]); // -1: automatic
      addLog(Number(quality.value) < 0 ? 'quality: automatic' : `quality: ${quality.selectedOptions[0]!.textContent}; keys already bought still work`);
    };
    addLog(`${formats.length} qualities (${formats.map((f) => (f ? `${f.height}p` : '?')).join(', ')}), all with the same keys: changing quality never buys a key twice`);
  }
  // hls.js sorts levels by bitrate: map its level back to ours by playlist URL.
  const ourLevel = (hlsLevel: number) => Math.max(0, variants.indexOf(hls.levels[hlsLevel]?.uri ?? ''));
  hls.on(Hls.Events.LEVEL_SWITCHING, (_e, data) => {
    s.level = ourLevel(data.level);
  });
  hls.on(Hls.Events.LEVEL_SWITCHED, (_e, data) => {
    const f = [m.video, ...(m.renditions ?? [])][ourLevel(data.level)];
    if (variants.length > 1 && f) addLog(`now playing ${f.height}p`);
  });
  let started = false;
  let adTimer: ReturnType<typeof setInterval> | undefined;
  /** A stream's polling, from the first play (review P4: not while the page is only open). */
  let startLivePoll: (() => void) | undefined;
  video.onplay = () => {
    if (started) return;
    started = true;
    startLivePoll?.();
    const adSpec = site.sponsor?.ad;
    if (!ad || !adSpec) return hls.startLoad();
    // The ad that pays for the video: shown before anything is bought.
    video.pause();
    let left = adSpec.seconds;
    ad.hidden = false;
    const paint = () => ad.replaceChildren(h('div', { class: 'adlabel' }, `Ad · ${left}`), h('div', { class: 'adtext' }, adSpec.text), h('div', { class: 'small muted' }, `${site.name} pays ${nameOf(pk)} for this video, so you don't.`));
    paint();
    adTimer = setInterval(() => {
      left--;
      if (left > 0) return paint();
      clearInterval(adTimer);
      ad.hidden = true;
      addLog(`ad finished; ${site.name} pays for the keys`);
      hls.startLoad();
      void video.play();
    }, 1000);
  };
  // Play pressed while the player was still loading (slow network): that play event came before
  // this handler existed, so start now rather than leave the video waiting forever.
  if (wantPlay || !video.paused) {
    video.onplay(new Event('play'));
    // Attaching the stream (asynchronous) resets the element and aborts that early play: play again once attached.
    hls.once(Hls.Events.MEDIA_ATTACHED, () => {
      if (video.paused) void video.play().catch(() => undefined);
    });
  }
  video.controls = true;
  video.dataset.ready = '1';
  if (status.textContent === 'Loading the player…') status.textContent = 'Press play: keys are bought a few seconds ahead of what you watch.';
  video.onplaying = () => {
    status.textContent = sponsored && !s.stopped && s.spent === 0 ? `Playing free: ${site.name} pays ${nameOf(pk)} for this video.` : `Playing. Budget ${s.opts.budget} sat for this ${stream ? 'stream' : 'video'}; ${s.opts.mode === 'locked' ? 'prepaying a locked batch' : s.opts.mode === 'channel' ? 'paying through a channel' : 'paying per segment'}.`;
    status.classList.remove('bad');
  };
  video.onended = () => {
    const parts = [`${s.keys.size} keys`];
    if (s.sponsored) parts.push(`${s.sponsored} sat paid by ${site.name}`);
    parts.push(`${s.spent - s.bandwidth - s.seedFees} sat paid by you to ${nameOf(pk)}`);
    if (s.bandwidth) parts.push(`${s.bandwidth} sat to seeders for bandwidth`);
    parts.push(`${s.cost} sat from your wallet in total`);
    if (s.commissionMsat) parts.push(`${fmtMsat(s.commissionMsat)} commission credited to ${site.name}`);
    status.textContent = `Finished: ${parts.join(', ')}.`;
    // Every channel of this viewing, whatever offers are current (one dropped since may still hold a channel).
    // Finished: its change comes back, nothing is given away (if every key was bought, this settle began then).
    void settleOnce?.();
  };
  // A stream: its next entries, each checked, as they are made (polled every quarter segment). hls.js reloads the playlist on its own.
  // Polled from the first play, and not while paused (the key server hears nothing from a paused page, as for a
  // video). No new segment for a while: the stream has stopped without saying so (a crash, or a key server that
  // withholds its end); nothing more is bought, and the viewing settles (review M2). Judged only after asking,
  // never before: a page played late, or a tab whose timers were held back (hidden, asleep), asks first (round 2).
  let livePoll: ReturnType<typeof setInterval> | undefined;
  if (stream) {
    let busy = false;
    let failing = false;
    let lastNew = 0;
    const staleMs = liveStaleSeconds(stream.start) * 1000;
    const stalled = (had: number) => {
      if (stream.ended || s.stopped || stream.next > had || Date.now() - lastNew <= staleMs) return;
      clearInterval(livePoll);
      s.stop(`the stream stopped sending segments (none for ${span(staleMs / 1000)}) and has not said it ended: nothing more is bought`);
      void settleOnce?.();
    };
    /** The request in flight: when it began, what was known then, and how to give it up. */
    let asking: { since: number; had: number; abort: AbortController } | undefined;
    startLivePoll = () =>
      void (livePoll ??= ((lastNew = Date.now()), setInterval(() => {
      if (busy) {
        // A request unanswered for half the stale span is given up, as one that failed: a hung key server or
        // relay must not keep a stalled viewing from stopping and settling (review round 3).
        if (!asking || Date.now() - asking.since <= staleMs / 2) return;
        asking.abort.abort();
        const { had } = asking;
        asking = undefined;
        busy = false;
        stalled(had);
        if (s.stopped) return;
      }
      if (stream.ended || s.stopped) return clearInterval(livePoll);
      if (video.paused && !video.ended) return void (lastNew = Date.now()); // (a pause is not a stall)
      busy = true;
      const had = stream.next;
      const mine = (asking = { since: Date.now(), had, abort: new AbortController() });
      const current = () => asking === mine; // (an answer to a request given up is ignored)
      void liveFetch(m, stream, stream.next, (seg) => {
        s.extend(seg);
        addCell(seg.index);
      }, mine.abort.signal)
        .then(() => {
          if (!current()) return;
          if (failing) addLog('live: the stream is reachable again', 'ok');
          failing = false;
          if (stream.next > had) lastNew = Date.now();
          if (stream.ended) {
            addLog(`the stream ended after ${stream.total} segments${s.keys.has(stream.next - 1) ? '' : '; its last segments play out'}`, 'ok');
            clearInterval(livePoll);
            // Its last key already bought (the end record came after it): settle now (review C4).
            if (s.keys.has(stream.next - 1)) void settleOnce?.();
          }
        })
        .catch((e: Error) => {
          if (!current()) return;
          if (e instanceof LiveRejected) {
            clearInterval(livePoll);
            s.stop(`the stream failed a check (${e.message}): nothing more is bought`);
            void settleOnce?.(); // (as a stall is: its channel's change back, not left to a closed tab; round 3)
          } else if (!failing) {
            failing = true;
            addLog(`live: ${e.message}; trying again`, 'bad');
          }
        })
        .finally(() => {
          if (!current()) return;
          asking = undefined;
          busy = false;
          stalled(had);
        });
    }, Math.max(500, stream.start.segmentSeconds * 250))));
    if (started) startLivePoll();
  }
  cleanup = () => {
    gate.close();
    stopOffers();
    stopChat();
    clearInterval(livePoll);
    void settleOnce?.();
    clearInterval(adTimer);
    hls.destroy();
    URL.revokeObjectURL(playlist);
  };
}

// ------------------------------------------------------------------ comments

function viewerKey(): string {
  let sk = localStorage.getItem('tube:viewer-sk');
  if (!sk) {
    sk = bytesToHex(generateSecretKey());
    localStorage.setItem('tube:viewer-sk', sk);
  }
  return sk;
}

/** Comments not sent (the viewer left the page before its relay's poll, or a relay refused it), by video: offered again on that video's page only. */
const commentDrafts = new Drafts<string>();

async function loadComments(v: VideoInfo, box: HTMLElement) {
  const list = h('ul', { class: 'comment-list' });
  const text = h('textarea', { rows: '2', placeholder: 'Add a comment…', maxlength: '2000' });
  const result = h('div', { class: 'muted small post-result' });
  const kept = commentDrafts.get(v.address);
  if (kept) (text.value = kept), (result.textContent = KEPT_TEXT);
  const post = h('button', {}, 'Comment');
  let showHidden = false;
  const render = (all: NostrEvent[]) => {
    const me = localStorage.getItem('tube:viewer-sk');
    // Shown: comments with proof of work, or from people you or the site trust (GAPS D2).
    const trusted = new Set([...settings.subs, ...(site.spam?.trusted ?? []), v.pubkey, ...(me ? [pubkeyOf(me)] : [])]);
    const { shown, hidden } = splitComments(all, { minPow: commentPow(site), trusted });
    const events = showHidden ? all : shown;
    const more = h('button', { class: 'secondary small' }, showHidden ? 'Hide them' : 'Show them');
    more.onclick = () => ((showHidden = !showHidden), render(all));
    list.replaceChildren(
      ...(hidden.length ? [h('li', { class: 'muted small' }, `${hidden.length} comment${hidden.length === 1 ? '' : 's'} without proof of work, from people you don’t follow, hidden. `, more)] : []),
      ...events
        .sort((a, b) => a.created_at - b.created_at)
        .map((ev) =>
          h(
            'li',
            {},
            avatar(ev.pubkey, 28),
            h('div', {}, h('div', { class: 'small' }, h('strong', {}, nameOf(ev.pubkey)), me && pubkeyOf(me) === ev.pubkey ? ' (you)' : '', h('span', { class: 'muted' }, ` · ${ago(ev.created_at)}`)), h('div', { class: 'ctext' }, ev.content)),
          ),
        ),
    );
    heading.textContent = `${shown.length} comment${shown.length === 1 ? '' : 's'}`;
  };
  const heading = h('h3', {}, 'Comments');
  let loaded: NostrEvent[] = [];
  const older = h('button', { class: 'secondary small' }, 'Older comments');
  older.hidden = true;
  post.onclick = async () => {
    const body = text.value.trim();
    if (!body) return;
    // Every post and read to a relay is one size (review-dec F3): a comment that would not fit is not sent.
    const tooBig = postTooLarge(commentEvent(v, body), enabledRelays());
    if (tooBig) return void (result.textContent = `This comment is ${tooBig}.`);
    post.disabled = true;
    const page = pool.pageToken();
    const ev = await signWithWork(commentEvent(v, body), viewerKey(), await powFor(KIND.comment, enabledRelays(), commentPow(site)), (p) => (result.textContent = progressText(p)));
    // It waits for the page's next request to each relay; leaving first, it is not sent, and kept here (review-dec4 2).
    result.textContent = waitingText(enabledRelays().length);
    const out = postOutcome(await askBeforeClosing(pool.publish(ev, undefined, page)), relayName);
    post.disabled = false;
    if (!out.sent) {
      commentDrafts.keep(v.address, text.value.trim() || body);
      if (!text.value.trim()) text.value = body;
      return void (result.textContent = `${out.text}. ${KEPT_TEXT}`);
    }
    result.textContent = out.text;
    commentDrafts.drop(v.address);
    if (text.value.trim() === body) text.value = '';
    // Shown here at once, not read back: through OHTTP the relay's gateway holds it a while (review-dec F4),
    // and a read just as it appears there would point at this browser.
    render((loaded = [...loaded.filter((e) => e.id !== ev.id), ev]));
  };
  const filter = () => ({ kinds: [KIND.comment], '#A': identities.addressesOf(v), limit: 200 });
  const refresh = async () => {
    // Under every address the video's creator announced it with (one per key), minus a retired key's later posts;
    // their authors' profiles asked for as the answer comes, before the check (or NOTHING: review-dec4 cross-check).
    const r = await readComments(pool, filter(), (e) => identities.accepts(e));
    loaded = r.comments;
    older.hidden = !r.more;
    noteProfiles(r.profiles);
    render(loaded);
  };
  // Through OHTTP an answer is one size and holds the newest comments that fit (review-dec F8): older ones
  // only when asked for here, as reading on by itself would show how many comments the video has.
  older.onclick = async () => {
    older.disabled = true;
    const r = await readComments(pool, olderThan(filter(), loaded), (e) => identities.accepts(e), loaded);
    loaded = [...loaded, ...r.comments];
    older.hidden = !r.more || !r.comments.length;
    older.disabled = false;
    noteProfiles(r.profiles);
    render(loaded);
  };
  box.replaceChildren(
    heading,
    h('div', { class: 'comment-form' }, text, post),
    h('p', { class: 'muted small' }, `Comments are signed with a pseudonymous key kept in this browser. It is not linked to your wallet or to anything you paid for. ${POW_COMMENT_HINT}`),
    result,
    list,
    older,
  );
  await refresh();
}

// ------------------------------------------------------------------ network & settings

/** Storage offers on the relays (one replaceable note per host). */
async function storageOffers(): Promise<StorageOffer[]> {
  const res = await pool.query([{ kinds: [KIND.storageOffer], limit: 200 }], undefined, { pages: 8 });
  return res.events.map(parseStorageOffer).filter((o): o is StorageOffer => !!o && o.mint === config.mint);
}

function network() {
  const storageList = h('p', { class: 'muted small' }, 'Looking for storage offers…');
  void storageOffers().then((offers) => {
    storageList.replaceWith(
      offers.length
        ? h(
            'table',
            { class: 'net' },
            h(
              'tbody',
              {},
              offers
                .sort((a, b) => a.pricePerGBMonth - b.pricePerGBMonth)
                .map((o) =>
                  h(
                    'tr',
                    {},
                    h('td', {}, h('strong', {}, o.name ?? short(npubEncode(o.host), 14)), h('div', { class: 'muted small mono' }, o.url)),
                    h('td', { class: 'small' }, `${o.pricePerGBMonth} ${o.unit} per GB-month, paid every ${fmtPeriod(o.periodSec)}`),
                    h('td', { class: 'small', 'data-fill': o.url }, `up to ${(o.maxBytes / 1e9).toFixed(o.maxBytes < 1e10 ? 1 : 0)} GB a piece`),
                  ),
                ),
            ),
          )
        : h('p', { class: 'muted small' }, 'No storage hosts on these relays.'),
    );
    showFill(offers);
  });
  // How full each host is, and its price range (its price follows how full it is).
  function showFill(offers: StorageOffer[]) {
    offers.forEach((o) =>
      fetch(`${o.url}/storage/info`)
        .then((r) => r.json() as Promise<{ utilisation: number; floor: number; ceiling: number; pricePerGBMonth: number }>)
        .then((i) => {
          const cell = document.querySelector(`[data-fill="${CSS.escape(o.url)}"]`);
          if (cell) cell.textContent = `${Math.round(i.utilisation * 100)}% full; price ${i.floor}–${i.ceiling} as it fills (${i.pricePerGBMonth} now)`;
        })
        .catch(() => undefined),
    );
  }
  const relayRows = config.relays.map((r) =>
    h(
      'tr',
      {},
      h('td', {}, h('input', { type: 'checkbox', checked: !settings.disabledRelays.has(r.url), onchange: (e: Event) => toggle(settings.disabledRelays, r.url, !(e.target as HTMLInputElement).checked, true) })),
      h('td', {}, h('strong', {}, r.name), h('div', { class: 'muted small mono' }, r.url)),
      h('td', { class: 'small' }, r.note),
      h('td', { class: 'small' }, pool.status.get(r.url) ?? (settings.disabledRelays.has(r.url) ? 'off' : 'idle')),
    ),
  );
  const mirrorRows = config.mirrors.map((m) => {
    const s = mirrorStats.get(origin(m.url));
    return h(
      'tr',
      {},
      h('td', {}, h('input', { type: 'checkbox', checked: !settings.disabledMirrors.has(origin(m.url)), onchange: (e: Event) => toggle(settings.disabledMirrors, origin(m.url), !(e.target as HTMLInputElement).checked) })),
      h('td', {}, h('strong', {}, m.name), h('div', { class: 'muted small mono' }, m.url)),
      h('td', { class: 'small' }, m.note),
      h('td', { class: 'small' }, s ? `served ${s.served}, refused ${s.refused}${s.last ? ` (last: ${s.last})` : ''}` : 'not used yet'),
    );
  });
  const mode = (val: 'online' | 'locked' | 'channel', label: string, note: string) =>
    h(
      'label',
      { class: 'radio' },
      h('input', { type: 'radio', name: 'mode', value: val, checked: settings.mode === val, onchange: () => ((settings.mode = val), saveSettings()) }),
      ` ${label} `,
      h('span', { class: 'muted small' }, note),
    );
  show(
    h('h1', {}, 'Network & wallet'),
    h('p', { class: 'muted' }, 'Untick a server to see what happens without it. In this demo, Relay B and Mirror A have both dropped Rosa Quill: her videos still play, because the same signed data is available elsewhere.'),
    networkPrivacyPanel(privacy),
    fullSearch.panel(),
    h('h2', {}, 'Relays (where announcements are found)'),
    h('table', { class: 'net' }, h('tbody', {}, relayRows)),
    h('h2', {}, 'Mirrors (where encrypted video is stored)'),
    h('table', { class: 'net' }, h('tbody', {}, mirrorRows)),
    h('h2', {}, 'Paid seeders (anyone can run one)'),
    h(
      'label',
      { class: 'radio' },
      h('input', { type: 'checkbox', checked: settings.seeders, onchange: (e: Event) => ((settings.seeders = (e.target as HTMLInputElement).checked), saveSettings()) }),
      ' Buy from paid seeders when no free mirror can serve a segment ',
      h('span', { class: 'muted small' }, `(in payment-channel mode, by channel: a channel per seeder per video, and each seeder sees your purchases from it as one payer; closing the tab mid-video gives what is left in it, up to ${CHANNEL_SEGMENTS} segments’ worth, to that seeder. In Per-segment mode, or from a seeder without a channel for you, only with the option below. Their bytes are checked like any mirror’s. When free mirrors are busy you post an anonymous “wanted” note, and seeders come in for videos in demand)`),
    ),
    h(
      'label',
      { class: 'radio' },
      h('input', { type: 'checkbox', checked: settings.seedTokens, onchange: (e: Event) => ((settings.seedTokens = (e.target as HTMLInputElement).checked), saveSettings()) }),
      ' Also pay a seeder a fresh ecash token for each segment: in Per-segment mode, and in payment-channel mode when a seeder has no channel for you ',
      h(
        'span',
        { class: 'muted small' },
        '(off unless you turn it on. A seeder says itself that it has no channel, so in payment-channel mode, too, any seeder can have you pay this way. No payment channel, and nothing links one viewing to another, but the mint sees the seeder redeem your token a moment after you make it: it learns that this viewing bought bytes from that seeder, and seeders’ offers are public, so that narrows the video to the few that seeder holds. Free mirrors show the mint nothing. The network-privacy relay sees which seeder you buy from too, as in payment-channel mode, and it knows your address. While free mirrors are busy, having it on also sets you apart from viewers who left it off. A seeder that takes a token and serves nothing, or serves wrong bytes, is not paid again in that viewing, and after two such seeders a viewing pays no more seeders. Cost: the seeder’s price, plus the mint’s fee for redeeming each token, which you pay on top (1 sat on this test mint), plus often a swap to make the token: about 2.7 sat for a 1-sat segment here, as for a key. Off: a video whose free mirrors are all busy waits for one)',
      ),
    ),
    (() => {
      const b = seederBook.summary();
      const box = h('p', { class: 'small' }, `Remembered on this device: ${b.proven} seeder${b.proven === 1 ? '' : 's'} that served you, ${b.refused} not paid for now because they took money for nothing, ${b.lostToday} payment${b.lostToday === 1 ? '' : 's'} lost in the last day (at ${DAY_LOSSES}, only seeders that served you before are paid). `);
      box.append(
        h('button', { onclick: () => (seederBook.forget(), box.replaceChildren('Forgotten.')) }, 'Forget'),
        h('span', { class: 'muted small' }, ' (their addresses, up to three good segments each, their failures, and the day; no video. Sent to no one, and forgotten after 30 days without use)'),
      );
      return box;
    })(),
    seenSeeders.size
      ? h(
          'table',
          { class: 'net' },
          h(
            'tbody',
            {},
            [...seenSeeders.values()].map((o) => {
              const st = mirrorStats.get(origin(o.url));
              return h('tr', {}, h('td', {}, h('strong', {}, o.name ?? short(npubEncode(o.seller), 14)), h('div', { class: 'muted small mono' }, o.url)), h('td', { class: 'small' }, `${o.price} ${o.unit} per segment`), h('td', { class: 'small' }, st ? `served ${st.served}, refused ${st.refused}` : 'not used yet'));
            }),
          ),
        )
      : h('p', { class: 'muted small' }, 'None seen yet: seeders offer videos that are in demand.'),
    h('h2', {}, 'Storage hosts (paid backups)'),
    h('p', { class: 'muted small' }, 'Hosts that keep pieces of a video for its creator, paid per period only after proving they still hold them. Creators back up with npm run tube:backup; see Publish for what it is worth.'),
    storageList,
    h('h2', {}, 'Wallet'),
    config.vault
      ? h(
          'p',
          { class: 'small' },
          vault
            ? [`Money comes from your wallet at ${config.vault}, on its own origin: this site holds only what you hand it. `, h('button', { class: 'secondary', id: 'use-vault', onclick: () => (localStorage.removeItem('ppkUseVault'), location.reload()) }, 'Keep money in this page instead')]
            : [`Keeping money in this page's storage: lost if you clear site data, and readable by this site's scripts. `, h('button', { id: 'use-vault', onclick: () => (localStorage.setItem('ppkUseVault', '1'), location.reload()) }, 'Use my wallet instead'), ' ', h('a', { href: config.vault, target: '_blank' }, 'open it')],
        )
      : null,
    tubeMints && tubeMints.mints.length > 1
      ? tubeMints.panel(() => (refreshBalance(), network()), (fn) => activity.during(fn))
      : h('p', {}, `Mint: ${config.mint} (test mint; its Lightning invoices settle themselves). Balance: ${wallet?.balance ?? '–'} sat. `, h('button', { class: 'secondary', onclick: async () => (await wallet?.clear(), refreshBalance(), network()) }, 'Empty wallet')),
    // Payments or top-ups left unfinished, by this page or one before it (audit Q2): they wait, as left-over channels do, until the viewer says.
    ...(tubeMints?.interrupted
      ? [
          h(
            'p',
            { class: 'muted small' },
            `${tubeMints.interrupted} sat are set aside by a payment or top-up that was interrupted (the page went before its result was saved, or the mint did not say what became of it). They are not taken back by themselves: taking them back asks the mint what became of that payment, and has it swap them if nothing did (one fee), so that nothing can later. That tells the mint that whoever made it is back now.`,
          ),
          h('button', { class: 'secondary', onclick: async () => (await activity.during(async () => tubeMints?.takeBackInterrupted()), refreshBalance(), network()) }, 'Take it back'),
        ]
      : []),
    h('h2', {}, 'Paying'),
    mode('online', 'Per segment', '(a fresh ecash token for each key, and never a payment channel. When every free mirror is busy, a video waits for one; with “In Per-segment mode too” under Paid seeders, it buys that segment from a paid seeder with a fresh token as well, about 2.7 sat for a 1-sat segment on this mint, and the mint then learns which seeder you bought from)'),
    mode('locked', 'Prepaid batch', '(one swap up front, locked to the creator; fewer fees, but unused keys stay locked for an hour)'),
    mode(
      'channel',
      'Payment channel',
      `(a new channel for each video, of ${CHANNEL_SEGMENTS} keys: one swap to open each, a signature per key and no mint call, closed when you leave the video, change back. Closing the tab mid-video gives what is left in its channel, up to ${CHANNEL_SEGMENTS} keys' worth, to the creator (and what is left in a paid seeder's channel to that seeder): taking it back later would tell the creator and the mint that the viewer of that video is back. A tab closed in the moment a video's channels are being closed (once its last key is bought, as it ends, or as you leave it here) loses their change. Far fewer mint operations, but it links what per-segment tokens do not: the key server sees one video's keys as one payer, and your pace; the mint sees each channel's funding and close, the close when you leave; each paid seeder sees your purchases from it as one payer; the relay sees a finished video's close and a closed tab's give-away alike (two copies each, answers of one size).${CHANGE_LATER ? " A finished video's change comes back later, at a moment of its own (10 minutes to 12 hours after, while a page of this site is open and no video is busy or was in the last 10 minutes), alone: swept at once, it would show the mint how many keys you bought." : " A finished video's change comes back at once, which shows the mint how many keys you bought."} See GAPS V2)`,
    ),
    ...(channels?.list().length
      ? [
          h('h3', {}, 'Payment channels'),
          h(
            'table',
            { class: 'net' },
            h(
              'tbody',
              {},
              channels.list().map((c) =>
                c.change !== undefined
                  ? // (Its record keeps nothing of its channel: not whose it was.)
                    c.state === 'change'
                    ? c.mustBy !== undefined
                      ? h('tr', {}, h('td', { class: 'small muted' }, 'a closed channel'), h('td', { class: 'small' }, `change: ${c.change} sat on its way back`), h('td', { class: 'small' }, `its mint retires it on ${new Date(c.mustBy * 1000).toLocaleString()}: "Close all" takes it back now`))
                      : h('tr', {}, h('td', { class: 'small muted' }, 'a closed channel'), h('td', { class: 'small' }, `change: ${c.change} sat on its way back`), h('td', { class: 'small' }, `not before ${new Date((c.sweepAfter ?? 0) * 1000).toLocaleTimeString()}`))
                    : h('tr', {}, h('td', { class: 'small muted' }, 'a closed channel'), h('td', { class: 'small' }, `change: ${c.change} sat swept, not stored yet`), h('td', { class: 'small' }, '"Close all" fetches it'))
                  : h('tr', {}, h('td', { class: 'small mono' }, c.keyServer), h('td', { class: 'small' }, `${c.state}: paid ${c.balance} of ${c.capacity} ${c.unit}`), h('td', { class: 'small' }, `expires ${new Date(c.expiry * 1000).toLocaleTimeString()}`)),
              ),
            ),
          ),
          // Not the channels of a video playing now, in this tab or another (its viewing's Web Lock is held: lib/viewing-lock.ts).
          h('button', { class: 'secondary', title: 'Channels of videos playing now, in this tab or another, are left alone until those videos end. Change still waiting from videos already closed comes back at its own moment, unless its mint retires it within a week.', onclick: async () => (await activity.during(async () => channels?.settle()).catch(() => undefined), refreshBalance(), network()) }, 'Close all and take the change back'),
          channels.leftOver
            ? h(
                'p',
                { class: 'muted small' },
                `${channels.leftOver} sat wait in channels of videos left without giving the rest to the creator (the page crashed or was killed, or closing the tab came as a channel was opening), or as change a page could not store, or change its mint retires within a week. They are not taken back by themselves: "Close all" does, and tells the mint (and the creators of channels it closes) that the viewer of those videos is back now, and that they are one viewer.`,
              )
            : null,
        ]
      : []),
    h(
      'label',
      { class: 'radio' },
      h('input', { type: 'checkbox', checked: checkable && settings.checkGiven, disabled: !checkable, onchange: (e: Event) => setCheckGiven((e.target as HTMLInputElement).checked) }),
      ' Check later that money left in a closed tab reached the creator ',
      h(
        'span',
        { class: 'muted small' },
        `(off by default. When you close a tab mid-video, what is left in its channel, up to ${CHANNEL_SEGMENTS} keys' worth, goes to the creator; if that message is lost on the way, the change stays at the mint and is lost to you. With this on, this device keeps a record of each video you left that way until its check, which comes at a random moment over an hour after you left, alone (not while you watch a video, playing or paused, in any tab of this site in this browser, nor in the 10 minutes after one paid, settled or was closed), and asks the mint about that channel: if change was left, it comes back. Each check tells the mint, and the creator if the two compare notes, that the viewer of that video is back at that moment. It does not link two videos to each other. Turning this off forgets at once, on this device, every video kept for a check, and nothing more is checked or sent about them; a check already under way finishes. ${checkable ? 'It needs' : 'Not available on this page: it needs'} Web Locks, which browsers give only to secure pages (https or localhost), to keep the checks of two tabs apart; where a page has none, no check runs at all and nothing is kept for one, since two tabs checking at the same moment would link their videos.)`,
      ),
    ),
    h(
      'label',
      { class: 'budget' },
      'With a channel, prepay per signature: ',
      h(
        'select',
        { onchange: (e: Event) => ((settings.ahead = Number((e.target as HTMLSelectElement).value)), saveSettings()) },
        ...(
          [
            [1, 'one key (4 s): you risk the least'],
            [8, 'about 30 seconds: 8× fewer signatures'],
            [0, `a whole channel (${CHANNEL_SEGMENTS} keys, about a minute): one signature`],
          ] as const
        ).map(([val, label]) => h('option', { value: String(val), ...(settings.ahead === val ? { selected: '' } : {}) }, label)),
      ),
      h('span', { class: 'muted small' }, ' (unused prepaid keys come back when the video ends or you go elsewhere on this site; closing the tab gives them to the creator with the rest of the channel, and a key server that closes the channel while you pause keeps them. If the key server stops serving, you lose what you prepaid. Prepaying can sign for a few keys past your budget, never past the channel: stopping at exactly your budget would show the key server what it is. Anything but one key sets you apart from viewers who keep the default.)'),
    ),
    h(
      'label',
      { class: 'budget' },
      'Most to spend on one video: ',
      h('input', { type: 'number', min: '1', value: String(settings.budget), onchange: (e: Event) => ((settings.budget = Math.max(1, Number((e.target as HTMLInputElement).value) || 1)), saveSettings()) }),
      ' sat',
    ),
    h(
      'label',
      { class: 'budget' },
      'Start without asking up to: ',
      h('input', { type: 'number', min: '0', id: 'start-up-to', value: String(settings.startUpTo), onchange: (e: Event) => ((settings.startUpTo = Math.max(0, Math.floor(Number((e.target as HTMLInputElement).value) || 0))), saveSettings()) }),
      ' sat',
      h('span', { class: 'muted small' }, ' (some creators ask a minimum to start a video or a stream, which does not come back. Up to this much it is paid when you press play; above it, or above the budget, you are asked first. Kept on this device: nobody is told what it is.)'),
    ),
  );
}

function toggle(set: Set<string>, key: string, off: boolean, relays = false) {
  if (off) set.add(key);
  else set.delete(key);
  saveSettings();
  if (relays) resetPool();
}

function publishPage() {
  show(
    h('h1', {}, 'Publish a video'),
    h('p', {}, 'Publishing needs no account and no approval. Your identity is a key pair generated on your machine. Run:'),
    h('pre', {}, 'npm run tube:publish -- --name "Your Name" --input my-video.mp4 \\\n  --title "My first video" --summary "What it is about" --tags gaming,speedrun \\\n  --price 1 --commission 10'),
    h('p', {}, `The announcement goes to every relay, including each site’s own. Each site answers by its own rules: ${site.name}'s are on `, h('a', { href: '#/site' }, 'About this site'), '. Your tags decide which sites will carry you; --commission sets the most (in percent) any site may take of what viewers pay for this video, and --commission-sites limits it to the sites you name.'),
    h('ol', {}, [
      h('li', {}, 'The video is cut into 4-second segments, each encrypted with its own key. The keys stay on your machine.'),
      h('li', {}, 'The encrypted segments, a signed manifest and a preview frame are uploaded to your mirrors (Blossom servers). They are addressed by hash, so anyone can re-host them and viewers can check every byte.'),
      h('li', {}, 'A signed announcement (a Nostr video event) is sent to every relay. It names the manifest by hash, the price and your key server.'),
      h('li', {}, 'Your key server sells each segment key for ecash. The money goes straight to you; nobody takes a cut except the small mint fee.'),
    ]),
    h('p', { class: 'muted' }, 'This is a command rather than a web form because the encrypting is done with ffmpeg, and because the key server is yours to run: it has to stay online for people to watch.'),
    backupCalculator(),
  );
}

const fmtPeriod = (sec: number) => (sec % 86_400 === 0 ? `${sec / 86_400} d` : sec % 3600 === 0 ? `${sec / 3600} h` : sec % 60 === 0 ? `${sec / 60} min` : `${sec} s`);

/**
 * What a backup is worth, and which layout to buy. Everything is computed
 * here from the formulas in lib/backup-math.ts.
 */
function backupCalculator() {
  const f = {
    sizeMB: 375, earnings: 20_000, decay: 50, extra: 0, discount: 5, price: 10, churn: 5, check: 7, repair: 1, payEvery: 7, fee: 4, btcUsd: 50_000, target: 0.001,
  };
  const out = h('div', {});
  const offersNote = h('span', { class: 'muted small' }, '');
  const field = (key: keyof typeof f, label: string, unit: string, note = '', step = 'any') =>
    h(
      'label',
      { class: 'budget calc' },
      `${label} `,
      h('input', { type: 'number', step, min: '0', value: String(f[key]), oninput: (e: Event) => ((f[key] = Number((e.target as HTMLInputElement).value) || 0), recalc()) }),
      ` ${unit}`,
      note ? h('span', { class: 'muted small' }, ` ${note}`) : null,
    );
  const sat = (x: number) => (x < 10 ? x.toFixed(2) : x < 1000 ? x.toFixed(1) : Math.round(x).toLocaleString());
  const usd = (x: number) => {
    const d = (x * f.btcUsd) / 1e8;
    return d < 0.01 ? `${(d * 100).toFixed(d < 0.001 ? 3 : 2)}¢` : `$${d.toFixed(2)}`;
  };
  const pct = (p: number) => (p >= 0.01 ? `${(p * 100).toFixed(1)}%` : p >= 1e-6 ? `1 in ${Math.round(1 / p).toLocaleString()}` : `< 1 in a million`);
  const recalc = () => {
    const value = videoValue({ nextYearEarnings: f.earnings, yearlyDecay: f.decay / 100, discountRate: f.discount / 100, extra: f.extra });
    const rows = plan({
      sizeBytes: f.sizeMB * 1e6, pricePerGBMonth: f.price, monthlyChurn: f.churn / 100, checkDays: Math.max(f.check, 0.01), repairDays: f.repair,
      value, payment: { everyDays: Math.max(f.payEvery, 0.01), fee: f.fee },
    });
    const best = cheapestFor(rows, f.target);
    const worth = rows.filter((r) => r.worth).sort((a, b) => b.avoided - b.cost - (a.avoided - a.cost))[0];
    out.replaceChildren(
      h(
        'p',
        {},
        `Worth of the video to you: `,
        h('strong', {}, `${sat(value)} sat (${usd(value)})`),
        ` — what it should still earn, discounted (${f.decay}% less each year, money ${f.discount}% a year), plus what you would pay just to never lose it.`,
      ),
      h(
        'table',
        { class: 'net calc-table' },
        h(
          'thead',
          {},
          h('tr', {}, ...['Layout', 'Stored', 'Lost in a year', 'Cost a year', 'Loss avoided a year'].map((t) => h('th', {}, t))),
        ),
        h(
          'tbody',
          {},
          rows.map((r) =>
            h(
              'tr',
              { class: r === best ? 'pick' : '' },
              h('td', {}, h('strong', {}, r.label), r === best ? h('div', { class: 'small ok' }, 'cheapest that meets your target') : null, r === worth && r !== best ? h('div', { class: 'small ok' }, 'best value for money') : null),
              h('td', { class: 'small' }, `${r.storage.toFixed(2)}×`),
              h('td', { class: 'small' }, pct(r.loss)),
              h('td', { class: 'small' }, r.n === 1 ? '–' : `${sat(r.cost)} sat (${usd(r.cost)})`),
              h('td', { class: 'small' }, r.n === 1 ? '–' : h('span', { class: r.worth ? 'ok' : 'warn' }, `${sat(r.avoided)} sat`)),
            ),
          ),
        ),
      ),
      h(
        'p',
        { class: 'muted small' },
        best
          ? `To lose it with a chance of at most ${pct(f.target)} a year, buy ${best.label}: ${sat(best.cost)} sat a year. `
          : 'No layout here meets your target: check more often or pick hosts that last longer. ',
        worth ? `Paying for a backup is worth it while the loss it avoids (green) is more than it costs.` : 'At this value, no backup pays for itself: the loss avoided is less than the cost. Back it up only if keeping it matters for its own sake (raise "worth to you anyway").',
      ),
    );
  };
  void storageOffers().then((o) => {
    if (!o.length) return;
    const prices = o.map((x) => x.pricePerGBMonth).sort((a, b) => a - b);
    f.price = prices[Math.floor(prices.length / 2)]!;
    (priceInput.querySelector('input') as HTMLInputElement).value = String(f.price);
    offersNote.textContent = ` (median of ${o.length} hosts on the relays now: ${prices[0]}–${prices[prices.length - 1]})`;
    recalc();
  });
  const priceInput = field('price', 'Storage price', 'sat per GB-month');
  priceInput.append(offersNote);
  recalc();
  return h(
    'section',
    { class: 'calc' },
    h('h2', {}, 'Back it up: what is it worth?'),
    h('p', {}, 'When nobody is watching, nobody seeds. To keep a video alive anyway, pay hosts to store it: ', h('code', {}, 'npm run tube:backup -- --name "Your Name" --title "My first video"'), ' keeps a copy of the encrypted video on your disk, cuts it into n pieces, any k of which rebuild it, encrypts each piece under a key of its own, and gives each to a different host. Hosts must answer random checks of their piece to be paid; one that fails is replaced. You can restore the video with your key alone; others can once you release the piece keys.'),
    h('div', { class: 'warn', id: 'backup-warning' }, h('strong', {}, 'Experimental. Before you pay:'), h('ul', {}, ...['Keep your own copy. Then nothing below can cost you the video.', 'We cannot tell whether two hosts are the same person. If they are, your backup can go in one day. The odds below assume they are not.', 'A host can prove for years that it has your piece, and still refuse to give it back.', 'Hosts delete your video some time after your payments stop (30 days, unless they say otherwise).', 'Prices move with bitcoin and with the price of disks. Nobody can sell you storage “for good”.'].map((x) => h('li', {}, x)))),
    h('h3', {}, 'The video'),
    field('sizeMB', 'Size', 'MB', '(about 375 MB for an hour at 0.8 Mbit/s)'),
    field('earnings', 'Earnings over the next year', 'sat'),
    field('decay', 'Fewer views each year by', '%'),
    field('extra', 'Worth to you anyway', 'sat', '(what you would pay just to never lose it)'),
    h('h3', {}, 'The hosts'),
    priceInput,
    field('churn', 'Hosts that vanish each month', '%'),
    field('check', 'A vanished host is noticed within', 'days', '(the agent looks daily and gives a silent host three days: 7 here, or a little better)'),
    field('repair', 'A repair takes', 'days'),
    field('payEvery', 'Each host is paid every', 'days', '(a whole sat at least: hosts set this)'),
    field('fee', 'Mint fees for each payment', 'sat', '(4 measured on our test mint, paid weekly by channel; 1 with pay made ahead)'),
    h('h3', {}, 'Money'),
    field('discount', 'Money now is worth more by', '% a year'),
    field('target', 'Acceptable chance of losing it', 'a year', '(0.001 = 1 in 1,000)'),
    field('btcUsd', 'Bitcoin price', 'USD', '(for the dollar figures only)'),
    out,
  );
}

async function sitePage() {
  const [stats, subs] = await Promise.all([
    fetch('/api/stats').then((r) => r.json() as Promise<{ wallet: number; inChannels?: number; sponsoredSpent: number; sponsoredKeys: number; commissionReceived: number; commissionOwedMsat: number }>, () => undefined),
    fetch('/api/submissions').then((r) => r.json() as Promise<{ at: number; title: string; author: string; accepted: boolean; reason: string }[]>, () => []),
  ]);
  await loadProfiles(subs.map((s) => s.author));
  show(
    h('h1', {}, `What ${site.name} carries`),
    h('p', { class: 'muted' }, site.tagline),
    h('ul', { class: 'rules' }, describePolicy(site).map((r) => h('li', {}, r))),
    h('p', { class: 'muted small' }, `Site key ${short(npubEncode(site.pubkey), 20)}. Creators announce to this site’s relay; it answers each announcement with accept or refuse, using these rules. The same rules decide what this page shows. Creators set their own commission terms per video, and this site can waive its share per video.`),
    stats
      ? h(
          'dl',
          { class: 'ledger wide' },
          ...(
            [
              ['Paid to creators for viewers', `${stats.sponsoredSpent} sat (${stats.sponsoredKeys} keys)`],
              ['Commission received', `${stats.commissionReceived} sat`],
              ['Commission credited, not yet paid out', fmtMsat(stats.commissionOwedMsat)],
              ['Site wallet', `${stats.wallet} sat${stats.inChannels ? ` (+${stats.inChannels} sat waiting in payment channels to creators)` : ''}`],
            ] as const
          ).flatMap(([k, val]) => [h('dt', {}, k), h('dd', {}, val)]),
        )
      : null,
    h('h2', {}, 'Recent announcements to this site'),
    subs.length
      ? h(
          'table',
          { class: 'net' },
          h(
            'tbody',
            {},
            subs.map((s) => h('tr', {}, h('td', { class: s.accepted ? 'ok' : 'bad' }, s.accepted ? 'accepted' : 'refused'), h('td', {}, h('strong', {}, s.title), h('div', { class: 'muted small' }, nameOf(s.author))), h('td', { class: 'small' }, s.reason))),
          ),
        )
      : h('p', { class: 'muted' }, 'This site reads general relays and has no submissions of its own; its rules are applied in your browser.'),
  );
}

function about() {
  const row = (layer: string, what: string, who: string) => h('tr', {}, h('td', {}, h('strong', {}, layer)), h('td', {}, what), h('td', { class: 'small' }, who));
  show(
    h('h1', {}, 'How this site works'),
    h('p', {}, 'This page has no server of its own. It is a set of static files that asks several independent services for signed or hash-checked data, and assembles the site in your browser.'),
    h(
      'table',
      { class: 'net' },
      h('tbody', {}, [
        row('Identity', 'A creator is a key pair. Their name and bio are a signed profile.', 'Nobody issues it; nobody can revoke it.'),
        row('Announce', 'Each video is a signed Nostr event (NIP-71) sent to many relays.', 'Any relay can drop it; the others still carry it.'),
        row('Store', 'Encrypted segments and the manifest live on Blossom mirrors, addressed by sha256.', 'A mirror can refuse, but cannot alter a byte without being caught.'),
        row('Pay', 'Each 4-second key is bought from the creator’s key server with Cashu ecash (HTTP 402).', 'The key server learns which segment was bought, not by whom.'),
        row('Find', 'Newest first, by topic, by search, or from creators you follow.', 'Ranking happens in your browser; follows never leave it.'),
      ]),
    ),
    h('p', { class: 'muted' }, 'What is still centralised: the mint holds the ecash (pick one you trust, or several), and each creator’s key server has to be reachable. See docs/TUBE.md for the full list of limitations.'),
  );
}

// ------------------------------------------------------------------ topics & routing

function renderTopics() {
  const counts = new Map<string, number>();
  for (const { v } of videos.values()) for (const t of v.hashtags) counts.set(t, (counts.get(t) ?? 0) + 1);
  $('topics').replaceChildren(
    ...[...counts]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([t]) => h('a', { class: 'tag', href: `#/t/${encodeURIComponent(t)}` }, `#${t}`)),
  );
}

$('search').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = ($('q') as HTMLInputElement).value.trim();
  location.hash = q ? `#/search/${encodeURIComponent(q)}` : '#/';
});

// "Search the whole index" (opt-in): logic in full-search.ts, its parts and its settings in full-search-ui.ts.
const fullSearch = fullSearchUi({
  h, source: config.search, privacy, pool: () => pool,
  wallet: (mint) => tubeMints?.wallets.get(mint),
  during: (fn) => activity.during(fn),
  paid: refreshBalance,
});

// Recommendations, curators' lists and local search (GAPS D3): logic in discover-ui.ts.
const discover = discovery({
  h, show, card, relayErrors, site, nameOf, relayName, enabledRelays,
  pool: () => pool,
  subs: settings.subs,
  remember: (entries, profileEvents) => {
    for (const e of entries) videos.set(e.v.address, e);
    noteProfiles(profileEvents);
  },
  relaySearch: (q) => loadVideos({ search: q }),
  full: fullSearch.full,
});

async function route() {
  navigation++;
  cleanup?.();
  cleanup = undefined;
  privacy.focus(undefined); // the last video's creator has no say in other pages' requests (review 55, M8)
  // Through OHTTP: the page's Nostr poll starts again with this page, whatever it is (nostr-ohttp.ts; review-dec2 2, 3).
  pool.newPage();
  const parts = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  for (const a of document.querySelectorAll('nav.side a[data-route]')) a.classList.toggle('active', (a as HTMLElement).dataset.route === (parts[0] || 'home'));
  window.scrollTo(0, 0);
  try {
    switch (parts[0]) {
      case 'watch':
        return await watch(parts[1]!, parts[2]!);
      case 'live':
        return await watch(parts[1]!, parts[2]!, true);
      case 'c':
        return await channel(parts[1]!);
      case 't':
        return await home({ tag: parts[1] });
      case 'search':
        return await discover.search(parts[1]!); // on this device; relays only if the viewer asks
      case 'foryou':
        return await discover.forYou();
      case 'lists':
        return await discover.lists();
      case 'list':
        return await discover.list(parts[1]!);
      case 'subs':
        return await subscriptions();
      case 'network':
        return network();
      case 'publish':
        return publishPage();
      case 'site':
        return await sitePage();
      case 'about':
        return about();
      default:
        return await home();
    }
  } catch (e) {
    show(h('p', { class: 'warn' }, `Something went wrong: ${(e as Error).message}`));
  }
}

window.addEventListener('hashchange', () => void route());
void fullSearch.full.start(); // (opens an index held on this device; asks no one anything)
await openWallet();
// Channels given away and kept for the viewer's check (opt-in): each checked alone, at its own moment, never while a viewing is busy (audit S4),
// and only while the setting is on (read as stored: another tab may have turned it off). Every tab runs this; they keep their
// checks apart through a Web Lock and localStorage (sharedChecks).
const allPayers = () => (tubeMints ? [...tubeMints.payers.values()] : []);
// Off: any record kept for a check is forgotten (at load, and at each of the scheduler's ticks).
if (!checkOn()) void (activity.forgetStored(), checkLaterOff(allPayers()).catch(() => undefined));
// Without Web Locks, nothing is scheduled at all (scheduleChecks; audit RS1).
scheduleChecks(allPayers, {
  enabled: checkOn,
  off: () => void (activity.forgetStored(), checkLaterOff(allPayers()).catch(() => undefined)),
  // A video playing (a replay too), or a viewing in progress in any tab, playing or paused, or one that paid or
  // settled in the last 10 minutes (audit S4). Asked again by the payer right before each check asks the mint.
  busy: async () => {
    const v = document.querySelector('video');
    return (!!v && !v.paused && !v.ended) || (await activity.busy());
  },
  done: (returned) => void (returned > 0 && (refreshBalance(), alertBar(`A give-away from a closed tab never reached its creator: ${returned} sat of change came back.`))),
  // Change of a closed channel swept back, alone, at its own moment (review 2026-12-23, item 6).
  swept: () => refreshBalance(),
});
// Turned off in another tab: forget here too what this tab still holds in memory.
addEventListener('storage', (e) => {
  if (e.key !== 'tube:checkGiven') return;
  settings.checkGiven = store.get<boolean>('checkGiven', false);
  if (!checkOn()) forgetKept();
});
await route();
