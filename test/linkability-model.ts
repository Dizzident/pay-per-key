/**
 * The observation model behind test/linkability*.test.ts: what each
 * observer receives, recorded from real requests, and what it can link.
 *
 * Every request to an observer (a key server, a mint, a watchtower, a
 * seeder, a release agent) is recorded with the activity it was made for
 * (ground truth: "A", "B", a page load, the top-up), the device that made it,
 * the identifiers it carries (hex strings of 64+ digits, the Y of every
 * secret, decoded tokens, the observer's own answers to POSTs), and the
 * decimal timestamps in it, turned into what they show about the sender's
 * clock (`clock:<offset from the observer's own clock, in 20 s steps>`).
 *
 * Two activities are linked by an observer when they share an identifier it
 * can see or compute, unless other devices share it too: an identifier seen
 * from two devices (a keyset id every wallet uses, a key server's own key,
 * the offset of every correct clock) does not tell one viewer from another.
 * So each scenario runs a crowd of ordinary devices next to the one under
 * test; nothing is treated as global by fiat.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { getDecodedToken, Wallet } from '@cashu/cashu-ts';
import { SpilmanChannel, checkFundingSpend, keysetInfoFromWallet, proofY, type AmountRules, type ChannelParams } from '../src/lib/spilman/index.ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';

/** 'nostr': a Nostr relay; 'nostrgw': the OHTTP gateway beside it; 'ohttp': the OHTTP relay (test/nostr-linkability.test.ts). */
export type Observer = 'ks' | 'mint' | 'tower' | 'seeder' | 'agent' | 'site' | 'search' | 'nostr' | 'nostrgw' | 'ohttp';
export interface Ev {
  to: Observer;
  /** Made by a device (with the activity it was made for), by a service on its own, or what an observer can compute. */
  by: 'viewer' | 'service' | 'derived';
  tag?: string;
  t: number;
  what: string;
  ids: string[];
  /** Features (clock offsets): shared by a service request's every channel. */
  features: string[];
  /** Normalised content (for the anonymity-set check): numbers kept, identifiers blanked. */
  shape?: string;
  /** The HTTP status the observer answered (absent for derived events). */
  status?: number;
  /**
   * A mint request's amounts, proof by proof: inputs (with their Y) and
   * outputs (with their B_). What the mint sees of a swap, a top-up (outputs
   * only) or a melt, whoever made it.
   */
  coins?: { in: Coin[]; out: Coin[] };
}
/** One proof in a mint request: its amount, and its Y (an input) or B_ (an output). */
export interface Coin {
  d: number;
  id: string;
}

export const activity = new AsyncLocalStorage<string>();
/** The device an activity tag belongs to: "c1:A" is device c1's; plain tags are the device under test ("me"). */
export const deviceOf = (tag: string) => (tag.includes(':') ? tag.split(':')[0]! : 'me');

// ------------------------------------------------------------------ clocks

/** Per device: how far its clock is off (ms). Applies to everything that device runs, nothing else. */
export const skews = new Map<string, number>();
const realNow = Date.now.bind(Date);
Date.now = () => {
  const tag = activity.getStore();
  return realNow() + (tag ? (skews.get(deviceOf(tag)) ?? 0) : 0);
};
export const trueNow = realNow;

// ------------------------------------------------------------------ recording

export const state = { events: [] as Ev[], recording: true };
const dest: { url: string; to: Observer }[] = [];
export const observe = (url: string, to: Observer) => void dest.push({ url: url.replace(/\/+$/, ''), to });
export const knownKeysets: string[] = [];
export async function learnKeysets(mint: string) {
  const ids = await fetch(`${mint}/v1/keysets`).then(async (r) => ((await r.json()) as { keysets: { id: string }[] }).keysets.map((k) => k.id), () => [] as string[]);
  for (const id of ids) if (!knownKeysets.includes(id)) knownKeysets.push(id);
  return ids;
}

/**
 * A dishonest observer, or a lost answer: return a Response to answer in
 * place of the real server (the request is not sent), or rewrite the real
 * answer. `tag` is the activity making the request.
 */
export type Tamper = {
  before?: (url: string, init: RequestInit | undefined, tag: string | undefined) => Response | undefined;
  after?: (url: string, init: RequestInit | undefined, tag: string | undefined, res: Response) => Promise<Response>;
};
export const tampers: Tamper[] = [];

/** Unix times (seconds) between 2017 and 2040, as numbers or as decimal strings. */
const STAMP = /\b(1[5-9]\d{8}|2[0-1]\d{8})\b/g;
const isStamp = (n: number) => Number.isInteger(n) && n >= 1.5e9 && n < 2.2e9;

