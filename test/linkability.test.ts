/**
 * What each observer can link, measured from what it actually receives.
 *
 * Real viewings run against the local mint through the app's own purchase
 * code (KeySession, ChannelPayer). Every request to the key server, the mint
 * and the watchtower is recorded with its body, headers, response and time,
 * and with the activity it was made for (ground truth: "A", "B", a page
 * load, the top-up). Each observer then links two requests when they share
 * an identifier it can see or compute:
 *
 * - the key server: everything in the requests it receives (channel ids,
 *   payment signatures, token proofs, keys inside secrets), plus everything
 *   it can derive from a channel's parameters (the funding and commitment
 *   outputs at every balance: their B_, secrets, Ys and keys);
 * - the mint: everything in its requests and its own responses (Ys, secrets,
 *   C, B_, C_, DLEQ values, keys inside secrets);
 * - the key server and the mint together: both;
 * - the watchtower: the uploads it receives.
 *
 * A link between two activities (two viewings, or a viewing and a later page
 * load, or a viewing and the top-up that funded the wallet) is what a mode
 * must not add. Within one viewing everything is linked anyway by timing and
 * content id, in every mode, and is not counted. Links by connection (IP
 * address) are out of scope: they link everything in every mode (GAPS V1),
 * so the model assumes requests that carry no network identity.
 *
 * Requests a service (the key server, the tower) makes on its own count for
 * the observers that see them, but only as items of the channels they are
 * about: when the key server checks many channels in one request, that says
 * nothing about who paid for them (it is the key server's choice), so such a
 * request is split per activity before linking.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDecodedToken } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession } from '../src/web/session.ts';
import { startWatchtower, towerAccount } from '../src/tube/watchtower.ts';
import { SpilmanChannel, checkFundingSpend, keysetInfoFromWallet, proofY, type ChannelParams } from '../src/lib/spilman/index.ts';
import type { ChannelOffer } from '../src/lib/channel-wire.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
/** A mint that does NUT-03 PR #463 rerandomized swaps (npm run mint:start:rr), for rerandomized channels. */
const MINT_RR = process.env.PPK_MINT_RR ?? 'http://127.0.0.1:3341';
const keysetsOf = (m: string) => fetch(`${m}/v1/keysets`).then(async (r) => ((await r.json()) as { keysets: { id: string }[] }).keysets.map((k) => k.id), () => undefined);
const rrUp = await fetch(`${MINT_RR}/v1/info`).then(async (r) => !!((await r.json()) as { nuts?: Record<string, { rerandomize?: boolean }> }).nuts?.['3']?.rerandomize, () => false);
const keysetIds = [...((await keysetsOf(MINT)) ?? []), ...((rrUp && (await keysetsOf(MINT_RR))) || [])];
const up = keysetIds.length > 0;
/** The same for everyone: keyset ids (V2 ids are 66 hex digits). */
const global = new Set(keysetIds.map((k) => k.toLowerCase()));
const log = process.env.PPK_LOG ? (tag: string) => (m: string) => console.log(`  [${tag}] ${m}`) : () => () => undefined;

// ------------------------------------------------------------------ recording

type Observer = 'ks' | 'mint' | 'tower';
interface Ev {
  to: Observer;
  /** Made by the viewer (with the activity it was made for), or by a service on its own. */
  by: 'viewer' | 'service' | 'derived';
  tag?: string;
  t: number;
  what: string;
  ids: string[];
}

const activity = new AsyncLocalStorage<string>();
let events: Ev[] = [];
let recording = true;
const dest: { url: string; to: Observer }[] = [{ url: MINT, to: 'mint' }, { url: MINT_RR, to: 'mint' }];

