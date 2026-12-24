/**
 * Check of the fixes for the channel review (f60c831): docs/REVIEW-CHANNELS-2026-12-23.md, "Fix check".
 *
 * Each test demonstrates one problem left or brought by the fixes, and fails on f60c831. Like
 * test/review-channels.test.ts, they need the test mint at :3338, run the app's own classes against it,
 * and use small HTTP stand-ins where needed (a proxy that delays or answers some requests).
 *
 *   node --import tsx --test test/review-channels-fixes.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import type { ChannelStatus } from '../src/lib/channel-wire.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startSeeder as startFiles } from '../src/lib/seeder.ts';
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

/** The browser's store, an entry per item; `die()`: the page has gone, and its later writes are lost. */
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
/** The store as the next page load finds it. */
const reloaded = (items: Map<string, string>) => {
  const e = entriesLike();
  for (const [k, v] of items) e.items.set(k, v);
  return e.store;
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

type Hook = (req: IncomingMessage, path: string, body: Buffer) => Promise<{ delay?: number; reply?: { status: number; body: string } } | undefined>;

/** A transparent HTTP proxy to `target`; `hook` may delay a request or answer it itself; `rewrite` may change an answer's body. */
async function proxy(target: string, hook: Hook = async () => undefined, rewrite?: (path: string, body: Buffer) => Buffer) {
  return listen(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const body = await readBody(req);
    const h = await hook(req, path, body);
    if (h?.delay) await sleep(h.delay);
    if (h?.reply) {
      res.writeHead(h.reply.status, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' });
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
}

const status = async (keyServer: string, id: string) => (await (await fetch(`${keyServer}/channel/${id}`)).json()) as ChannelStatus;
const CH = { minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 };

// ---------------------------------------------------------------------------------------------

describe('C1: a tab closed while a finished video settles (the R5 fix) (needs the test mint)', { skip }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let front: Awaited<ReturnType<typeof proxy>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-fixcheck-c1-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, ...CH } });
    // As in R5: the key server's close takes 1.5 s, for the settle's close and for the give-away alike (both go the same way).
    front = await proxy(ks.url, async (req, path) => (req.method === 'POST' && /\/close$/.test(path) ? { delay: 1500 } : undefined));
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: front.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'c1' });
  });
  after(async () => {
    await front?.close();
    await files?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  it("the change of a video watched to the end is not lost to everyone: it comes back, stays recoverable, or goes to the creator", { timeout: 60_000, todo: "a trade, for the owner: a tab closed while a channel's close is under way loses its change (kept, it would be taken back later, which links). Made rarer by settling once every key is bought (app.ts), a buffer's length before the end; stated in the channel-mode label (team-lead, round 2). Since 2026-12-24 a give-away that reaches the key server during that close's pre-check is carried out instead (test/review-c1-giveaway.test.ts); here both requests are slowed on their way to the key server, so the give-away comes after the close is done at the mint, which nothing changes" }, async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(60);
    const page = entriesLike();
    const payer = await ChannelPayer.load(wallet, page.store);
    const m = video.signed.manifest;
    const s = new KeySession(m, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined });
    const give = new GiveAway(s, directPrepare); // "Check later" off: the default
    for (let i = 0; i < m.segments.length; i++) {
      await s.buyKey(i);
      await give.arm();
    }
    const id = [...page.items.keys()][0]!;
    // app.ts since 8cc2511: onended starts the settle and leaves the give-away on pagehide until it is done.
    const settling = s.settleChannels().catch(() => undefined);
    await sleep(300);
    // The viewer closes the tab 0.3 s after the end: pagehide fires the give-away; the page's settle dies with it.
    const given = give.fire();
    page.die();
    s.pageGone();
    await until(async () => (await status(ks.url, id)).closed !== null);
    await sleep(2000); // the give-away has reached the key server too
    void settling;
    const st = await status(ks.url, id);
    const next = await ChannelPayer.load(wallet, reloaded(page.items));
    const kept = next.list().some((c) => c.channelId === id);
    assert.ok(
      st.closed!.balance === st.capacity || kept,
      `the give-away (${given} sent) came after the settle's close: the key server closed at ${st.closed!.balance} of ${st.capacity} (${st.consumed} used), ` +
        `so ${st.capacity - st.closed!.balance} sat of change wait at the mint, and the device has forgotten the channel: they are lost to the viewer and the creator alike ` +
        `(before the fix: kept, for "Close all")`,
    );
  });
});