/** Identifiers in a request or response: hex strings of 64+ digits, the Y of every secret; and its decimal timestamps. */
export function idsOf(x: unknown, out = new Set<string>(), stamps: number[] = []): { ids: Set<string>; stamps: number[] } {
  if (typeof x === 'number') {
    if (isStamp(x)) stamps.push(x);
  } else if (typeof x === 'string') {
    if (/^cashu[AB]/.test(x)) {
      try {
        return idsOf(getDecodedToken(x, knownKeysets).proofs.map((p) => ({ ...p, amount: Number(p.amount) })), out, stamps);
      } catch {
        /* not a token */
      }
    }
    if (/^\s*[[{]/.test(x)) {
      try {
        return idsOf(JSON.parse(x), out, stamps);
      } catch {
        /* not JSON */
      }
    }
    for (const m of x.matchAll(/[0-9a-fA-F]{64,}/g)) out.add(m[0].toLowerCase());
    for (const m of x.matchAll(STAMP)) stamps.push(Number(m[0]));
  } else if (Array.isArray(x)) for (const v of x) idsOf(v, out, stamps);
  else if (x && typeof x === 'object') {
    for (const [k, v] of Object.entries(x)) {
      if (k === 'secret' && typeof v === 'string') out.add(proofY(v));
      idsOf(v, out, stamps);
    }
  }
  return { ids: out, stamps };
}

/** What a timestamp shows about the clock that wrote it: its offset from the observer's clock now, in 20 s steps. */
const clockFeature = (stamp: number, nowSec: number) => `clock:${Math.round((stamp - nowSec) / 20) || 0}`;

/** The content with identifiers blanked and timestamps as offsets: equal for two viewers who look alike. */
function shapeOf(x: unknown, nowSec: number): unknown {
  if (typeof x === 'number') return isStamp(x) ? clockFeature(x, nowSec) : x;
  if (typeof x === 'string') {
    if (/^\s*[[{]/.test(x)) {
      try {
        return shapeOf(JSON.parse(x), nowSec);
      } catch {
        /* not JSON */
      }
    }
    if (/^cashu[AB]/.test(x)) {
      try {
        return shapeOf(getDecodedToken(x, knownKeysets).proofs.map((p) => ({ ...p, amount: Number(p.amount) })), nowSec);
      } catch {
        /* not a token */
      }
    }
    if (knownKeysets.includes(x)) return `keyset:${x.slice(0, 10)}`;
    return x.replace(/[0-9a-fA-F]{16,}/g, '#').replace(STAMP, (m) => clockFeature(Number(m), nowSec));
  }
  if (Array.isArray(x)) return x.map((v) => shapeOf(v, nowSec));
  if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, shapeOf(v, nowSec)]));
  return x;
}

/** The amounts of a mint request (NUT-03 swap, NUT-04 mint, NUT-05 melt), proof by proof. */
function coinsOf(body: string): Ev['coins'] {
  let x: { inputs?: { amount: number | string; secret: string }[]; outputs?: { amount: number | string; B_: string }[] };
  try {
    x = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!Array.isArray(x?.inputs) && !Array.isArray(x?.outputs)) return undefined;
  return {
    in: (x.inputs ?? []).map((p) => ({ d: Number(p.amount), id: proofY(p.secret) })),
    out: (x.outputs ?? []).map((o) => ({ d: Number(o.amount), id: o.B_.toLowerCase() })),
  };
}

/**
 * Why a fetch failed, for the log (the flake "could not pay through a channel: fetch failed"): the cause chain,
 * and for a socket error its socket. Bytes already read on it mean a kept-alive connection reused.
 */
function failure(e: unknown): string {
  const parts: string[] = [];
  for (let c = e, i = 0; c instanceof Error && i < 5; c = c.cause, i++) {
    const code = (c as { code?: unknown }).code;
    const s = (c as { socket?: { localPort?: number; remotePort?: number; bytesWritten?: number; bytesRead?: number } }).socket;
    parts.push(`${c.name}: ${c.message}${code ? ` [${String(code)}]` : ''}${s ? ` (socket :${s.localPort} to :${s.remotePort}, ${s.bytesWritten} bytes written and ${s.bytesRead} read on it)` : ''}`);
  }
  return parts.join(' <- ');
}

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const tag = activity.getStore();
  for (const t of tampers) {
    const r = t.before?.(url, init, tag);
    if (r) return r;
  }
  const d = state.recording ? dest.find((x) => url.startsWith(x.url)) : undefined;
  let res = await realFetch(input, init).catch((e: unknown) => {
    const to = dest.find((x) => url.startsWith(x.url))?.to ?? 'unobserved';
    console.log(`    fetch failed: ${init?.method ?? 'GET'} ${url} (${to}${tag ? `, ${tag}` : ''}): ${failure(e)}`);
    throw e;
  });
  for (const t of tampers) if (t.after) res = await t.after(url, init, tag, res);
  if (!d) return res;
  const nowSec = Math.floor(trueNow() / 1000);
  const ids = new Set<string>();
  const stamps: number[] = [];
  const path = new URL(url).pathname;
  idsOf(path.split('/'), ids, stamps);
  const h = new Headers(init?.headers);
  const shown: unknown[] = [path.replace(/[0-9a-f]{16,}/g, ':id')];
  for (const k of ['x-cashu', 'x-ppk-channel', 'x-ppk-referrer', 'x-ppk-commission']) {
    const v = h.get(k);
    if (v) idsOf(v, ids, stamps), shown.push(shapeOf(v, nowSec));
  }
  if (typeof init?.body === 'string') idsOf(init.body, ids, stamps), shown.push(shapeOf(init.body, nowSec));
  // The mint knows what it answered (signatures, DLEQ values); a key server what it sent back.
  // (Only answers to POSTs: a GET's answer, like the mint's keys, is the same for everyone.)
  const text = await res.clone().text().catch(() => '');
  if ((init?.method ?? 'GET') === 'POST' && res.headers.get('content-type')?.includes('json')) idsOf(text, ids, stamps);
  const what = `${init?.method ?? 'GET'} ${path.replace(/[0-9a-f]{16,}/g, ':id')}`;
  const features = [...new Set(stamps.map((s) => clockFeature(s, nowSec)))];
  const coins = d.to === 'mint' && typeof init?.body === 'string' ? coinsOf(init.body) : undefined;
  state.events.push({ to: d.to, by: tag ? 'viewer' : 'service', tag, t: performance.now(), what, ids: [...ids], features, shape: JSON.stringify(shown), status: res.status, ...(coins && { coins }) });
  return res;
}) as typeof fetch;

