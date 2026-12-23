/**
 * Independent review of channel mode (2026-12-23): docs/REVIEW-CHANNELS-2026-12-23.md.
 *
 * Each test demonstrates one finding and fails on a2c1de0 (the review's
 * base). They need the test mint at :3338 and run the app's own classes
 * (KeySession, ChannelPayer, GiveAway, the key server and the channel
 * receiver) against it, with small HTTP stand-ins where a finding needs one:
 * a proxy that delays some mint requests, a key server that lies about a
 * close, a slow mirror, and a minimal paid seeder built on the same
 * channel receiver as src/tube/seeder.ts.
 *
 *   node --import tsx --test test/review-channels.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from '@cashu/cashu-ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startChannelReceiver } from '../src/lib/channel-receiver.ts';
import type { ChannelStatus } from '../src/lib/channel-wire.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startSeeder as startFiles } from '../src/lib/seeder.ts';
import { liveViewings } from '../src/lib/viewing-lock.ts';
import { KeySession } from '../src/web/session.ts';
import { GiveAway, directPrepare } from '../src/web/give-away.ts';
import { startWatchtower } from '../src/tube/watchtower.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const skip = !mintUp && `no mint at ${MINT}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean | Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(100);
  }
};

/**
 * The browser's store (src/web/local-store.ts): an entry per item. `die()`
 * models the page going: from then on its writes are lost, as a page that
 * has gone writes nothing; a later page load reads what was stored before.
 */
const entriesLike = () => {
  const items = new Map<string, string>();
  let dead = false;
  let single: string | null = null;
  const store: ProofStore = {
    load: async () => single,
    save: async (d) => void (dead || (single = d || null)),
    entries: {
      all: () => new Map(items),
      get: (id) => items.get(id) ?? null,
      set: (id, d) => void (dead || items.set(id, d)),
      remove: (id) => void (dead || items.delete(id)),
    },
  };
  return { store, items, die: () => void (dead = true) };
};

const readBody = (req: IncomingMessage) =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void) {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((e: Error) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(e.message);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

type Hook = (req: IncomingMessage, path: string) => Promise<{ delay?: number; reply?: { status: number; body: string; headers?: Record<string, string> } } | undefined>;

/**
 * A transparent HTTP proxy to `target`; `hook` may delay a request, or answer it itself (it is then never
 * forwarded); `rewrite` may change a forwarded answer's body.
 */
async function proxy(target: string, hook: Hook = async () => undefined, rewrite?: (path: string, body: Buffer) => Buffer) {
  const seen: { at: number; method: string; path: string }[] = [];
  const p = await listen(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    seen.push({ at: Date.now(), method: req.method ?? 'GET', path });
    const body = await readBody(req);
    const h = await hook(req, path);
    if (h?.delay) await sleep(h.delay);
    if (h?.reply) {
      res.writeHead(h.reply.status, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json', ...h.reply.headers });
      return void res.end(h.reply.body);
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !['host', 'connection', 'content-length', 'transfer-encoding'].includes(k)) headers[k] = v;
    const r = await fetch(target + (req.url ?? '/'), { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : new Uint8Array(body) });
    const out: Record<string, string> = {};
    r.headers.forEach((v, k) => {
      if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) out[k] = v;
    });
    res.writeHead(r.status, out);
    const got = Buffer.from(await r.arrayBuffer());
    res.end(rewrite ? rewrite(path, got) : got);
  });
  return { ...p, seen };
}

/**
 * A minimal paid seeder: what src/tube/seeder.ts does for a request
 * (`/channel/*` to the channel receiver; a segment by hash: 402 without a
 * channel payment, else the receiver's pay() and the bytes), without its
 * Nostr and demand machinery.
 */
async function paidSeeder(blobs: Map<string, Uint8Array>, price = 1) {
  const w = new Wallet(MINT, { unit: 'sat' });
  await w.loadMint();
  const stats = { channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintRedemptions: 0, rejected: 0 };
  const rcv = startChannelReceiver({
    wallet: w,
    mintUrl: MINT,
    unit: 'sat',
    privkey: newSecpKey().sk,
    stats,
    minLifetime: 1,
    checkMs: 3_600_000,
    checkOutputsMs: 3_600_000,
    collect: async (proofs, privkey) => (await w.receive(proofs as never, { privkey })).reduce((t, p) => t + p.amount.toNumber(), 0),
    log: () => undefined,
  });
  const s = await listen(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const send = (status: number, body: string | Uint8Array, headers: Record<string, string> = {}) => void (res.writeHead(status, headers), res.end(body));
    if (path.startsWith('/channel/') && (await rcv.route(req, path, send))) return;
    const m = /^\/([0-9a-f]{64})$/.exec(path);
    const bytes = m && blobs.get(m[1]!);
    if (!m || !bytes) return send(404, 'not seeding this');
    const header = req.headers['x-ppk-channel'];
    if (typeof header !== 'string') return send(402, `payment required: ${price} sat per segment`, { 'X-PPK-Channels': '/channel/info' });
    const paid = await rcv.pay(header, path, m[1]!, price);
    if (paid.error !== undefined) return send(400, paid.error);
    send(200, bytes);
  });
  return { url: s.url, stats, close: async () => (await rcv.stop(), await s.close()) };
}