/** Every identifier in a request or response: hex strings of 64+ digits, and the Y of every secret. */
function idsOf(x: unknown, out = new Set<string>()): Set<string> {
  if (typeof x === 'string') {
    if (/^cashu[AB]/.test(x)) {
      try {
        return idsOf(getDecodedToken(x, keysetIds).proofs.map((p) => ({ ...p, amount: Number(p.amount) })), out);
      } catch {
        /* not a token */
      }
    }
    if (/^\s*[[{]/.test(x)) {
      try {
        return idsOf(JSON.parse(x), out);
      } catch {
        /* not JSON */
      }
    }
    for (const m of x.matchAll(/[0-9a-fA-F]{64,}/g)) out.add(m[0].toLowerCase());
    return out;
  }
  if (Array.isArray(x)) for (const v of x) idsOf(v, out);
  else if (x && typeof x === 'object') {
    for (const [k, v] of Object.entries(x)) {
      if (k === 'secret' && typeof v === 'string') out.add(proofY(v));
      idsOf(v, out);
    }
  }
  return out;
}

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const d = recording ? dest.find((x) => url.startsWith(x.url)) : undefined;
  const res = await realFetch(input, init);
  if (!d) return res;
  const tag = activity.getStore();
  const ids = new Set<string>();
  idsOf(new URL(url).pathname.split('/'), ids);
  const h = new Headers(init?.headers);
  for (const k of ['x-cashu', 'x-ppk-channel']) if (h.get(k)) idsOf(h.get(k), ids);
  if (typeof init?.body === 'string') idsOf(init.body, ids);
  // The mint knows what it answered (signatures, DLEQ values); the key server what it sent back.
  const text = await res.clone().text().catch(() => '');
  // (Only answers to POSTs: a GET's answer, like the mint's keys, is the same for everyone.)
  if ((init?.method ?? 'GET') === 'POST' && res.headers.get('content-type')?.includes('json')) idsOf(text, ids);
  const what = `${init?.method ?? 'GET'} ${new URL(url).pathname.replace(/[0-9a-f]{16,}/g, ':id')}`;
  events.push({ to: d.to, by: tag ? 'viewer' : 'service', tag, t: performance.now(), what, ids: [...ids] });
  return res;
}) as typeof fetch;

/**
 * What the key server can compute about each channel it was offered: the
 * funding outputs, and its own and the viewer's commitment outputs at every
 * balance (it checks them at the mint, and could look for them anywhere).
 */
async function derived(evs: Ev[], senderKeys: Map<string, string>, wallet: ViewerWallet): Promise<Ev[]> {
  const out: Ev[] = [];
  for (const e of evs.filter((x) => x.to === 'ks' && x.what === 'POST /channel/open')) {
    for (const [id, sk] of senderKeys) {
      if (!e.ids.includes(id)) continue;
      const params = paramsById.get(id)!;
      const ch = SpilmanChannel.fromSecretKey(params, sk, keysetInfoFromWallet(wallet.wallet, params.keyset_id), 'sender');
      const ids = new Set<string>();
      const add = (o: { secret: string; B_: string; pubkey?: string; p2pk_e?: string }) => idsOf({ secret: o.secret, B_: o.B_, pubkey: o.pubkey, p2pk_e: o.p2pk_e }, ids);
      for (const o of ch.fundingOutputs()) add(o);
      // A rerandomized close has the mint sign other points (B_ + t(R)G): the key server learns R from the close.
      const R = ch.rerandomized ? (await checkFundingSpend(wallet.wallet.mint, fundingById.get(id)!)).randomness : undefined;
      for (let b = 0; b <= params.capacity; b++)
        for (const o of ch.commitmentOutputs(b)) {
          add(o);
          if (R && ch.rerandomizedCommitment(o)) ids.add(ch.issuedPoint(o, R));
        }
      out.push({ to: 'ks', by: 'derived', tag: e.tag, t: e.t, what: 'derived from the channel', ids: [...ids] });
    }
  }
  return out;
}
const paramsById = new Map<string, ChannelParams>();
const fundingById = new Map<string, { secret: string }[]>();

// ------------------------------------------------------------------ analysis

type View = 'ks' | 'mint' | 'ks+mint' | 'tower';

/**
 * The activities an observer can link to each other: union-find over shared
 * identifiers. Returns pairs "X-Y" (X < Y), with the identifier kinds that
 * did it, and each pair's example requests.
 */