/** Run `fn` unrecorded (the analysis's own questions to a mint are nobody's activity). */
export async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  state.recording = false;
  try {
    return await fn();
  } finally {
    state.recording = true;
  }
}

const wallets = new Map<string, Promise<Wallet>>();
export function walletFor(mint: string): Promise<Wallet> {
  let w = wallets.get(mint);
  if (!w) {
    const x = new Wallet(mint, { unit: 'sat' });
    w = x.loadMint().then(() => x);
    wallets.set(mint, w);
  }
  return w;
}

export interface StoredChannel {
  channel_id: string;
  sender_secret_key: string;
  params: ChannelParams;
  funding?: { secret: string }[];
}

/**
 * What a receiver can compute about each channel it was offered: the funding
 * outputs, and its own and the payer's commitment outputs at every balance
 * (it checks them at the mint, and could look for them anywhere); for a
 * rerandomized close, the points the mint signed.
 */
export async function derived(evs: Ev[], channels: StoredChannel[]): Promise<Ev[]> {
  const out: Ev[] = [];
  for (const e of evs.filter((x) => x.by === 'viewer' && x.what === 'POST /channel/open')) {
    for (const c of channels) {
      if (!e.ids.includes(c.channel_id)) continue;
      const w = await walletFor(c.params.mint);
      await w.keyChain.ensureKeysetKeys(c.params.keyset_id).catch(() => undefined);
      const ch = SpilmanChannel.fromSecretKey(c.params, c.sender_secret_key, keysetInfoFromWallet(w, c.params.keyset_id), 'sender');
      const ids = new Set<string>();
      const add = (o: { secret: string; B_: string; pubkey?: string; p2pk_e?: string }) => idsOf({ secret: o.secret, B_: o.B_, pubkey: o.pubkey, p2pk_e: o.p2pk_e }, ids);
      for (const o of ch.fundingOutputs()) add(o);
      const R = ch.rerandomized ? (await checkFundingSpend(w.mint, c.funding ?? []).catch(() => undefined))?.randomness : undefined;
      for (let b = 0; b <= c.params.capacity; b++)
        for (const o of ch.commitmentOutputs(b)) {
          add(o);
          if (R && ch.rerandomizedCommitment(o)) ids.add(ch.issuedPoint(o, R));
        }
      out.push({ to: e.to, by: 'derived', tag: e.tag, t: e.t, what: 'derived from the channel', ids: [...ids], features: [] });
    }
  }
  return out;
}

// ------------------------------------------------------------------ analysis

/** Observers that pool what they know, e.g. "ks+mint". */
export type View = string;

/** Identifiers (and features) seen from two or more devices: no help in telling viewers apart. */
export function common(evs: Ev[]): Set<string> {
  const devices = new Map<string, Set<string>>();
  for (const e of evs)
    if (e.tag && e.by !== 'service')
      for (const id of [...e.ids, ...e.features]) devices.set(id, (devices.get(id) ?? new Set()).add(deviceOf(e.tag)));
  return new Set([...devices].filter(([, d]) => d.size > 1).map(([id]) => id));
}

/**
 * The activities of the device under test that an observer (or a pool of
 * them) can link: union-find over shared identifiers. Returns pairs "X-Y"
 * (X < Y), each with example requests.
 */
export function links(evs: Ev[], view: View, exclude = common(evs)): Map<string, string[]> {
  const who = view.split('+');
  const sees = (e: Ev) => who.includes(e.to);
  // Which activity each identifier belongs to (ground truth: where it first appeared from a device, or was derived).
  const owner = new Map<string, string>();
  for (const e of [...evs].sort((a, b) => a.t - b.t)) if (e.by !== 'service' && e.tag) for (const id of e.ids) if (!owner.has(id)) owner.set(id, e.tag);
  // Nodes: whole requests from a device; a service's requests split per activity (its batching is its choice).
  const nodes: { tag?: string; ids: string[]; what: string }[] = [];
  for (const e of evs.filter(sees)) {
    const ids = e.ids.filter((i) => !exclude.has(i));
    const features = e.features.filter((f) => !exclude.has(f));
    if (e.by !== 'service') nodes.push({ tag: e.tag, ids: [...ids, ...features], what: e.what });
    else {
      const groups = new Map<string, string[]>();
      for (const id of ids) {
        const k = owner.get(id) ?? '';
        groups.set(k, [...(groups.get(k) ?? []), id]);
      }
      // What the request shows about a clock is shown about each channel in it.
      for (const [k, g] of groups) nodes.push({ tag: k || undefined, ids: [...g, ...features], what: `${e.what} (service)` });
    }
  }
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  const union = (a: string, b: string) => parent.set(find(a), find(b));
  nodes.forEach((n, i) => {
    parent.set(`n${i}`, `n${i}`);
    // Within one activity everything is linked anyway (timing): its requests are one node.
    if (n.tag) {
      if (!parent.has(`tag:${n.tag}`)) parent.set(`tag:${n.tag}`, `tag:${n.tag}`);
      union(`n${i}`, `tag:${n.tag}`);
    }
    for (const id of n.ids) {
      if (!parent.has(id)) parent.set(id, id);
      union(`n${i}`, id);
    }
  });
  const byRoot = new Map<string, { tags: Set<string>; whats: Set<string> }>();
  nodes.forEach((n, i) => {
    const r = find(`n${i}`);
    const c = byRoot.get(r) ?? { tags: new Set(), whats: new Set() };
    if (n.tag && deviceOf(n.tag) === 'me') c.tags.add(n.tag);
    c.whats.add(`${n.tag ?? '-'}: ${n.what}`);
    byRoot.set(r, c);
  });
  const out = new Map<string, string[]>();
  for (const c of byRoot.values()) {
    const tags = [...c.tags].sort();
    for (let i = 0; i < tags.length; i++) for (let j = i + 1; j < tags.length; j++) out.set(`${tags[i]}-${tags[j]}`, [...c.whats].slice(0, 6));
  }
  return out;
}