const status = async (keyServer: string, id: string) => (await (await fetch(`${keyServer}/channel/${id}`)).json()) as ChannelStatus;

// ---------------------------------------------------------------------------------------------

describe('R1: a payment taken while the key server closes the channel itself is never paid (needs the test mint)', { skip }, () => {
  let root: string;
  let mint: Awaited<ReturnType<typeof proxy>>;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-r1-'));
    // The key server's mint 600 ms away for read-only restores (its pre-close check), as a slow or distant mint is.
    mint = await proxy(MINT, async (_req, path) => (path === '/v1/restore' ? { delay: 600 } : undefined));
    ks = await startKeyServer({
      outDir: root,
      mintUrl: mint.url,
      stateFile: ':memory:',
      // closeAbove: the cap CHANNELS.md recommends for ordinary channels (the demo sets 500 sat).
      channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, closeAbove: 3 },
    });
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 1, unit: 'sat', keyServer: ks.url, mints: [mint.url], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'r1' });
  });
  after(async () => {
    await ks?.close();
    await mint?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('every key released on a channel is covered by the balance the key server closes it at (closeAbove)', { timeout: 60_000 }, async () => {
    const wallet = await ViewerWallet.open(mint.url);
    await wallet.topUp(40);
    const payer = await ChannelPayer.load(wallet, entriesLike().store);
    const want = { capacity: 16, lifetime: 3600 };
    const key = (i: number) => `${ks.url}/content/${video.contentId}/key/${i}`;
    for (const i of [0, 1, 2]) assert.equal((await payer.buy(ks.url, key(i), 1, want)).res.status, 200, `key ${i}`);
    const id = payer.list()[0]!.channelId;
    // Key 2 took the balance to closeAbove (3): the key server has begun closing the channel, and
    // its close is waiting on the pre-close check at the mint. The viewer's next key arrives meanwhile.
    const fourth = await payer.buy(ks.url, key(3), 1, want);
    assert.equal(fourth.res.status, 200, 'the viewer got key 3 (on this channel or, refused there, on a new one)');
    await until(async () => (await status(ks.url, id)).closed !== null);
    const st = await status(ks.url, id);
    assert.ok(
      st.closed!.balance >= st.consumed,
      `the key server released ${st.consumed} sat of keys on channel ${id.slice(0, 8)} but closed it at ${st.closed!.balance}: ` +
        `key 3 was served on a channel whose close had already fixed its balance, and was never paid`,
    );
  });

  it('every key released on a channel is covered by the balance of a close the viewer asked for', { timeout: 60_000 }, async () => {
    // No closeAbove here: any key server with ordinary channels (its default pre-close check on).
    const plain = await startKeyServer({ outDir: root, mintUrl: mint.url, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    try {
      const wallet = await ViewerWallet.open(mint.url);
      await wallet.topUp(40);
      const tab = entriesLike();
      const payer = await ChannelPayer.load(wallet, tab.store);
      const want = { capacity: 16, lifetime: 3600 };
      const key = (i: number) => `${plain.url}/content/${video.contentId}/key/${i}`;
      for (const i of [0, 1]) assert.equal((await payer.buy(plain.url, key(i), 1, want)).res.status, 200, `key ${i}`);
      const id = payer.list()[0]!.channelId;
      // A second client holding the same channel: a dishonest viewer's own requests (modelled with
      // the app's payer on a copy of the store), or another tab with an older copy of it.
      const copy = entriesLike();
      for (const [k, v] of tab.items) copy.items.set(k, v);
      const other = await ChannelPayer.load(wallet, copy.store);
      // The viewer leaves the video: its settle asks the key server to close at the 2 sat used...
      const settling = payer.settle(plain.url);
      await sleep(200);
      // ...and pays for more keys on the same channel while that close waits on its pre-close check.
      const more = [];
      for (const i of [2, 3, 4, 5]) more.push((await other.buy(plain.url, key(i), 1, want)).res.status);
      await settling;
      await until(async () => (await status(plain.url, id)).closed !== null);
      const st = await status(plain.url, id);
      assert.ok(
        st.closed!.balance >= st.consumed,
        `keys ${JSON.stringify(more)} (HTTP status): the key server released ${st.consumed} sat of keys on channel ${id.slice(0, 8)} ` +
          `but closed it at ${st.closed!.balance}, the balance the close fixed before its pre-close check`,
      );
    } finally {
      await plain.close();
    }
  });
});

describe('R2: a channel per key, each given away when the tab closes (needs the test mint)', { skip }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  const fronts: Awaited<ReturnType<typeof proxy>>[] = [];
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-r2-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
  });
  after(async () => {
    for (const f of fronts) await f.close();
    await files?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  const offerRewrite = (change: (o: Record<string, number>) => void) => (path: string, body: Buffer) => {
    if (path !== '/channel/info') return body;
    const o = JSON.parse(body.toString('utf8')) as Record<string, number>;
    change(o);
    return Buffer.from(JSON.stringify(o));
  };

  for (const [what, change] of [
    // A dishonest key server (it is the one paid by every give-away): its offer's longest lifetime is 2 minutes.
    ['a key server whose offer allows a 2-minute lifetime', (o: Record<string, number>) => void (o.max_lifetime = 120)],
    // A device clock 58 minutes fast (an hour's timezone or DST error, less some drift): the offer's time is
    // within the hour the payer allows. Modelled by the offer naming a time 3,500 s earlier, which is what the
    // payer compares: the channel's expiry (from the offer's time) against its own clock.
    ['a device clock 58 minutes fast', (o: Record<string, number>) => void (o.now! -= 3500)],
  ] as const)
    it(`${what}: a cut-short viewing gives away at most ${16} keys' worth to it`, { timeout: 90_000 }, async () => {
      const front = await proxy(ks.url, undefined, offerRewrite(change));
      fronts.push(front);
      const video = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: front.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'r2' });
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(120);
      const payer = await ChannelPayer.load(wallet, entriesLike().store);
      const m = video.signed.manifest;
      const s = new KeySession(m, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined });
      const give = new GiveAway(s, directPrepare);
      for (let i = 0; i < m.segments.length; i++) {
        await s.buyKey(i);
        await give.arm();
      }
      const open = s.viewingChannels();
      const atStake = open.reduce((t, c) => t + c.left, 0);
      // The viewer closes the tab mid-video.
      const given = give.fire();
      s.pageGone();
      // What the key server took: each give-away is a payment of the whole capacity, then a close at it.
      await until(async () => (await Promise.all(open.map((c) => status(ks.url, c.channelId)))).every((st) => st.closed !== null), 10_000).catch(() => undefined);
      const closedAt = (await Promise.all(open.map((c) => status(ks.url, c.channelId)))).reduce((t, st) => t + (st.closed?.balance ?? 0), 0);
      assert.ok(
        atStake <= 16,
        `${m.segments.length} keys bought on ${open.length} channels; closing the tab gave ${given} of them away, ${atStake} sat ` +
          `(the label: "up to 16 keys' worth"); the key server closed them at ${closedAt} sat in all, for ${m.segments.length} sat of keys`,
      );
    });
});