describe('C2: a key server with short-lived offers that refuses cooperative closes (R2, not covered by its fix) (needs the test mint)', { skip }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let front: Awaited<ReturnType<typeof proxy>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-fixcheck-c2-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, ...CH } });
    // Dishonest: its offer allows 2 minutes at most, and it answers "cannot close yet" to any close below the whole
    // capacity (a normal answer: the receiver gives it when a close fails). A give-away (final = capacity) goes through.
    front = await proxy(
      ks.url,
      async (req, path, body) => {
        if (req.method !== 'POST' || !/^\/channel\/[0-9a-f]{64}\/close$/.test(path)) return undefined;
        const final = (JSON.parse(body.toString('utf8') || '{}') as { final?: { balance?: number } }).final;
        return final?.balance === 16 ? undefined : { reply: { status: 503, body: JSON.stringify({ error: 'cannot close yet: try again later' }) } };
      },
      (path, body) => {
        if (path !== '/channel/info') return body;
        const o = JSON.parse(body.toString('utf8')) as Record<string, number>;
        o.max_lifetime = 120;
        return Buffer.from(JSON.stringify(o));
      },
    );
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: front.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'c2' });
  });
  after(async () => {
    await front?.close();
    await files?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  it("a cut-short viewing gives it at most 16 keys' worth", { timeout: 120_000 }, async () => {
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
    const given = give.fire();
    s.pageGone();
    await until(async () => (await Promise.all(open.map((c) => status(ks.url, c.channelId)))).every((st) => st.closed !== null), 10_000).catch(() => undefined);
    const closedAt = (await Promise.all(open.map((c) => status(ks.url, c.channelId)))).reduce((t, st) => t + (st.closed?.balance ?? 0), 0);
    assert.ok(
      atStake <= 16,
      `${m.segments.length} keys on ${open.length} channels (the fix's close before each open was refused); closing the tab gave ${given} away, ` +
        `${atStake} sat; the key server closed them at ${closedAt} sat for ${m.segments.length} sat of keys`,
    );
  });
});

describe('C3: a full channel and the watchtower, once the viewer has gone (the R10 fix) (needs the test mint)', { skip }, () => {
  let root: string;
  let tower: Awaited<ReturnType<typeof startWatchtower>>;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-fixcheck-c3-'));
    tower = await startWatchtower({ name: 'tower', dir: join(root, 'tower'), mintUrl: MINT, fee: 0, checkMs: 3_600_000 });
    // idleSec 1 stands for the default 60 s; nearSec and leadSec are the defaults (600 s, 120 s).
    ks = await startKeyServer({
      outDir: root, mintUrl: MINT, stateFile: ':memory:',
      channels: { privkey: newSecpKey().sk, ...CH, watchtower: { url: tower.url, accountSk: newSecpKey().sk, everyMs: 3_600_000, idleSec: 1 } },
    });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 17, segmentSeconds: 1, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'c3' });
  });
  after(async () => {
    await ks?.close();
    await tower?.close();
    await files?.close();
    await rm(root, { recursive: true, force: true });
  });

  it("is in the tower by its half-life, so a key server down from then on does not lose the creator's 16 keys' worth", { timeout: 90_000 }, async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(80);
    const payer = await ChannelPayer.load(wallet, entriesLike().store);
    const s = new KeySession(video.signed.manifest, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined });
    const give = new GiveAway(s, directPrepare);
    for (let i = 0; i < 17; i++) {
      await s.buyKey(i);
      await give.arm();
    }
    const [full, last] = payer.openIn(s.scope);
    // The viewer closes the tab: the full channel is forgotten with nothing sent (its receiver closes it), the last is given away.
    give.fire();
    s.pageGone();
    await until(async () => (await status(ks.url, last!)).closed !== null);
    await sleep(1200);
    // Half the channel's hour later, the key server's upload round: from here on, only the tower can close the full
    // channel if the key server goes down (the viewer has forgotten it: nobody refunds it either).
    const real = Date.now;
    Date.now = () => real() + 1800_000;
    try {
      await ks.uploadToTower();
    } finally {
      Date.now = real;
    }
    const info = (await (await fetch(`${tower.url}/tower/info`)).json()) as { watching: number };
    const st = await status(ks.url, full!);
    assert.equal(st.closed, null, 'the full channel is still open at the key server (it closes it before expiry)');
    assert.ok(
      info.watching >= 1,
      `half an hour after the viewer left, the tower holds none of its channels: the full one (${st.balance} sat, all the creator's) reaches it only ` +
        `${600 / 60} minutes before its deadline, so a key server down before then loses it (before the fix: handed over once idle, ${1} s here, 60 s by default)`,
    );
  });
});