/** What made two activities linkable: the shared identifiers (for the failure messages). */
export function why(evs: Ev[], view: View, a: string, b: string, exclude = common(evs)): string[] {
  const who = view.split('+');
  const of = (tag: string) => new Set(evs.filter((e) => who.includes(e.to) && e.tag === tag).flatMap((e) => [...e.ids, ...e.features]).filter((i) => !exclude.has(i)));
  const x = of(a);
  return [...of(b)].filter((i) => x.has(i)).map((i) => (i.length > 20 ? `${i.slice(0, 12)}…` : i));
}

/** Mint requests per activity (a service's split per activity, as above), by kind. */
export function mintLoad(evs: Ev[], tag: string) {
  const owner = new Map<string, string>();
  for (const e of [...evs].sort((a, b) => a.t - b.t)) if (e.by !== 'service' && e.tag) for (const id of e.ids) if (!owner.has(id)) owner.set(id, e.tag);
  const n = { viewerSwaps: 0, serviceSwaps: 0, restores: 0, checks: 0 };
  for (const e of evs.filter((x) => x.to === 'mint')) {
    const mine = e.by === 'viewer' ? e.tag === tag : e.ids.some((i) => owner.get(i) === tag);
    if (!mine) continue;
    if (e.what.endsWith('/swap')) e.by === 'viewer' ? n.viewerSwaps++ : n.serviceSwaps++;
    if (e.what.endsWith('/restore')) n.restores++;
    if (e.what.endsWith('/checkstate')) n.checks++;
  }
  return n;
}

/** What an observer receives from one activity, identifiers blanked: two activities with equal shapes look alike to it. */
export function shape(evs: Ev[], tag: string, to: Observer): string[] {
  return evs.filter((e) => e.by === 'viewer' && e.tag === tag && e.to === to).map((e) => `${e.what} ${e.shape ?? ''}`);
}

// ------------------------------------------------------------------ devices and scenarios

/**
 * A device's channel store, as the browser's (src/web/local-store.ts): an
 * entry per channel (`entries`), each read and written at once, as
 * localStorage is, beside the single entry from before (`load`/`save`).
 * `data`: everything stored now, as one list (the single entry's format; a
 * page given it as that entry moves it into entries). `ever`: every channel it
 * has stored, even one since forgotten (e.g. given away at pagehide): what an
 * observer can derive from a channel does not go away when the viewer
 * deletes it. (A closed channel's change kept for its later sweep is not a
 * channel: its record holds that change and the keys that spend it, which
 * the channel's own record gives already.)
 */
export const memoryStore = (): ProofStore & { readonly data?: string; ever: Map<string, StoredChannel>; entries: NonNullable<ProofStore['entries']> } => {
  const items = new Map<string, string>();
  let single: string | null = null;
  const ever = new Map<string, StoredChannel>();
  const note = (cs: unknown[]) => {
    // (Not change kept for its later sweep: no channel any more, only its outputs and their keys, under an id of its own.)
    for (const c of cs) if (typeof c === 'object' && c !== null && 'channel_id' in c && 'params' in c) ever.set((c as StoredChannel).channel_id, structuredClone(c as StoredChannel));
  };
  return {
    ever,
    get data() {
      if (single === null && !items.size) return undefined;
      return JSON.stringify([...(single ? (JSON.parse(single) as unknown[]) : []), ...[...items.values()].map((v) => JSON.parse(v) as unknown)]);
    },
    load: async () => single,
    save: async (d) => {
      single = d || null;
      if (d) note(JSON.parse(d) as unknown[]);
    },
    entries: {
      all: () => new Map(items),
      get: (id) => items.get(id) ?? null,
      set: (id, d) => {
        items.set(id, d);
        note([JSON.parse(d) as unknown]);
      },
      remove: (id) => void items.delete(id),
    },
  };
};

/** One device: a wallet with its channel store; its activities are tagged "<name>:<activity>" ("me": just "<activity>"). */
export interface Device {
  name: string;
  wallet: ViewerWallet;
  store: ReturnType<typeof memoryStore>;
  payer: () => ChannelPayer;
  /** A new page load: the same stored channels, a fresh ChannelPayer; the viewings of the page before are gone (onPageGone). */
  reload: () => Promise<void>;
  /** Run `fn` as this page goes, at the next reload: e.g. a viewing's KeySession.pageGone() (its lock goes with the page). */
  onPageGone: (fn: () => void) => void;
  run: <T>(tag: string, fn: () => Promise<T>) => Promise<T>;
}