describe('R3: a key server that lies about a close makes the viewer forget its change (needs the test mint)', { skip }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let liar: Awaited<ReturnType<typeof proxy>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-r3-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    // An honest key server behind a front that answers every close itself, without closing anything:
    // "closed at the whole capacity", which leaves the payer no outputs, so no signatures are needed.
    liar = await proxy(ks.url, async (req, path) => {
      const m = /^\/channel\/([0-9a-f]{64})\/close$/.exec(path);
      if (!m || req.method !== 'POST') return undefined;
      return { reply: { status: 200, body: JSON.stringify({ channel_id: m[1], balance: 16, sender_signatures: [], executed: true }) } };
    });
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: liar.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'r3' });
  });
  after(async () => {
    await liar?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('the viewer keeps a channel whose funding the mint shows unspent, whatever the key server says', { timeout: 60_000 }, async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(40);
    const { store, items } = entriesLike();
    const payer = await ChannelPayer.load(wallet, store);
    const want = { capacity: 16, lifetime: 3600 };
    for (const i of [0, 1]) assert.equal((await payer.buy(liar.url, `${liar.url}/content/${video.contentId}/key/${i}`, 1, want)).res.status, 200);
    const [id, json] = [...items.entries()][0]!;
    const funding = (JSON.parse(json) as { funding: { secret: string }[] }).funding;
    // The viewer leaves the video: its settle asks the key server to close, at 2 sat used of 16.
    const r = await payer.settle(liar.url);
    const unspent = (await wallet.wallet.checkProofsStates(funding as never)).every((s) => s.state === 'UNSPENT');
    const kept = payer.list().some((c) => c.channelId === id);
    assert.ok(
      kept || !unspent,
      `the viewer forgot channel ${id.slice(0, 8)} (settle: closed ${r.closed}, ${r.returned} sat back) although nothing closed it: ` +
        `its funding is unspent at the mint, so the 14 sat of change in it now belong to no one`,
    );
  });
});