function links(evs: Ev[], view: View, exclude: Set<string>): Map<string, string[]> {
  const sees = (e: Ev) => (view === 'ks+mint' ? e.to === 'ks' || e.to === 'mint' : e.to === view);
  // Which activity each identifier belongs to (ground truth: where it first appeared from the viewer, or was derived).
  const owner = new Map<string, string>();
  for (const e of [...evs].sort((a, b) => a.t - b.t)) if (e.by !== 'service' && e.tag) for (const id of e.ids) if (!owner.has(id)) owner.set(id, e.tag);
  // Nodes: whole requests from the viewer; a service's requests split per activity.
  const nodes: { tag?: string; ids: string[]; what: string }[] = [];
  for (const e of evs.filter(sees)) {
    const ids = e.ids.filter((i) => !exclude.has(i));
    if (e.by !== 'service') nodes.push({ tag: e.tag, ids, what: e.what });
    else {
      const groups = new Map<string, string[]>();
      for (const id of ids) {
        const k = owner.get(id) ?? '';
        groups.set(k, [...(groups.get(k) ?? []), id]);
      }
      for (const [k, g] of groups) nodes.push({ tag: k || undefined, ids: g, what: `${e.what} (service)` });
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
    for (const id of n.ids) {
      if (!parent.has(id)) parent.set(id, id);
      union(`n${i}`, id);
    }
  });
  const byRoot = new Map<string, { tags: Set<string>; whats: Set<string> }>();
  nodes.forEach((n, i) => {
    const r = find(`n${i}`);
    const c = byRoot.get(r) ?? { tags: new Set(), whats: new Set() };
    if (n.tag) c.tags.add(n.tag);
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

/** Mint requests per activity (a service's split per activity, as above), by kind. */
function mintLoad(evs: Ev[], tag: string) {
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

// ------------------------------------------------------------------ the test

const memoryStore = (): ProofStore & { data?: string } => {
  const s: ProofStore & { data?: string } = { load: async () => s.data ?? null, save: async (d) => void (s.data = d) };
  return s;
};

function suite(MINT: string, rerandomized: boolean) {
describe(`linkability${rerandomized ? ', rerandomized channels' : ''}: what the key server, the mint, both, and a watchtower can link (needs a local test mint)`, { skip: (rerandomized ? rrUp : up) ? false : `no ${rerandomized ? 'rerandomizing ' : ''}mint at ${MINT}` }, () => {
  let root: string;
  let videos: PackageResult[];
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let seeder: Awaited<ReturnType<typeof startSeeder>>;
  let tower: Awaited<ReturnType<typeof startWatchtower>>;
  let offer: ChannelOffer;
  let exclude: Set<string>;
  const accountSk = newSecpKey().sk;
  const results: Record<string, Record<View, string[]>> = {};
  const loads: Record<string, ReturnType<typeof mintLoad>> = {};

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-link-'));
    tower = await startWatchtower({ name: 'tower', dir: join(root, 'tower'), mintUrl: MINT, fee: 1, checkMs: 3_600_000, log: log('tower') });
    const creator = newSecpKey();
    ks = await startKeyServer({
      outDir: root, mintUrl: MINT, stateFile: ':memory:', log: log('ks'),
      channels: { privkey: creator.sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, watchtower: { url: tower.url, accountSk, everyMs: 3_600_000, idleSec: 1 } },
    });
    seeder = await startSeeder({ roots: { '/content': join(root, 'public') } });
    const keys = generateCreatorKeys();
    const common = { generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: keys, outDir: root, pricePerSegment: 1 };
    videos = [await packageContent({ ...common, title: 'A' }), await packageContent({ ...common, title: 'B' })];
    dest.push({ url: ks.url, to: 'ks' }, { url: tower.url, to: 'tower' });
    offer = (await (await fetch(`${ks.url}/channel/info`)).json()) as ChannelOffer;
    // The key server's own long-term keys are no link between its payers.
    exclude = new Set([offer.receiver_pubkey, offer.receiver_pubkey.slice(2), towerAccount(accountSk), ...global]);
  });
  after(async () => {
    await ks.close();
    await seeder.close();
    await tower.close();
    await rm(root, { recursive: true, force: true });
  });

  const manifestUrl = (v: PackageResult) => `${seeder.url}/content/${v.contentId}/manifest.json`;

  /** One scenario: a fresh viewer (wallet topped up), then `run`; returns the links per observer. */
  async function scenario(name: string, run: (ctx: { wallet: ViewerWallet; store: ReturnType<typeof memoryStore>; payer: () => ChannelPayer; reload: () => Promise<void> }) => Promise<void>) {
    events = [];
    const wallet = await activity.run('topup', async () => {
      const w = await ViewerWallet.open(MINT);
      await w.topUp(200);
      return w;
    });
    const store = memoryStore();
    let payer = await ChannelPayer.load(wallet, store);
    await run({ wallet, store, payer: () => payer, reload: async () => void (payer = await ChannelPayer.load(wallet, store)) });
    await new Promise((r) => setTimeout(r, 100)); // the key server's batched first checks
    // Finally the viewer spends everything left in the wallet: if the mint had been shown any of
    // these proofs before (say, asked whether they are spent), this spend would link to that.
    await activity.run('spend', async () => {
      const left = await wallet.withdraw();
      const payee = await ViewerWallet.open(MINT);
      await payee.receive(left);
    });
    // What the key server can derive: from the channel parameters and the sender keys we hold (the same channel secret).
    const senderKeys = new Map<string, string>();
    for (const s of JSON.parse(store.data ?? '[]') as { channel_id: string; sender_secret_key: string; params: ChannelParams; funding?: { secret: string }[] }[]) {
      senderKeys.set(s.channel_id, s.sender_secret_key);
      paramsById.set(s.channel_id, s.params);
      fundingById.set(s.channel_id, s.funding ?? []);
    }
    recording = false; // (the analysis's own questions to the mint are nobody's activity)
    const all = [...events, ...(await derived(events, senderKeys, wallet))];
    recording = true;
    if (process.env.PPK_DEBUG) {
      const seen = new Map<string, Set<string>>();
      for (const e of all) for (const id of e.ids) seen.set(id, (seen.get(id) ?? new Set()).add(`${e.tag ?? '-'}:${e.to}:${e.by}:${e.what}`));
      for (const [id, w] of seen) if (new Set([...w].map((x) => x.split(':')[0])).size > 1) console.log('SHARED', id, id.length, [...w].slice(0, 5).join(' | '));
    }
    const r = {} as Record<View, string[]>;
    for (const v of ['ks', 'mint', 'ks+mint', 'tower'] as View[]) {
      const l = links(all, v, v === 'mint' ? new Set(global) : exclude);
      r[v] = [...l.keys()].sort();
      if (process.env.PPK_LOG) for (const [k, w] of l) console.log(`  ${name} / ${v}: ${k} via ${w.join(' | ')}`);
    }
    results[name] = r;
    for (const tag of ['A', 'B']) loads[`${name} ${tag}`] = mintLoad(all, tag);
    return { r, events: all };
  }

  /** Watch a video's first `keys` keys as the app does; `settle`: the viewing ends (video ended, or the viewer left the page in the app). */
  async function watch(tag: string, payer: ChannelPayer, wallet: ViewerWallet, v: PackageResult, mode: 'online' | 'channel', o: { keys?: number; settle?: boolean; scope?: string } = {}) {
    return activity.run(tag, async () => {
      const s = new KeySession(v.signed.manifest, manifestUrl(v), wallet, { budget: 100, mode, channels: payer, onEvent: () => undefined, channelScope: o.scope });
      const n = o.keys ?? v.signed.manifest.segments.length;
      for (let i = 0; i < n; i++) await s.buyKey(i);
      assert.equal(s.keys.size, n);
      if (o.settle && mode === 'channel') assert.equal((await payer.settle(v.signed.manifest.keyServer, { scope: s.scope })).closed, 1, 'its channel closed and the change swept');
      return s;
    });
  }

  const none = { ks: [], mint: [], 'ks+mint': [], tower: [] };

  it('online (a fresh token per key): no observer links two viewings, or a viewing to the top-up', async () => {
    const { r } = await scenario('online', async ({ wallet, payer }) => {
      await watch('A', payer(), wallet, videos[0]!, 'online');
      await watch('B', payer(), wallet, videos[1]!, 'online');
    });
    assert.deepEqual(r, none);
  });

  it("today's channels (one per creator, reused): the key server links the two viewings, and so do the key server and mint together", async () => {
    const { r } = await scenario('channel per creator', async ({ wallet, payer }) => {
      // (Half of A: its channel, sized for the rest of A, has room left for B.)
      await watch('A', payer(), wallet, videos[0]!, 'channel', { scope: 'creator', keys: 2 });
      await watch('B', payer(), wallet, videos[1]!, 'channel', { scope: 'creator', keys: 2, settle: true });
      assert.equal(payer().list().length, 1, 'one channel for both');
    });
    assert.deepEqual(r.ks, ['A-B']);
    assert.deepEqual(r['ks+mint'], ['A-B']);
    assert.deepEqual(r.mint, [], 'the mint alone sees one channel: nothing to link');
  });

  it('a channel per viewing, settled at its end: links nothing more than online, for every observer', async () => {
    const { r, events: evs } = await scenario('channel per viewing', async ({ wallet, payer }) => {
      // A: the viewer leaves after 1 of 4 keys (in the app): there is change to sweep back (and spend in B).
      await watch('A', payer(), wallet, videos[0]!, 'channel', { keys: 1, settle: true });
      await ks.uploadToTower();
      await watch('B', payer(), wallet, videos[1]!, 'channel', { settle: true });
      assert.deepEqual(payer().list().map((c) => c.mode), rerandomized ? ['rerandomized', 'rerandomized'] : ['ordinary', 'ordinary']);
      await new Promise((r) => setTimeout(r, 1100));
      await ks.uploadToTower();
    });
    assert.deepEqual(r, none);
    // A per-viewing channel closes while the viewer is there: the tower never hears of it.
    assert.equal(evs.filter((e) => e.to === 'tower').length, 0, 'nothing uploaded to the tower');
    // And the viewer makes no request for a viewing once the next has begun.
    const bStart = Math.min(...evs.filter((e) => e.tag === 'B').map((e) => e.t));
    assert.equal(evs.filter((e) => e.by === 'viewer' && e.tag === 'A' && e.t > bStart).length, 0);
  });

  it('a viewing cut short (tab closed): nothing about it is sent after it, unless the viewer takes its change back', async () => {
    let towerUploads: Ev[] = [];
    const { r } = await scenario('channel per viewing, interrupted', async ({ wallet, payer, reload }) => {
      await watch('A', payer(), wallet, videos[0]!, 'channel', { keys: 2 });
      // While it is being paid the tower is told nothing (that would show it the pace).
      await ks.uploadToTower();
      assert.equal(events.filter((e) => e.to === 'tower').length, 0);
      // The tab closes: no settle. A new page loads the same stored channels.
      await reload();
      await activity.run('load', () => payer().settleOnLoad());
      assert.equal(payer().list().filter((c) => c.state === 'open').length, 1, "the cut-short viewing's channel is left alone");
      assert.ok(payer().leftOver > 0);
      // Idle now: the key server hands the tower its final balance, once.
      await new Promise((r) => setTimeout(r, 1100));
      await ks.uploadToTower();
      await ks.uploadToTower();
      towerUploads = events.filter((e) => e.to === 'tower' && e.what.startsWith('POST'));
      await watch('B', payer(), wallet, videos[1]!, 'channel', { settle: true });
    });
    assert.deepEqual(r, none);
    // One upload (the first is refused with 402 until the fee comes with it), of the final balance.
    assert.ok(towerUploads.length >= 1 && towerUploads.length <= 2, `one upload (and its paid retry): ${towerUploads.length}`);
  });

  it('control: taking the cut-short viewing’s change back later links it to that moment, for the key server and the mint', async () => {
    const { r } = await scenario('take the change back later', async ({ wallet, payer, reload }) => {
      await watch('A', payer(), wallet, videos[0]!, 'channel', { keys: 2 });
      await reload();
      await activity.run('later', async () => assert.equal((await payer().settle()).closed, 1));
    });
    assert.deepEqual(r.ks, ['A-later'], 'the key server sees the close request for that channel');
    assert.deepEqual(r['ks+mint'], ['A-later']);
  });

  it("a channel's size depends on the video alone, not on the viewer's budget (which would set viewers apart)", async () => {
    events = [];
    const caps: number[] = [];
    for (const budget of [2, 100]) {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(50);
      const payer = await ChannelPayer.load(wallet);
      const s = new KeySession(videos[0]!.signed.manifest, manifestUrl(videos[0]!), wallet, { budget, mode: 'channel', channels: payer, onEvent: () => undefined });
      await s.buyKey(0);
      caps.push(payer.list()[0]!.capacity);
      await payer.settle();
    }
    assert.deepEqual(caps, [4, 4], 'the rest of the video, for both');
  });

  after(() => {
    const rows = Object.entries(results).map(([k, r]) => `  ${k.padEnd(34)} ${(['ks', 'mint', 'ks+mint', 'tower'] as View[]).map((v) => `${v}: ${r[v].join(',') || 'none'}`).join('; ')}`);
    console.log(`\n  ${MINT}${rerandomized ? ' (rerandomized channels)' : ''}: cross-activity links per observer:\n${rows.join('\n')}`);
    console.log(`\n  mint requests per viewing (4 keys of 1 sat):\n${Object.entries(loads).map(([k, n]) => `  ${k.padEnd(36)} ${JSON.stringify(n)}`).join('\n')}`);
  });
});
}

suite(MINT, false);
suite(MINT_RR, true);