export async function device(name: string, mint: string, o: { topUp?: number; skew?: number } = {}): Promise<Device> {
  const tagOf = (t: string) => (name === 'me' ? t : `${name}:${t}`);
  const run = <T,>(t: string, fn: () => Promise<T>) => activity.run(tagOf(t), fn);
  if (o.skew) skews.set(name, o.skew);
  else skews.delete(name);
  const wallet = await run('topup', async () => {
    const w = await ViewerWallet.open(mint);
    await w.topUp(o.topUp ?? 200);
    return w;
  });
  const store = memoryStore();
  // minLifetime 1: the "refund after expiry" scenario uses a key server with 4 s channels, which the app's payer
  // refuses (review C2); what is linked is measured here, not that floor.
  const opts = { minLifetime: 1 };
  let payer = await ChannelPayer.load(wallet, store, opts);
  const gone: (() => void)[] = [];
  const reload = async () => {
    gone.splice(0).forEach((fn) => fn());
    payer = await ChannelPayer.load(wallet, store, opts);
  };
  return { name, wallet, store, payer: () => payer, reload, onPageGone: (fn) => void gone.push(fn), run };
}

/** The links each view makes among the activities of "me", from everything recorded since `state.events` was reset. */
export async function analyse(name: string, stores: { store: { data?: string; ever?: Map<string, StoredChannel> } }[], views: View[]) {
  const channels = stores.flatMap((d) => (d.store.ever ? [...d.store.ever.values()] : (JSON.parse(d.store.data ?? '[]') as StoredChannel[])));
  const all = [...state.events, ...(await quietly(() => derived(state.events, channels)))];
  const r = {} as Record<View, string[]>;
  for (const v of views) {
    const l = links(all, v);
    r[v] = [...l.keys()].sort();
    if (process.env.PPK_LOG) for (const [k, w] of l) console.log(`  ${name} / ${v}: ${k} via ${w.join(' | ')} [${why(all, v, ...(k.split('-') as [string, string])).join(', ')}]`);
  }
  return { r, events: all };
}


// ------------------------------------------------------------------ amounts (CHANNELS.md, independent review items 4 and 5)
//
// Amounts are not identifiers: two proofs of 8 sat look the same. But the
// mint sees every request's amounts, input by input and output by output,
// and they can still point somewhere:
//  (a) to candidate videos: what a viewing pays, and how (a channel funded
//      for the rest of the video, a token per key at the video's price);
//  (b) back to where a proof came from: its amount is visible when it is
//      made and when it is spent, so an amount few others hold can be
//      followed from one request to the next (item 4);
//  (c) to the wallet: which proofs a viewer spends shows what it holds
//      (item 5: halving, a low balance, the wallet's composition).

/** Requests that move money at the mint (swaps, top-ups, melts) and were answered: not restores or state checks. */
export const moneyMoves = (evs: Ev[]) => evs.filter((e) => e.to === 'mint' && e.coins && /\/v1\/(swap|mint\/bolt\d+|melt\/bolt\d+)$/.test(e.what) && e.status === 200);

/** Identifiers a receiver can derive from the channels (funding and commitment outputs): proofs that belong to channels, not wallets. */
const channelIds = (evs: Ev[]) => new Set(evs.filter((e) => e.by === 'derived').flatMap((e) => e.ids));

/** The activity each identifier belongs to (where it first appeared from a device, or was derived). */
function owners(evs: Ev[]) {
  const owner = new Map<string, string>();
  for (const e of [...evs].sort((a, b) => a.t - b.t)) if (e.by !== 'service' && e.tag) for (const id of e.ids) if (!owner.has(id)) owner.set(id, e.tag);
  return owner;
}

const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);

/**
 * (a) What the mint sees of a viewing's payments, in amounts, from the
 * requests the key server makes for it: each key's token redeemed (`online`:
 * "pay <its value>"); each channel's close ("close <funding> -> <the
 * commitment outputs>"), whose outputs, sorted by amount as NUT-XX orders
 * them, constrain the balance; and the key server's sweep of its own
 * commitment outputs ("sweep <their value>"), which shows its part, so the
 * balance. And one of the viewer's own swaps: the sweep of its change, the
 * other commitment outputs ("change <their value>"), which shows the
 * balance as well, since the close shows the sum of the two parts (review
 * 2026-12-23, item 6: left out until then, which made the key server's
 * later sweep look like it hid the balance while the viewer's sweep, 100 ms
 * after the close, still showed it). The list is sorted: the order of the
 * requests is timing, counted separately. The viewer's other swaps are not
 * here: their amounts depend on its wallet (see `amountShape`).
 */
export function viewingAmounts(evs: Ev[], tag: string): string[] {
  const owner = owners(evs);
  const ch = channelIds(evs);
  const out: string[] = [];
  for (const e of moneyMoves(evs)) {
    const c = e.coins!;
    const sum = c.in.reduce((t, x) => t + x.d, 0);
    if (e.by === 'viewer') {
      // Its change: a swap of commitment outputs only, of a channel of this viewing.
      if (e.tag === tag && c.in.length && c.in.every((x) => ch.has(x.id)) && !c.out.some((x) => ch.has(x.id))) out.push(`change ${sum}`);
      continue;
    }
    if (e.by !== 'service' || !c.in.some((x) => owner.get(x.id) === tag)) continue;
    if (c.out.some((x) => ch.has(x.id))) out.push(`close ${sum} -> ${sorted(c.out.map((x) => x.d)).join(',')}`);
    else if (c.in.every((x) => ch.has(x.id))) out.push(`sweep ${sum}`);
    else out.push(`pay ${sum}`);
  }
  return out.sort();
}

/**
 * (c) The amounts of every request a device makes to the mint for an
 * activity (inputs and outputs, sorted within each request): equal for two
 * viewers whose wallets the mint cannot tell apart.
 */
