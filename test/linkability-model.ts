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
import { SpilmanChannel, checkFundingSpend, keysetInfoFromWallet, proofY, type ChannelParams } from '../src/lib/spilman/index.ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';

export type Observer = 'ks' | 'mint' | 'tower' | 'seeder' | 'agent' | 'site' | 'search';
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

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const tag = activity.getStore();
  for (const t of tampers) {
    const r = t.before?.(url, init, tag);
    if (r) return r;
  }
  const d = state.recording ? dest.find((x) => url.startsWith(x.url)) : undefined;
  let res = await realFetch(input, init);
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
  state.events.push({ to: d.to, by: tag ? 'viewer' : 'service', tag, t: performance.now(), what, ids: [...ids], features, shape: JSON.stringify(shown), status: res.status });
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
 * A device's channel store: one localStorage entry. `ever`: every channel it
 * has stored, even one since forgotten (e.g. given away at pagehide): what an
 * observer can derive from a channel does not go away when the viewer
 * deletes it. Read at once (`read`), as localStorage is.
 */
export const memoryStore = (): ProofStore & { data?: string; ever: Map<string, StoredChannel> } => {
  const s: ProofStore & { data?: string; ever: Map<string, StoredChannel> } = {
    ever: new Map(),
    read: () => s.data ?? null,
    load: async () => s.data ?? null,
    save: async (d) => {
      s.data = d;
      for (const c of JSON.parse(d) as StoredChannel[]) if (c.channel_id) s.ever.set(c.channel_id, structuredClone(c));
    },
  };
  return s;
};

/** One device: a wallet with its channel store; its activities are tagged "<name>:<activity>" ("me": just "<activity>"). */
export interface Device {
  name: string;
  wallet: ViewerWallet;
  store: ReturnType<typeof memoryStore>;
  payer: () => ChannelPayer;
  /** A new page load: the same stored channels, a fresh ChannelPayer. */
  reload: () => Promise<void>;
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
  let payer = await ChannelPayer.load(wallet, store);
  return { name, wallet, store, payer: () => payer, reload: async () => void (payer = await ChannelPayer.load(wallet, store)), run };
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
