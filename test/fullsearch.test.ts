/**
 * The downloaded search index in the app (src/web/tube/full-search.ts,
 * search-routes.ts; docs/DISTRIBUTED_SEARCH.md, "In the app"), with real
 * search nodes, an OHTTP relay and a test mint. The browser's own parts
 * (IndexedDB, the Web Worker) are stood in for; scripts/fullsearch-smoke.ts
 * runs the real ones.
 *
 * - Off until turned on: until then nothing is asked, stored or paid.
 * - Turning it on asks for the size and the price (from the signed manifest
 *   and the node's signed offer); nothing is downloaded or paid before the
 *   viewer agrees, and never more than agreed.
 * - With the index here, searches make no request at all, whatever the words.
 * - Never through a relay and a node of one operator; with no route left,
 *   nothing is sent to any node.
 * - An interrupted download, no room, a lying node, another publisher, a
 *   damaged copy, a failed worker: what was paid for is kept, and the viewer
 *   is told.
 *
 * Needs the local test mint (npm run mint:start).
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { directFetch, type OhttpMode } from '../src/lib/ohttp.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { LocalIndex } from '../src/tube/search-index.ts';
import { pubkeyOf, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { KIND_INDEX, buildIndex, indexEvent, type BuiltIndex } from '../src/tube/dsearch/index.ts';
import { startSearchNode, type SearchNodeOptions } from '../src/tube/dsearch/node.ts';
import { formatBytes } from '../src/tube/dsearch/client.ts';
import { IndexFunder } from '../src/tube/dsearch/funder.ts';
import type { RelayOffer } from '../src/tube/dsearch/routes.ts';
import { FullSearch, type FullSearchDeps, type IndexSource } from '../src/web/tube/full-search.ts';
import { SearchRoutes } from '../src/web/tube/search-routes.ts';
import { TestEngine, TestStore } from './lib/fullsearch.ts';
import { QUERIES, catalogue } from './lib/dsearch-fixture.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());
const BUILD = { termShardBytes: 1024, docsPerShard: 8, packBytes: 24 * 1024, createdAt: 1_760_100_000 };
type Node = Awaited<ReturnType<typeof startSearchNode>>;
const sizeOf = (x: BuiltIndex) => x.manifest.packs.reduce((t, p) => t + p[1], 0);

describe('the downloaded search index in the app (needs a local test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  const cat = catalogue(80, 21);
  const v1Videos = cat.videos.slice(0, 72);
  const publisherSk = newSk();
  const source: IndexSource = { publisher: pubkeyOf(publisherSk), index: 'videos', by: 'Commons' };
  let v1: BuiltIndex;
  let v2: BuiltIndex;
  let ev1: NostrEvent;
  let ev2: NostrEvent;
  let relay: Awaited<ReturnType<typeof startOhttpRelay>>;
  let funder: ViewerWallet;
  /** Every request that reached the relay or a node, by any route, and every read of the Nostr relays. */
  const seen: { at: 'relay' | 'node' | 'nostr'; what: string; from?: string }[] = [];
  const nodes: Node[] = [];
  const nodeSks: string[] = [];

  async function node(host: string, prices = { lookup: 1, pack: 1 }, extra: Partial<SearchNodeOptions> = {}, serve: [BuiltIndex, NostrEvent][] = [[v1, ev1], [v2, ev2]]) {
    const sk = newSk();
    const n = await startSearchNode({
      name: `node ${host}`, dir: join(root, `${host}-${nodes.length}`), host, nostrSk: sk, channelSk: newSecpKey().sk, mintUrl: MINT, prices, storage: { pricePerGBMonth: 10, periodSec: 3600 }, answerMs: 0,
      inspect: (r) => void (r.path.startsWith('/dsearch/') && r.path !== '/dsearch/serve' && seen.push({ at: 'node', what: r.path, from: r.address })), ...extra,
    });
    nodes.push(n);
    nodeSks.push(sk);
    for (const [index, event] of serve) await new IndexFunder({ payer: await ChannelPayer.load(funder), index, event }).place(n.url);
    return n;
  }

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-fullsearch-'));
    v1 = buildIndex(v1Videos, cat.names, BUILD);
    v2 = buildIndex(cat.videos, cat.names, { ...BUILD, previous: v1, createdAt: 1_760_200_000 });
    assert.ok(v1.packs.length >= 3);
    ev1 = indexEvent('videos', v1.manifest, publisherSk, 1_760_100_000);
    ev2 = indexEvent('videos', v2.manifest, publisherSk, 1_760_200_000);
    relay = await startOhttpRelay({ inspect: (e) => void seen.push({ at: 'relay', what: e.gateway }) });
    funder = await ViewerWallet.open(MINT);
    await funder.topUp(400);
    await node('127.0.0.21');
    await node('127.0.0.22', { lookup: 1, pack: 2 });
  });
  after(async () => {
    for (const n of nodes) await n.close();
    await relay?.close();
    await rm(root, { recursive: true, force: true });
  });
  beforeEach(() => void (seen.length = 0));

  const offers = (ns: Node[]) => Promise.all(ns.map((n) => n.offer()));
  interface Viewer { events: NostrEvent[]; store?: TestStore; mode?: OhttpMode; relay?: RelayOffer | null; money?: number; on?: boolean; source?: IndexSource }
  async function viewer(o: Viewer) {
    const store = o.store ?? new TestStore();
    const engine = new TestEngine(store);
    const wallet = await ViewerWallet.open(MINT);
    if (o.money !== 0) await wallet.topUp(o.money ?? 60);
    const setting = { on: o.on ?? false };
    const v = { events: o.events, store, engine, wallet, setting, topped: wallet.balance, full: undefined as unknown as FullSearch };
    const deps: FullSearchDeps = {
      source: o.source ?? source, setting, store, engine,
      query: async (filters) => (seen.push({ at: 'nostr', what: JSON.stringify(filters) }), { events: v.events }),
      routes: new SearchRoutes({ mode: o.mode ?? 'require', relay: o.relay === null ? undefined : (o.relay ?? { url: relay.url, pubkey: '', family: [] }), direct: directFetch }),
      wallet: (mint) => (mint.replace(/\/$/, '') === MINT ? { mintUrl: MINT, unit: 'sat', pay: (n: number) => wallet.pay(n), get balance() { return wallet.balance; }, fee: () => 1 } : undefined),
    };
    v.full = new FullSearch(deps);
    return v;
  }
  const paid = (v: { wallet: ViewerWallet; topped: number }) => v.topped - v.wallet.balance;
  const packsAsked = () => seen.filter((s) => s.at === 'node' && s.what.includes('/pack/')).map((s) => Number(s.what.split('/').at(-1)));
  const onDevice = (videos = cat.videos) => {
    const local = new LocalIndex(100_000);
    for (const [pk, name] of cat.names) local.setName(pk, name);
    local.add(videos);
    return (q: string) => local.search(q, 20).map((h) => `${h.v.address} ${h.score.toFixed(6)}`);
  };
  const found = async (f: FullSearch, q: string) => {
    const r = await f.search(q, 20);
    assert.ok(r && 'hits' in r, `"${q}" was searched in the index: ${JSON.stringify(r)}`);
    return r.hits.map((h) => `34235:${h.e.pubkey}:${h.e.tags.find((t) => t[0] === 'd')![1]} ${h.score.toFixed(6)}`);
  };

  it('off until turned on: a visit asks nothing, stores nothing, pays nothing, and searches stay on the device', async () => {
    const v = await viewer({ events: [ev1, ...(await offers(nodes.slice(0, 1)))] });
    await v.full.start();
    assert.equal(await v.full.search('fractal'), undefined);
    assert.deepEqual(seen, [], 'requests');
    assert.equal(v.store.inits, 0, 'the store is not even opened');
    assert.equal(paid(v), 0);
  });

  it('turning it on asks the size and price; nothing is downloaded or paid before the viewer agrees, then exactly that', async () => {
    const v = await viewer({ events: [ev1, ...(await offers(nodes.slice(0, 1)))] });
    await v.full.turn(true);
    assert.deepEqual(packsAsked(), [], 'packs fetched before consent');
    assert.equal(paid(v), 0, 'paid before consent');
    const o = v.full.offer!;
    assert.equal(o.bytes, sizeOf(v1));
    assert.equal(o.packs, v1.packs.length);
    assert.equal(o.price, v1.packs.length * 1);
    assert.ok(o.label.includes(formatBytes(sizeOf(v1))) && o.label.includes(`up to ${o.limit} sat`), o.label);
    await v.full.download();
    assert.deepEqual(packsAsked(), v1.packs.map((_, i) => i), 'every pack, in order');
    assert.ok(paid(v) >= o.price && paid(v) <= o.limit, `paid ${paid(v)}, agreed ${o.price} to ${o.limit}`);
    assert.ok(v.full.ready, v.full.message?.text);
    assert.equal(v.full.offer, undefined);
    assert.ok(seen.filter((s) => s.at === 'node').every((s) => s.from !== undefined));
    assert.equal(seen.filter((s) => s.at === 'node').length, seen.filter((s) => s.at === 'relay').length, 'every request to a node came through the relay');
  });

  it('with the index here, searches make no request at all, whatever the words, and find what on-device search over every video finds', async () => {
    const v = await viewer({ events: [ev2, ...(await offers(nodes.slice(0, 1)))] });
    await v.full.turn(true);
    await v.full.download();
    seen.length = 0;
    const real = globalThis.fetch;
    const fetched: string[] = [];
    globalThis.fetch = ((i: RequestInfo | URL, init?: RequestInit) => (fetched.push(String(i instanceof Request ? i.url : i)), real(i, init))) as typeof fetch;
    const balance = v.wallet.balance;
    try {
      const want = onDevice();
      for (const q of [...QUERIES, 'zzsecretword', ...cat.videos.slice(0, 5).map((x) => x.title)]) {
        assert.deepEqual(await found(v.full, q), want(q), `"${q}"`);
        assert.deepEqual([...seen, ...fetched], [], `requests made by searching "${q}"`);
      }
    } finally {
      globalThis.fetch = real;
    }
    assert.equal(v.wallet.balance, balance);
  });

  it('the index outlives the page: the next visit opens it without asking anyone anything', async () => {
    const v = await viewer({ events: [ev1, ...(await offers(nodes.slice(0, 1)))] });
    await v.full.turn(true);
    await v.full.download();
    seen.length = 0;
    const again = await viewer({ events: [], store: v.store, on: true, money: 0 });
    await again.full.start();
    assert.deepEqual(await found(again.full, 'piano lesson'), onDevice(v1Videos)('piano lesson'));
    assert.deepEqual(seen, [], 'requests on the next visit');
  });

  it('an update is offered, and fetches only what was added; an older index from a relay is not taken', async () => {
    const v = await viewer({ events: [ev1, ...(await offers(nodes.slice(0, 1)))] });
    await v.full.turn(true);
    await v.full.download();
    v.events = [ev2, ...(await offers(nodes.slice(0, 1)))];
    seen.length = 0;
    await v.full.look();
    const had = new Set(v1.manifest.packs.map((p) => p[0]));
    const added = v2.manifest.packs.flatMap((p, i) => (had.has(p[0]) ? [] : [i]));
    assert.ok(v.full.offer?.update, 'offered as an update');
    assert.equal(v.full.offer.bytes, added.reduce((t, i) => t + v2.manifest.packs[i]![1], 0));
    assert.deepEqual(await found(v.full, 'fractal'), onDevice(v1Videos)('fractal'), 'the version held still answers');
    assert.deepEqual(packsAsked(), []);
    await v.full.download();
    assert.deepEqual(packsAsked(), added);
    assert.deepEqual(await found(v.full, 'fractal'), onDevice()('fractal'));
    // A relay that has only the older one.
    v.events = [ev1, ...(await offers(nodes.slice(0, 1)))];
    await v.full.look();
    assert.equal(v.full.offer, undefined);
    assert.equal(v.full.ready!.event.id, ev2.id);
    assert.match(v.full.message!.text, /older/);
  });

  it("never through a relay and a node of one operator, nor without the relay while network privacy is on: then nothing is sent to any node, and it says so", async () => {
    const offer = await offers(nodes.slice(0, 1));
    const cases: [string, Partial<Viewer>][] = [
      ["the relay is the node's operator's (same key)", { relay: { url: relay.url, pubkey: pubkeyOf(nodeSks[0]!), family: [] } }],
      ['the relay is on the node’s host', { relay: { url: relay.url.replace('127.0.0.1', '127.0.0.21'), pubkey: '', family: [] } }],
      ['the site names no relay', { relay: null }],
      ['Preferred, one operator', { mode: 'prefer', relay: { url: relay.url, pubkey: pubkeyOf(nodeSks[0]!), family: [] } }],
    ];
    for (const [what, o] of cases) {
      seen.length = 0;
      const v = await viewer({ events: [ev1, ...offer], money: 0, ...o });
      await v.full.turn(true);
      assert.deepEqual(seen.filter((s) => s.at !== 'nostr'), [], what);
      assert.equal(v.full.offer, undefined, what);
      assert.match(v.full.message!.text, /nothing was sent/i, what);
    }
    // An offer that pins no gateway key: the relay could hand out its own.
    const bare = sign({ kind: offer[0]!.kind, content: '', tags: offer[0]!.tags.filter((t) => t[0] !== 'ohttp') }, nodeSks[0]!);
    const v = await viewer({ events: [ev1, bare], money: 0 });
    seen.length = 0;
    await v.full.turn(true);
    assert.deepEqual(seen.filter((s) => s.at !== 'nostr'), [], 'no pinned key');
    // Another operator's node beside it is used.
    const both = await viewer({ events: [ev1, ...(await offers(nodes.slice(0, 2)))], relay: { url: relay.url, pubkey: pubkeyOf(nodeSks[0]!), family: [] } });
    seen.length = 0;
    await both.full.turn(true);
    assert.equal(both.full.offer?.price, v1.packs.length * 2, 'the other operator’s node, at its price');
    assert.ok(seen.filter((s) => s.at === 'relay').every((s) => s.what.includes('127.0.0.22')));
  });

  it('an interrupted download keeps what was paid for: the rest later, from another node, and only the rest is paid', async () => {
    let served = 0;
    const down = await node('127.0.0.23', { lookup: 1, pack: 1 }, { inspect: (r) => { if (r.path.includes('/pack/') && ++served > 1) throw new Error('gone'); } });
    const v = await viewer({ events: [ev1, ...(await offers([down]))] });
    await v.full.turn(true);
    await v.full.download();
    assert.equal(v.store.packs.size, 1, 'the first pack is kept');
    assert.equal(v.full.ready, undefined);
    assert.match(v.full.message!.text, new RegExp(`1 of ${v1.packs.length}`));
    assert.deepEqual(await v.full.search('fractal'), { why: v.full.message!.text }, 'searches fall back, and say why');
    v.events = [ev1, ...(await offers(nodes.slice(0, 1)))];
    seen.length = 0;
    await v.full.look();
    assert.equal(v.full.offer!.packs, v1.packs.length - 1);
    await v.full.download();
    assert.deepEqual(packsAsked(), v1.packs.map((_, i) => i).slice(1));
    assert.ok(v.full.ready);
  });

  it('stopped by the viewer: what was paid for is kept, and nothing more is paid', async () => {
    const v = await viewer({ events: [ev1, ...(await offers(nodes.slice(0, 1)))] });
    await v.full.turn(true);
    const d = v.full.download();
    v.full.stop();
    await d;
    assert.ok(v.store.packs.size < v1.packs.length);
    assert.equal(packsAsked().length, v.store.packs.size, 'a pack paid for is a pack kept');
    assert.ok(v.full.offer, 'the rest is offered');
  });

  it('no room: it stops at once, keeps the pack paid for in the page, and goes on only for this visit if the viewer says so', async () => {
    const store = new TestStore();
    store.roomFor = v1.manifest.packs[0]![1] + 10;
    const v = await viewer({ events: [ev1, ...(await offers(nodes.slice(0, 1)))], store });
    await v.full.turn(true);
    assert.equal(v.full.offer!.keeps, false, 'known, and said, before anything is paid');
    await v.full.download();
    assert.equal(packsAsked().length, 2, 'the pack that did not fit is the last paid for');
    assert.match(v.full.message!.text, /no room/i);
    assert.equal(v.full.ready, undefined);
    seen.length = 0;
    await v.full.download({ visitOnly: true });
    assert.equal(packsAsked().length, v1.packs.length - 2, 'neither pack is bought again');
    assert.deepEqual(await found(v.full, 'fractal'), onDevice(v1Videos)('fractal'));
    assert.match(v.full.message!.text, /this visit/i);
  });

  it('a lying node is caught, paid once and not asked again; never more is paid than agreed without asking', async () => {
    // The node behind a proxy that changes a byte of every pack: reached directly (network privacy off), so the proxy can.
    const good = nodes[0]!;
    let packs = 0;
    const liar: Server = createServer(async (req, res) => {
      const r = await directFetch(`${good.url}${req.url}`, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => k.startsWith('x-'))) as Record<string, string> });
      const b = new Uint8Array(await r.arrayBuffer());
      if (req.url!.includes('/pack/') && r.ok) (packs++, (b[7]! ^= 1));
      res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') ?? 'text/plain' }).end(b);
    });
    await new Promise<void>((r) => liar.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(liar.address() as { port: number }).port}`;
    const o = await good.offer();
    const lie = sign({ kind: o.kind, content: '', tags: o.tags.map((t) => (t[0] === 'url' ? ['url', url] : t[0] === 'price' ? ['price', '1', '1', 'sat'] : t)) }, newSk());
    try {
      const v = await viewer({ events: [ev1, lie], mode: 'off' });
      await v.full.turn(true);
      await v.full.download();
      assert.equal(packs, 1, 'one pack from the liar');
      assert.equal(v.store.packs.size, 0, 'what it sent is not kept');
      assert.match(v.full.message!.text, /caught/);
      // An honest node beside it: the download goes on there, and stops to ask rather than pay more than agreed.
      v.events = [ev1, lie, ...(await offers([good]))];
      await v.full.look();
      const agreed = v.full.offer!.limit;
      const before = v.wallet.balance;
      await v.full.download();
      assert.equal(packs, 1, 'the liar is not asked again');
      assert.ok(v.full.ready);
      assert.ok(before - v.wallet.balance <= agreed);
      // Met in the middle of a download: its pack is the one too many.
      const w = await viewer({ events: [ev1, lie, sign({ ...(await good.offer()), tags: (await good.offer()).tags.map((t) => (t[0] === 'price' ? ['price', '1', '1', 'sat'] : t)) }, nodeSks[0]!)], mode: 'off' });
      for (let i = 0; i < 4 && !w.full.ready; i++) {
        await w.full.turn(true);
        const limit = w.full.offer!.limit;
        const had = w.wallet.balance;
        await w.full.download();
        assert.ok(had - w.wallet.balance <= limit, `paid ${had - w.wallet.balance} of at most ${limit}`);
      }
      assert.ok(w.full.ready);
    } finally {
      liar.close();
    }
  });

  it('another publisher named by the site: the index held stays as it was, and the new one is offered as another’s', async () => {
    const v = await viewer({ events: [ev1, ...(await offers(nodes.slice(0, 1)))] });
    await v.full.turn(true);
    await v.full.download();
    const otherSk = newSk();
    const other = indexEvent('videos', v2.manifest, otherSk, 1_760_050_000);
    const next = await viewer({ events: [ev1, ev2, other, ...(await offers(nodes.slice(0, 1)))], store: v.store, on: true, source: { publisher: pubkeyOf(otherSk), index: 'videos', by: 'Someone else' } });
    await next.full.start();
    assert.equal(next.full.ready!.by, 'Commons');
    assert.ok(next.full.newPublisher, 'said on the page');
    await next.full.look();
    assert.equal(next.full.offer!.newPublisher, true);
    assert.equal(next.full.ready!.event.pubkey, source.publisher, 'nothing changes until the viewer agrees');
    await next.full.download();
    assert.equal(next.full.ready!.event.pubkey, pubkeyOf(otherSk));
    assert.equal(next.full.ready!.by, 'Someone else');
    // An index no one the site names has signed is never offered.
    const stranger = await viewer({ events: [indexEvent('videos', v2.manifest, newSk()), ...(await offers(nodes.slice(0, 1)))], money: 0 });
    seen.length = 0;
    await stranger.full.turn(true);
    assert.equal(stranger.full.offer, undefined);
    assert.deepEqual(seen.filter((s) => s.at !== 'nostr'), []);
  });

  it('a damaged copy is found at the next visit, searches fall back, and only the damaged pack is fetched again', async () => {
    const v = await viewer({ events: [ev1, ...(await offers(nodes.slice(0, 1)))] });
    await v.full.turn(true);
    await v.full.download();
    const sha = v1.manifest.packs[1]![0];
    const bad = v.store.packs.get(sha)!.slice();
    bad[100]! ^= 1;
    v.store.packs.set(sha, bad);
    const next = await viewer({ events: v.events, store: v.store, on: true });
    await next.full.start();
    const r = await next.full.search('fractal');
    assert.ok(r && 'why' in r && /damaged/.test(r.why), JSON.stringify(r));
    seen.length = 0;
    await next.full.look();
    await next.full.download();
    assert.deepEqual(packsAsked(), [1]);
    assert.ok(next.full.ready);
  });

  it('a worker that fails: this search and the next fall back with a message, and a page of another visit starts again', async () => {
    const v = await viewer({ events: [ev1, ...(await offers(nodes.slice(0, 1)))] });
    await v.full.turn(true);
    await v.full.download();
    v.engine.broken = true;
    for (let i = 0; i < 2; i++) {
      const r = await v.full.search('fractal');
      assert.ok(r && 'why' in r && /worker/.test(r.why), JSON.stringify(r));
    }
    assert.equal(v.store.packs.size, v1.packs.length, 'nothing paid for is thrown away');
  });

  it('not enough money, or a mint the wallet has none at: said before anything is paid', async () => {
    const poor = await viewer({ events: [ev1, ...(await offers(nodes.slice(0, 1)))], money: 0 });
    await poor.full.turn(true);
    seen.length = 0;
    await poor.full.download();
    assert.deepEqual(seen, []);
    assert.match(poor.full.message!.text, /top up/i);
    assert.ok(poor.full.offer);
    const elsewhere = sign({ ...(await nodes[0]!.offer()), tags: (await nodes[0]!.offer()).tags.map((t) => (t[0] === 'mint' ? ['mint', 'http://127.0.0.1:1'] : t)) }, nodeSks[0]!);
    const v = await viewer({ events: [ev1, elsewhere], money: 0 });
    await v.full.turn(true);
    assert.equal(v.full.offer, undefined);
    assert.match(v.full.message!.text, /ecash/);
  });

  it('two tabs, both offered it: what the first downloaded, the second does not pay for again', async () => {
    const events = [ev1, ...(await offers(nodes.slice(0, 1)))];
    const a = await viewer({ events });
    const store = new TestStore();
    store.packs = a.store.packs;
    const b = await viewer({ events, store });
    await a.full.turn(true);
    await b.full.turn(true);
    await a.full.download();
    seen.length = 0;
    await b.full.download();
    assert.deepEqual(packsAsked(), []);
    assert.equal(paid(b), 0);
    assert.ok(b.full.ready);
  });

  it('deleted by the viewer: nothing of it is left, and searches are on-device ones again', async () => {
    const v = await viewer({ events: [ev1, ...(await offers(nodes.slice(0, 1)))] });
    await v.full.turn(true);
    await v.full.download();
    seen.length = 0;
    await v.full.remove();
    assert.equal(v.store.packs.size, 0);
    assert.equal(v.store.record(), undefined);
    assert.equal(v.full.on, false);
    assert.equal(await v.full.search('fractal'), undefined);
    assert.deepEqual(seen, []);
  });

  it('what is asked of the Nostr relays is the same for every viewer, and names only the publisher and its nodes', async () => {
    const asked: string[] = [];
    for (const store of [new TestStore(), new TestStore()]) {
      const v = await viewer({ events: [ev1, ...(await offers(nodes.slice(0, 1)))], store });
      seen.length = 0;
      await v.full.turn(true);
      await v.full.download();
      assert.ok(v.full.ready);
      await v.full.look();
      asked.push(JSON.stringify(seen.filter((s) => s.at === 'nostr')));
      assert.ok(seen.some((s) => s.what.includes(source.publisher) && s.what.includes(String(KIND_INDEX))));
    }
    assert.equal(asked[0], asked[1]);
  });
});