export function amountShape(evs: Ev[], tag: string): string[] {
  return moneyMoves(evs)
    .filter((e) => e.by === 'viewer' && e.tag === tag)
    .map((e) => `${e.what} in=${sorted(e.coins!.in.map((x) => x.d)).join(',')} out=${sorted(e.coins!.out.map((x) => x.d)).join(',')}`);
}

/**
 * (b) Following amounts (review item 4). Blind signatures cut every
 * cryptographic tie between the request that makes a proof and the one that
 * spends it, but the proof's amount shows at both ends. The observer (the
 * mint; with a key server it knows no more here, since the close itself
 * shows the mint which proofs were a channel's) keeps, for every activity of
 * every device, the wallet proofs it made (outputs of its swaps and
 * top-ups, by amount; channel outputs excluded), less those it spent itself.
 * It cannot know which of them someone else spent since, so they stay
 * candidates. For each wallet proof an activity spends that it could not
 * have made itself:
 *
 * - `sets[activity]`: the fewest activities, on any device, that hold a
 *   proof of that amount (over the activity's inputs): the anonymity set of
 *   its most telling input; one, another activity's: a link;
 * - `joint[activity]`: the fewest activities that could have supplied, alone,
 *   all the wallet proofs of one of its requests (when one could); one,
 *   while the activity held none of them itself: a link too.
 *
 * Within one activity everything is linked by timing (as in `links`), so an
 * activity's requests count as one. A service's request that spends a
 * viewer's wallet proofs (a key server redeeming a token) counts as a spend
 * of the activity that paid it (its inputs only: the outputs are the
 * service's).
 */
export function amountFlow(evs: Ev[]): { links: string[]; sets: Record<string, number>; joint: Record<string, number> } {
  const ch = channelIds(evs);
  const owner = owners(evs);
  const held = new Map<string, Map<number, number>>(); // activity -> amount -> count
  const bump = (tag: string, d: number, n: number) => {
    const m = held.get(tag) ?? new Map<number, number>();
    m.set(d, (m.get(d) ?? 0) + n);
    held.set(tag, m);
  };
  const links = new Set<string>();
  const sets: Record<string, number> = {};
  const joint: Record<string, number> = {};
  const spender = (e: Ev) => (e.by === 'viewer' ? e.tag : e.coins!.in.map((x) => (ch.has(x.id) ? undefined : owner.get(x.id))).find(Boolean));
  for (const e of moneyMoves(evs).filter((x) => spender(x)).sort((a, b) => a.t - b.t)) {
    const tag = spender(e)!;
    const ins = e.coins!.in.filter((x) => !ch.has(x.id)).map((x) => x.d);
    if (ins.length) {
      for (const d of ins) {
        if ((held.get(tag)?.get(d) ?? 0) > 0) continue; // perhaps its own: says nothing
        const cands = [...held].filter(([, m]) => (m.get(d) ?? 0) > 0).map(([t]) => t);
        sets[tag] = Math.min(sets[tag] ?? Infinity, cands.length);
        if (cands.length === 1) links.add([tag, cands[0]!].sort().join('-'));
      }
      const need = new Map<number, number>();
      for (const d of ins) need.set(d, (need.get(d) ?? 0) + 1);
      const could = [...held].filter(([t, m]) => t !== tag && [...need].every(([d, n]) => (m.get(d) ?? 0) >= n)).map(([t]) => t);
      // (None could: the proofs came from several activities, which this measure does not try to tell.)
      if (could.length) joint[tag] = Math.min(joint[tag] ?? Infinity, could.length);
      if (could.length === 1 && !held.get(tag)) links.add([tag, could[0]!].sort().join('-'));
      for (const d of ins) if ((held.get(tag)?.get(d) ?? 0) > 0) bump(tag, d, -1);
    }
    if (e.by === 'viewer') for (const x of e.coins!.out) if (!ch.has(x.id)) bump(tag, x.d, 1);
  }
  return { links: [...links].sort(), sets, joint };
}

// ------------------------------------------------------------------ (a) amounts over a catalogue
//
// What one viewing's amounts tell the mint depends on every other video
// that would show the same: an anonymity set over a catalogue. A recorded
// viewing covers a handful of videos, so the amounts are predicted for any
// video (`predictAmounts`), and the test checks the prediction against
// recorded viewings of real videos, in every way a viewing ends.

/** A video: its length in 4-second segments and its price per segment (sat). */
export interface Video {
  segments: number;
  price: number;
}
/**
 * How a viewing ends: watched to the end; left in the app (its channels
 * settled at what was bought); cut short (tab closed: each channel with
 * something left given away whole; a full one is forgotten with nothing sent,
 * and the key server closes it itself about 5 minutes before it expires, at
 * its capacity; that close shows the funding's locktime, so the mint can still
 * tie it to the viewing: audit F5).
 */
export type Ending = 'end' | 'left' | 'given';
/**
 * How channels are sized: at most `segments` keys each; `fixed`: always
 * exactly that many keys' worth (else the rest of the video, at most that).
 * `roundUp` (catalogue only, not built): a channel closed below its capacity
 * is paid up to the next power of two keys ('pow2') or in full ('full').
 * `sweepLater` (built 2026-12-23: the key server's default,
 * `channels.sweepDelaySec`): the key server sweeps its part of a close at a
 * later random moment of its own, not at once, so the mint cannot tie the
 * sweep (which shows the key server's part exactly) to the close by timing;
 * the close alone shows only the sum of both parts, split into outputs. A
 * full channel's close it sweeps at once when it closes it to raise cash
 * (`closeIdle`); that sweep shows nothing its close does not (the whole
 * capacity is the key server's), so the model counts it the same.
 * `changeLater`: the viewer sweeps its change (its part of the close) at a
 * later moment of its own too, alone (review 2026-12-23, item 6). Without
 * it the viewer's sweep follows the close at once and shows the balance as
 * the key server's would (the close shows the sum of both parts): the key
 * server sweeping later then hides nothing of a close that leaves change.
 */