describe('R4: the default mode ("Per segment": a fresh token per key) opens payment channels (needs the test mint)', { skip }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let seeder: Awaited<ReturnType<typeof paidSeeder>>;
  let video: PackageResult;
  let manifestUrl: string;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-r4-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'r4' });
    manifestUrl = `${files.url}/content/${video.contentId}/manifest.json`;
    const blobs = new Map<string, Uint8Array>();
    for (const seg of video.signed.manifest.segments) blobs.set(seg.cipherSha256, new Uint8Array(await (await fetch(new URL(seg.uri, manifestUrl))).arrayBuffer()));
    seeder = await paidSeeder(blobs);
  });
  after(async () => {
    await seeder?.close();
    await files?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('an online viewing whose free mirrors are busy opens no channel, and a closed tab gives nothing away', { timeout: 60_000 }, async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(60);
    const payer = await ChannelPayer.load(wallet, entriesLike().store);
    const m = video.signed.manifest;
    // As app.ts builds every session: seedPayer is the channel payer whatever the mode, and paid seeders are on by default.
    const s = new KeySession(m, manifestUrl, wallet, {
      budget: 100, mode: 'online', channels: payer, seedPayer: payer, onEvent: () => undefined,
      sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`],
      seeders: () => [{ url: seeder.url, price: 1 }],
    });
    const give = new GiveAway(s, directPrepare);
    // Since the fix (paid seeders only in channel mode), no seeder is paid here, so with every free mirror down
    // the key is not bought at all: "no mirror could serve segment 0 (nothing paid)".
    await s.buyKey(0).catch(() => undefined);
    await give.arm();
    const opened = payer.list().length;
    const given = give.fire();
    s.pageGone();
    assert.deepEqual({ opened, given }, { opened: 0, given: 0 }, `in "Per segment" mode the viewing opened ${opened} payment channel(s) to a seeder, and closing the tab gave ${given} away`);
  });
});

describe('R5: a video that ends, and its tab closed while its channels settle (needs the test mint)', { skip }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let front: Awaited<ReturnType<typeof proxy>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-r5-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    // The key server's close takes 1.5 s (a relay and a mint round trip or two away; the close itself is two mint swaps).
    front = await proxy(ks.url, async (req, path) => (req.method === 'POST' && /\/close$/.test(path) ? { delay: 1500 } : undefined));
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: front.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'r5' });
  });
  after(async () => {
    await front?.close();
    await files?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('closing the tab just after the video ends leaves nothing for "Close all"', { timeout: 60_000 }, async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(60);
    const page = entriesLike();
    const payer = await ChannelPayer.load(wallet, page.store);
    const m = video.signed.manifest;
    const s = new KeySession(m, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined });
    const give = new GiveAway(s, directPrepare);
    for (let i = 0; i < m.segments.length; i++) {
      await s.buyKey(i);
      await give.arm();
    }
    const id = [...page.items.keys()][0]!;
    // video.onended (app.ts): settleViewing() starts; since the fix, stay() comes only once it is done (review R5),
    // so the give-away is still on pagehide while the channels settle. (Before the fix, stay() came first, and the
    // tab's close sent nothing: this test then called no fire(), and found the change left for "Close all".)
    const settling = s.settleChannels().catch(() => undefined);
    await sleep(300);
    // The viewer closes the tab, 0.3 s after the end: pagehide gives what is still open away, and the page's
    // settle dies with it: nothing it would have written after that is stored.
    give.fire();
    page.die();
    s.pageGone();
    // The close reaches the key server all the same.
    await until(async () => (await status(ks.url, id)).closed !== null);
    void settling;
    const next = await ChannelPayer.load(wallet, (({ items }) => {
      const e = entriesLike();
      for (const [k, v] of items) e.items.set(k, v);
      return e.store;
    })(page));
    assert.equal((await status(ks.url, id)).closed?.balance, 2, 'the key server closed the channel at the 2 sat used: the viewer\'s 14 sat of change wait at the mint');
    assert.equal(
      next.leftOver,
      0,
      `the next page load finds ${next.leftOver} sat in a channel of a video watched to the end: only "Close all" takes it back, ` +
        `and that tells the mint and the creator the viewer is back`,
    );
  });
});

describe('R6: change in a channel the key server closed under a live viewing (needs the test mint)', { skip }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-r6-'));
    // closeMarginSec above the channel's lifetime: closeExpiringChannels() closes it at once. It stands for
    // any close the key server makes on its own while the viewer is still there: closeIdle when a site
    // claims (a paused viewer, S6), closeAbove, the expiry margin after a long pause, a watchtower.
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, closeMarginSec: 4000 } });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'r6' });
  });
  after(async () => {
    await files?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('a tab closed after the key server closed the viewing\'s channel leaves nothing for "Close all"', { timeout: 60_000 }, async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(80);
    const { store } = entriesLike();
    const payer = await ChannelPayer.load(wallet, store);
    const s = new KeySession(video.signed.manifest, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined });
    const give = new GiveAway(s, directPrepare);
    await s.buyKey(0);
    await s.buyKey(1);
    await give.arm();
    await ks.closeExpiringChannels(); // the key server closes the viewing's channel, at 2 of 16
    await s.buyKey(2); // refused there ("channel closed"): the viewing goes on in a new channel
    await give.arm();
    // The viewer closes the tab mid-video: pagehide gives what is left in the open channel away (app.ts).
    const given = give.fire();
    s.pageGone();
    await sleep(500);
    const later = await ChannelPayer.load(wallet, store);
    assert.equal(given, 1, 'the new channel was given away');
    assert.equal(
      later.leftOver,
      0,
      `after a tab closed mid-video, ${later.leftOver} sat of change from the channel the key server closed wait on the device, ` +
        `for "Close all" only (which tells the mint and the creator the viewer is back)`,
    );
  });
});

describe('R7: a segment bought from a paid seeder after the viewing settled (needs the test mint)', { skip }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let seeder: Awaited<ReturnType<typeof paidSeeder>>;
  let slow: Awaited<ReturnType<typeof proxy>>;
  let video: PackageResult;
  let manifestUrl: string;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-r7-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'r7' });
    manifestUrl = `${files.url}/content/${video.contentId}/manifest.json`;
    const blobs = new Map<string, Uint8Array>();
    for (const seg of video.signed.manifest.segments) blobs.set(seg.cipherSha256, new Uint8Array(await (await fetch(new URL(seg.uri, manifestUrl))).arrayBuffer()));
    seeder = await paidSeeder(blobs);
    // A free mirror that is slow to fail (2 s, then 404): a segment request stays in flight meanwhile.
    slow = await proxy(files.url, async () => ({ delay: 2000, reply: { status: 404, body: 'gone' } }));
  });
  after(async () => {
    await seeder?.close();
    await slow?.close();
    await files?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  for (const [when, order] of [
    ['asked for as the player is torn down', 'after'],
    ['in flight as the viewer leaves', 'before'],
  ] as const)
    it(`a segment request ${when} opens no seeder channel after the viewing's close`, { timeout: 60_000 }, async () => {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(80);
      const payer = await ChannelPayer.load(wallet, entriesLike().store);
      const m = video.signed.manifest;
      // No free mirror can serve segment 0 (unreachable); segment 1's is slow to fail. Paid seeder: as the app.
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'channel', channels: payer, seedPayer: payer, onEvent: () => undefined,
        sources: (i) => [i === 1 ? `${slow.url}/${m.segments[i]!.cipherSha256}` : `http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`],
        seeders: () => [{ url: seeder.url, price: 1 }],
      });
      await s.buyKey(0);
      assert.equal(payer.openIn(s.scope).length, 2, 'the viewing has its channels: to the key server and to the seeder');
      // The viewer leaves: the page settles the viewing (app.ts cleanup), then destroys hls.js, whose
      // loader abort() only drops the result: the session's fetchCipher goes on (paying-loader.ts).
      let next: Promise<unknown>;
      if (order === 'before') {
        next = s.fetchCipher(1).catch((e: Error) => e);
        await s.settleChannels();
      } else {
        await s.settleChannels();
        next = s.fetchCipher(1).catch((e: Error) => e);
      }
      await next;
      await sleep(300);
      const left = payer.openIn(s.scope);
      const live = (await liveViewings())?.has(s.scope);
      assert.deepEqual(
        { open: left.length, lockHeld: live },
        { open: 0, lockHeld: false },
        `after the viewing settled: ${left.length} channel(s) of it open (${payer.leftOver} sat in them, for "Close all" only), and its Web Lock ${live ? 'held again, so "Close all" skips them while the tab lives' : 'free'}`,
      );
      s.pageGone();
    });
});