describe('C4: an honest prepaying viewer leaves with a key in flight (the R1 fix) (needs the test mint)', { skip }, () => {
  let root: string;
  let mint: Awaited<ReturnType<typeof proxy>>;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let front: Awaited<ReturnType<typeof proxy>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-fixcheck-c4-'));
    // As in R1: the key server's pre-close check (a NUT-09 restore) takes 600 ms.
    mint = await proxy(MINT, async (_req, path) => (path === '/v1/restore' ? { delay: 600 } : undefined));
    ks = await startKeyServer({ outDir: root, mintUrl: mint.url, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, ...CH } });
    // Key 1's request is 300 ms on its way (a slow relay), after its payment was signed.
    front = await proxy(ks.url, async (req, path) => (req.method === 'GET' && /\/key\/1$/.test(path) ? { delay: 300 } : undefined));
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 1, unit: 'sat', keyServer: front.url, mints: [mint.url], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'c4' });
  });
  after(async () => {
    await front?.close();
    await ks?.close();
    await mint?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('the viewer pays only for keys it was given', { timeout: 60_000 }, async () => {
    const wallet = await ViewerWallet.open(mint.url);
    await wallet.topUp(40);
    const payer = await ChannelPayer.load(wallet, entriesLike().store);
    // Prepay 8 keys per signature (the app's "about 30 seconds" setting), in one viewing.
    const want = { capacity: 16, lifetime: 3600, ahead: 8, scope: 'viewing' };
    const key = (i: number) => `${front.url}/content/${video.contentId}/key/${i}`;
    assert.equal((await payer.buy(front.url, key(0), 1, want)).res.status, 200);
    const id = payer.list()[0]!.channelId;
    // Key 1: paid from the credit signed with key 0, its request on its way...
    const inflight = payer.buy(front.url, key(1), 1, want).then((r) => r.res.status, (e: Error) => e.message);
    await sleep(50);
    // ...as the viewer leaves the video: the settle offers to close at what was used, key 1 included.
    const settled = payer.settle(undefined, { scope: 'viewing' });
    const got = await inflight;
    await settled;
    await until(async () => (await status(ks.url, id)).closed !== null);
    const st = await status(ks.url, id);
    assert.ok(
      st.closed!.balance <= st.consumed,
      `key 1: ${got}. The channel closed at ${st.closed!.balance} sat (the viewer's final, key 1 included) for ${st.consumed} key(s) served: ` +
        `the key arrived during the close's pre-check and was refused, but the close charged for it`,
    );
  });
});

describe('C5: a key in hand waits on the change of a channel closed under the viewing (the R6 fix) (needs the test mint)', { skip }, () => {
  let root: string;
  let mint: Awaited<ReturnType<typeof proxy>>;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let video: PackageResult;
  let slow = false;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-fixcheck-c5-'));
    // A slow mint for swaps of locked proofs (a close, a sweep: inputs with witnesses), once switched on.
    // Ordinary swaps (a channel's funding) are not slowed.
    mint = await proxy(MINT, async (req, path, body) => {
      if (!slow || req.method !== 'POST' || path !== '/v1/swap') return undefined;
      const inputs = (JSON.parse(body.toString('utf8')) as { inputs?: { witness?: unknown }[] }).inputs ?? [];
      return inputs.some((p) => p.witness !== undefined) ? { delay: 4000 } : undefined;
    });
    ks = await startKeyServer({ outDir: root, mintUrl: mint.url, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, ...CH, closeMarginSec: 4000 } });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [mint.url], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'c5' });
  });
  after(async () => {
    await files?.close();
    await ks?.close();
    await mint?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('the next key is not held back by the mint', { timeout: 90_000 }, async () => {
    const wallet = await ViewerWallet.open(mint.url);
    await wallet.topUp(80);
    const payer = await ChannelPayer.load(wallet, entriesLike().store);
    const s = new KeySession(video.signed.manifest, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined });
    await s.buyKey(0);
    await s.buyKey(1);
    // The key server closes the viewing's channel (closeIdle at a site's claim, after a pause; here the expiry margin).
    await ks.closeExpiringChannels();
    slow = true;
    const t0 = Date.now();
    await s.buyKey(2); // refused on the closed channel: a new one (its funding swap is not slowed)
    const ms = Date.now() - t0;
    assert.ok(ms < 2500, `key 2 took ${ms} ms: it waited on the old channel's change (a key-server round trip and a mint swap) before reaching the player`);
    await s.settleChannels();
  });
});