export interface Sizing {
  segments: number;
  fixed: boolean;
  roundUp?: 'pow2' | 'full';
  sweepLater?: boolean;
  changeLater?: boolean;
}

/** The value of a token paying `price` with its redemption fee (cashu-ts `send` with `includeFees`). */
export function tokenTotal(price: number, rules: AmountRules): number {
  const n = rules.select(price).length;
  let fee = rules.feeForInputs(n);
  while (rules.feeForInputs(n + rules.select(fee).length) > fee) fee++;
  return price + fee;
}

/**
 * What the mint sees of a channel's close at `balance` (its funding, the inputs' sum, and the commitment outputs),
 * of the key server's sweep of its part, and of the viewer's sweep of its change (when there is change worth more
 * than the fee to sweep it, as ChannelPayer does), each unless done later (`Sizing`).
 */
export function closeAmounts(capacity: number, balance: number, rules: AmountRules, sweepLater = false, changeLater = false): string[] {
  const F = rules.minimumFundingAmount(capacity);
  const receiver = rules.inverseValue(balance);
  const sender = rules.valueAfterFees(F) - receiver;
  const outs = [...rules.select(receiver), ...rules.select(sender)];
  const change = sender > 0 && sender - rules.feeForInputs(rules.select(sender).length) > 0;
  return [`close ${F} -> ${sorted(outs).join(',')}`, ...(sweepLater ? [] : [`sweep ${receiver}`]), ...(changeLater || !change ? [] : [`change ${sender}`])];
}

/** The balance a channel is closed at: what was bought, unless paid up (`roundUp`). */
function closedAt(bought: number, capacity: number, price: number, roundUp: Sizing['roundUp']) {
  if (!roundUp || bought >= capacity) return bought;
  if (roundUp === 'full') return capacity;
  return Math.min(capacity, 2 ** Math.ceil(Math.log2(bought / price)) * price);
}

/**
 * An `online` viewing whose free mirrors were busy, so that it bought a share
 * of its segments from a paid seeder with a token each (docs/SEEDING.md): the
 * seeder's price per segment, and the share of the viewing's segments bought
 * from it (rounded up). The mint is taken to tell the seeder's redemptions
 * from the key server's (each redeems on its own connection), the most it
 * could: they are counted apart, as "seed <token>".
 */
export interface Seeded {
  price: number;
  share: number;
}

/**
 * A viewing of `v` that bought its first `keys` keys and ended as `end`,
 * from what the mint sees (the strings of `viewingAmounts`): `units`, the
 * distinct requests (a channel's close; a key's token; a seeder's token), and
 * `key`, all of them together (what the mint learns if it can group the
 * viewing's requests, by timing). `extra`: keys paid beyond those bought
 * (`roundUp`). `seeded`: an `online` viewing that bought segments from a
 * paid seeder with tokens.
 */
export function viewingObservation(mode: 'online' | 'channel', v: Video, keys: number, end: Ending, rules: AmountRules, sizing: Sizing, cache = new Map<string, string[]>(), seeded?: Seeded) {
  if (mode === 'online') {
    const unit = `pay ${tokenTotal(v.price, rules)}`;
    if (!seeded) return { units: [unit], key: `${unit} x${keys}`, extra: 0 };
    const bytes = `seed ${tokenTotal(seeded.price, rules)}`;
    return { units: [unit, bytes], key: `${unit} x${keys}|${bytes} x${Math.ceil(seeded.share * keys)}`, extra: 0 };
  }
  const close = (c: number, b: number) => {
    const k = `${c}/${b}`;
    let s = cache.get(k);
    if (s === undefined) cache.set(k, (s = closeAmounts(c, b, rules, sizing.sweepLater, sizing.changeLater)));
    return s;
  };
  const S = sizing.segments;
  const full = Math.ceil(keys / S) - 1; // channels bought to the end (all but the last)
  const i = full * S; // the last channel opened at this key
  const capacity = (sizing.fixed ? S : Math.min(S, v.segments - i)) * v.price;
  const bought = (keys - i) * v.price;
  const balance = end === 'given' ? capacity : closedAt(bought, capacity, v.price, sizing.roundUp);
  const last = close(capacity, balance);
  const fullUnits = close(S * v.price, S * v.price);
  // Grouped by timing, the viewing's closes (and sweeps) together: what each close shows, how many of the full ones.
  return { units: full ? [...fullUnits, ...last] : last, key: `${fullUnits.join(';')}x${full}|${last.join(';')}`, extra: (balance - bought) / v.price, full, fullUnits, last };
}

/**
 * The same, as the sorted list `viewingAmounts` gives for a recorded viewing:
 * what the mint sees while the viewing ends. Cut short (`given`), only the
 * channel with something left is closed then (its give-away, at its
 * capacity); the full ones are forgotten with nothing sent, and the key
 * server closes them itself before they expire, at their capacity (audit
 * F5). With nothing left in the last channel either, nothing is sent then.
 * `later`: also count those later closes, as `viewingObservation` does: the
 * same amounts, and still the viewing's for the mint, which saw each full
 * channel funded during the viewing and sees, in its close, the funding
 * proofs' locktime (the channel's expiry: the key server's time when it was
 * set up, plus its lifetime). So the catalogue counts them with the viewing.
 */