describe('R8: the next viewing opens its channel before the last one closes (needs the test mint)', { skip }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let slow: Awaited<ReturnType<typeof proxy>>;
  let a: PackageResult;
  let b: PackageResult;
  const logs: string[] = [];
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-r8-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', log: (m) => logs.push(m), channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    // A mirror 1.5 s away: a segment request in flight when the viewer moves on.
    slow = await proxy(files.url, async () => ({ delay: 1500 }));
    const creator = generateCreatorKeys();
    a = await packageContent({ generateSeconds: 12, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator, outDir: root, pricePerSegment: 1, title: 'r8 a' });
    b = await packageContent({ generateSeconds: 12, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator, outDir: root, pricePerSegment: 1, title: 'r8 b' });
  });
  after(async () => {
    await slow?.close();
    await files?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  it("viewing A's channel is closed before viewing B's channel is funded (CHANNELS.md: \"nothing of A happens after B has begun\")", { timeout: 60_000 }, async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(80);
    const payer = await ChannelPayer.load(wallet, entriesLike().store);
    const mA = a.signed.manifest;
    const urlA = `${files.url}/content/${a.contentId}/manifest.json`;
    const sA = new KeySession(mA, urlA, wallet, {
      budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined,
      sources: (i) => [`${i === 0 ? files.url : slow.url}/content/${a.contentId}/${mA.segments[i]!.uri}`],
    });
    await sA.buyKey(0);
    const chA = payer.openIn(sA.scope)[0]!;
    // Key 1 is being bought (its segment on its way from the slow mirror) when the viewer opens video B (app.ts: cleanup, then the next video).
    const inflight = sA.buyKey(1).catch((e: Error) => e);
    await sleep(50);
    const settled = sA.settleChannels();
    const sB = new KeySession(b.signed.manifest, `${files.url}/content/${b.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined });
    await sB.buyKey(0);
    const chB = payer.openIn(sB.scope)[0]!;
    await Promise.all([settled, inflight]);
    const closedA = logs.findIndex((l) => l.startsWith(`closed channel ${chA.slice(0, 8)}`));
    const openedB = logs.findIndex((l) => l.startsWith(`opened channel ${chB.slice(0, 8)}`));
    assert.ok(closedA >= 0 && openedB >= 0, 'both happened');
    assert.ok(closedA < openedB, `the key server saw B's channel opened (and paid) before A's close: ${JSON.stringify(logs.filter((l) => /^(opened|closed) channel/.test(l)))}`);
    sB.pageGone();
  });
});

describe('R9: a wallet that funds one channel but not the next pays the rest of the viewing per key (needs the test mint)', { skip }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let video: PackageResult;
  const logs: string[] = [];
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-r9-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', log: (m) => logs.push(m), channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 18, segmentSeconds: 1, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'r9' });
  });
  after(async () => {
    await files?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('the key server does not see one viewing switch from a channel to tokens (which shows the wallet held one channel\'s funding, not two)', { timeout: 120_000 }, async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(30); // one 16-key channel's funding (18 sat), not two
    const payer = await ChannelPayer.load(wallet, entriesLike().store);
    const m = video.signed.manifest;
    const s = new KeySession(m, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined });
    for (let i = 0; i < m.segments.length; i++) await s.buyKey(i).catch(() => undefined);
    const sold = logs.filter((l) => l.startsWith('sold key'));
    const byChannel = sold.filter((l) => l.includes('by channel signature')).length;
    const byToken = sold.length - byChannel;
    // Before the fix this viewing bought 16 keys by channel, then went on by token (17 or more in all). Since the
    // fix (its first channel opens only if the wallet can fund all it may need) it pays per key from the start, and
    // this wallet runs dry sooner (a mint swap per key): what is asserted is that it never switches.
    assert.ok(sold.length >= 1, `bought keys (${sold.length})`);
    assert.ok(
      byChannel === 0 || byToken === 0,
      `one viewing, ${byChannel} keys by channel then ${byToken} by token (${s.channelRefused}): the switch at the channel's end tells the key server ` +
        `this wallet could fund one channel but not a second, a balance an online viewer never shows`,
    );
    await s.settleChannels();
  });
});