export function predictAmounts(mode: 'online' | 'channel', v: Video, keys: number, end: Ending, rules: AmountRules, sizing: Sizing, opts: { later?: boolean; seeder?: { price: number; segments: number } } = {}): string[] {
  // (A seeder's redemptions are "pay" here, as `viewingAmounts` records them: the recording cannot tell who redeemed.)
  if (mode === 'online') return [...Array.from({ length: keys }, () => `pay ${tokenTotal(v.price, rules)}`), ...Array.from({ length: opts.seeder?.segments ?? 0 }, () => `pay ${tokenTotal(opts.seeder!.price, rules)}`)].sort();
  const o = viewingObservation(mode, v, keys, end, rules, sizing) as ReturnType<typeof viewingObservation> & { full: number; fullUnits: string[]; last: string[] };
  if (end === 'given' && !opts.later) return o.extra > 0 ? [...o.last].sort() : [];
  return [...Array.from({ length: o.full }, () => o.fullUnits).flat(), ...o.last].sort();
}

/** mulberry32: a small seeded generator, so the catalogue is the same every run. */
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

/** The synthetic catalogue's price mix: sat per 4-s segment, and the share of videos at each. */
export const CATALOGUE_PRICES: [price: number, share: number][] = [[1, 0.4], [2, 0.25], [3, 0.1], [5, 0.15], [10, 0.1]];

/**
 * A synthetic catalogue (no real data; the assumptions are stated so they can
 * be checked): lengths log-normal with a median of 6 minutes and σ = 1.2 in
 * log space (10% under 77 s, 10% over 28 min), clamped to 8 s – 3 h, in
 * 4-second segments; prices per segment as CATALOGUE_PRICES.
 */
export function catalogue(n = 10_000, seed = 7): Video[] {
  const r = rng(seed);
  const out: Video[] = [];
  for (let i = 0; i < n; i++) {
    const z = Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
    const seconds = Math.min(3 * 3600, Math.max(8, 360 * Math.exp(1.2 * z)));
    let u = r();
    let price = CATALOGUE_PRICES[CATALOGUE_PRICES.length - 1]![0];
    for (const [p, share] of CATALOGUE_PRICES) if ((u -= share) < 0) {
      price = p;
      break;
    }
    out.push({ segments: Math.ceil(seconds / 4), price });
  }
  return out;
}

/**
 * Anonymity sets of every viewing of the catalogue that ends as `end` (for
 * `left` and `given`, after each number of keys, 1 to the video's length,
 * each weighing 1/length so every video weighs the same): how many videos of
 * the catalogue could have produced what the mint saw. `perUnit`: of its
 * most telling request alone (a channel's close; a key's token); `grouped`:
 * of all its requests together (the mint grouping them by timing, as the
 * linkability model assumes within one activity). Viewings are in the same
 * order for every mode and sizing, so two runs compare viewing by viewing.
 * `seeded`: every viewing bought that share of its segments from a paid
 * seeder with tokens (`online` only), and is compared with the others that
 * did: which videos are seeded at all is not an amount (docs/SEEDING.md).
 */
export function anonymitySets(videos: Video[], mode: 'online' | 'channel', end: Ending, rules: AmountRules, sizing: Sizing, seeded?: Seeded) {
  const cache = new Map<string, string[]>();
  type Count = { n: number; last: number };
  const units: Count[][] = [];
  const keys: Count[] = [];
  const weights: number[] = [];
  const extra: number[] = [];
  // Distinct videos per observation; videos are visited in order, so "a new video" is "not the last one counted".
  const byUnit = new Map<string, Count>();
  const byKey = new Map<string, Count>();
  const add = (m: Map<string, Count>, k: string, vi: number) => {
    let c = m.get(k);
    if (!c) m.set(k, (c = { n: 1, last: vi }));
    else if (c.last !== vi) {
      c.n++;
      c.last = vi;
    }
    return c;
  };
  videos.forEach((v, vi) => {
    const first = end === 'end' ? v.segments : 1;
    for (let k = first; k <= v.segments; k++) {
      const o = viewingObservation(mode, v, k, end, rules, sizing, cache, seeded);
      units.push(o.units.map((u) => add(byUnit, u, vi)));
      keys.push(add(byKey, o.key, vi));
      weights.push(1 / (v.segments - first + 1));
      extra.push(o.extra);
    }
  });
  return {
    weights,
    perUnit: units.map((us) => us.reduce((m, c) => Math.min(m, c.n), Infinity)),
    grouped: keys.map((c) => c.n),
    /** Keys paid beyond those bought, per viewing (`roundUp`). */
    extra,
  };
}

/** Weighted summary of a distribution of anonymity sets: 10th percentile, median, and the share of viewings narrowed to `few` videos or fewer. */
export function summarise(sets: number[], weights: number[], few = 10) {
  const order = sets.map((s, i) => [s, weights[i]!] as const).sort((a, b) => a[0] - b[0]);
  const total = weights.reduce((t, w) => t + w, 0);
  const at = (q: number) => {
    let acc = 0;
    for (const [s, w] of order) if ((acc += w) >= q * total) return s;
    return order[order.length - 1]![0];
  };
  const under = order.filter(([s]) => s <= few).reduce((t, [, w]) => t + w, 0) / total;
  return { p10: at(0.1), median: at(0.5), few: Math.round(under * 1000) / 10 };
}