describe('R10: the watchtower is handed channels of a viewing still going on (needs the test mint)', { skip }, () => {
  let root: string;
  let tower: Awaited<ReturnType<typeof startWatchtower>>;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-r10-'));
    tower = await startWatchtower({ name: 'tower', dir: join(root, 'tower'), mintUrl: MINT, fee: 0, checkMs: 3_600_000 });
    // idleSec 1 s stands for the default 60 s, with 1-second segments for 4-second ones: a 16-key channel fills
    // in 64 s of playback, so with the defaults the tower gets each full channel about a minute later.
    ks = await startKeyServer({
      outDir: root, mintUrl: MINT, stateFile: ':memory:',
      channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, watchtower: { url: tower.url, accountSk: newSecpKey().sk, everyMs: 3_600_000, idleSec: 1 } },
    });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 20, segmentSeconds: 1, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'r10' });
  });
  after(async () => {
    await ks?.close();
    await tower?.close();
    await files?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('CHANNELS.md: "for a per-viewing channel closed while the viewer is there, never"', { timeout: 90_000 }, async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(80);
    const payer = await ChannelPayer.load(wallet, entriesLike().store);
    const s = new KeySession(video.signed.manifest, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined });
    for (let i = 0; i <= 16; i++) await s.buyKey(i); // the first channel is full at key 15; key 16 opens the second
    await sleep(1200);
    await s.buyKey(17); // the viewing goes on, paying every key
    await ks.uploadToTower();
    const info = (await (await fetch(`${tower.url}/tower/info`)).json()) as { watching: number };
    assert.equal(info.watching, 0, `while the viewer is still watching, the tower holds ${info.watching} of the viewing's channels (each full one, with its balance and expiry, as it fills)`);
    await s.settleChannels();
  });
});
