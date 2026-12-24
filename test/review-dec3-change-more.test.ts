/**
 * Review round 3 of item 6 (2026-12-24), the fixes' own tests beyond the
 * reviewer's (test/review-dec3-change.test.ts, review-dec3-tseed.test.ts):
 * - finding 3: change swept while the wallet had no room, its record bare
 *   and closed, is listed at the next visit with what its sweep gave, and
 *   counted as left over, so the app offers "Close all";
 * - two tabs making the same old-shape record bare at once make one record;
 * - a long-lived payer whose mint rotated its keyset since it read them
 *   reads them again on a refused sweep, and sweeps;
 * - change whose keyset expires within a week is offered to the viewer:
 *   listed with the date, counted as left over, swept by "Close all";
 * - finding 8: a fee token kept on a channel survives a restart without a
 *   watchtower and that channel's prune, and is taken back later.
 * Each fails on 02c3595 (the merge before these fixes).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Wallet, getDecodedToken, type Proof } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer, type ChannelPayerOptions } from '../src/lib/channel-payer.ts';
import { startChannelReceiver } from '../src/lib/channel-receiver.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { memoryStore } from './linkability-model.ts';
import { Quota } from './quota-store.ts';
import { Origin } from './renderers.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
/** The test mint with two keysets, both active (package.json, mint:start:2ks). */
const MINT_2KS = process.env.PPK_MINT_2KS ?? 'http://127.0.0.1:3342';
const up = (url: string) => fetch(`${url}/v1/info`).then((r) => r.ok, () => false);
const mintUp = await up(MINT);
const mint2Up = await up(MINT_2KS);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The channel records in a quota store (not its own bookkeeping keys), by key. */
const records = (m: Map<string, string>) => new Map([...m].filter(([, d]) => d.includes('"channel_id"')).map(([k, d]) => [k, JSON.parse(d) as Record<string, unknown>]));

/** A content package sold by a key server at `mint`; `close` stops it. */
async function shop(mint: string) {
  const root = await mkdtemp(join(tmpdir(), 'ppk-review-dec3-more-'));
  const ks = await startKeyServer({ outDir: root, mintUrl: mint, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
  const v: PackageResult = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [mint], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'review-dec3-more' });
  /** One viewing of 3 keys on a 16-sat channel, settled at its end (its change kept for later). */
  const view = async (payer: ChannelPayer, scope: string) => {
    for (let i = 0; i < 3; i++) {
      const url = `${ks.url}/content/${v.contentId}/key/${i}`;
      const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope }, new URL(url).pathname);
      assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
    return payer.settle(undefined, { scope });
  };
  return { ks, view, close: async () => (await ks.close(), await rm(root, { recursive: true, force: true })) };
}

describe('review-dec3: the viewer’s later change sweep, the fixes (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let s: Awaited<ReturnType<typeof shop>>;
  before(async () => {
    s = await shop(MINT);
  });
  after(async () => {
    await s.close();
  });
  const opts: ChannelPayerOptions = { sweepsBy: 'caller' };

  it('finding 3: change swept while the wallet had no room is listed at the next visit with what its sweep gave, and counted as left over (the app offers "Close all"); the load alone does not fetch it', async () => {
    const qw = new Quota();
    const qc = new Quota();
    const ws = qw.store();
    const cs = qc.store();
    const w = await ViewerWallet.open(MINT, { store: ws });
    await w.topUp(60);
    const payer = await ChannelPayer.load(w, cs, opts);
    assert.equal((await s.view(payer, 'v')).later, 13, '(precondition) the change waits');
    qw.full(0);
    const r = await payer.sweepChange(payer.list().find((c) => c.state === 'change')!.channelId);
    const held = w.unsavedBalance;
    assert.ok(r.done && held > 0, `(precondition) swept, held unsaved (${held})`);
    w.pageGone();
    payer.pageGone();
    qw.limit = Infinity;
    const w2 = await ViewerWallet.open(MINT, { store: ws });
    const p2 = await ChannelPayer.load(w2, cs, opts);
    const listed = p2.list().map((c) => ({ state: c.state, change: c.change }));
    assert.deepEqual({ listed, leftOver: p2.leftOver }, { listed: [{ state: 'closed', change: held }], leftOver: held }, 'listed with what its sweep gave, and left over');
    const before = w2.balance;
    await p2.settleOnLoad();
    assert.equal(w2.balance - before, 0, 'not fetched at load: that would tie its viewing to this visit');
    const outs = ([...records(cs.m).values()][0]?.sweep_outputs as unknown[] | undefined)?.length ?? 0;
    const all = await p2.settle();
    // Taken in by a swap (adopt; round 4, finding 4: it may have been stored and spent since): less its input fee.
    const fee = w2.wallet.getFeesForKeyset(outs, w2.wallet.keysetId).toNumber();
    assert.deepEqual({ returned: all.returned, gained: w2.balance - before, left: records(cs.m).size }, { returned: held - fee, gained: held - fee, left: 0 }, '"Close all" fetches it (by a swap: less its fee), and the record goes');
  });

  /**
   * A record in the shape before item 12 (the whole channel kept, in state 'change'), made from this code's own
   * records: the channel's as stored just before its close, and the bare one the close then wrote. In the browser's
   * storage of `origin`, under the app's key for channels.
   */
  async function oldShape(origin: Origin) {
    const cs = Object.assign(origin.tab().store('ch'), { m: origin.shared });
    const w = await ViewerWallet.open(MINT);
    await w.topUp(60);
    const payer = await ChannelPayer.load(w, cs, opts);
    let channel: [string, Record<string, unknown>] | undefined;
    const settle = payer.settle.bind(payer);
    payer.settle = (...a: Parameters<ChannelPayer['settle']>) => ((channel = [...records(cs.m)][0]), settle(...a));
    assert.equal((await s.view(payer, 'v')).later, 13, '(precondition) the change waits');
    const [bareId, bare] = [...records(cs.m)][0]!;
    const id = (key: string) => key.slice('ch#'.length);
    cs.entries!.remove(id(bareId));
    cs.entries!.set(id(channel![0]), JSON.stringify({ ...channel![1], status: 'closed', state: 'change', change: bare.change, sweepAfter: bare.sweepAfter }));
    payer.pageGone();
    return { w };
  }

  it('two tabs making the same old-shape record bare at once make one record, not two (whose second sweep would be one more request for the mint to tie to that viewing)', async () => {
    const origin = new Origin();
    const { w } = await oldShape(origin);
    // Two tabs (renderers) load at once: neither has the other's writes yet (test/renderers.ts).
    const t1 = origin.tab();
    const t2 = origin.tab();
    const a = await ChannelPayer.load(w, t1.store('ch'), opts);
    const b = await ChannelPayer.load(w, t2.store('ch'), opts);
    origin.settle();
    const recs = records(origin.shared);
    assert.equal(recs.size, 1, `one record of the change, not ${recs.size}`);
    const before = w.balance;
    assert.deepEqual(await a.sweepChange(a.list()[0]!.channelId), { returned: 12, done: true });
    origin.settle();
    // The other tab's scheduler (changeDue, as stored now) has nothing left to sweep.
    assert.deepEqual({ due: b.changeDue(Number.MAX_SAFE_INTEGER), gained: w.balance - before, left: records(origin.shared).size }, { due: [], gained: 12, left: 0 });
  });

  it('change whose keyset expires within a week is listed with the date, counted as left over, and swept by "Close all" (its own moment may never come for a viewer of short visits)', async () => {
    const w = await ViewerWallet.open(MINT);
    await w.topUp(60);
    const payer = await ChannelPayer.load(w, memoryStore(), opts);
    assert.equal((await s.view(payer, 'v')).later, 13, '(precondition) the change waits');
    const inner = w.wallet as unknown as { getKeyset: (id?: string) => { expiry?: number } };
    const real = inner.getKeyset.bind(w.wallet);
    const expiry = Math.floor(Date.now() / 1000) + 3 * 86_400;
    inner.getKeyset = (id?: string) =>
      new Proxy(real(id) as object, { get: (t, prop) => (prop === 'expiry' ? expiry : ((x) => (typeof x === 'function' ? x.bind(t) : x))(Reflect.get(t, prop, t))) }) as { expiry?: number };
    try {
      const [c] = payer.list();
      assert.deepEqual({ state: c?.state, mustBy: c?.mustBy, leftOver: payer.leftOver, urgent: payer.changeUrgent }, { state: 'change', mustBy: expiry, leftOver: 13, urgent: 13 });
      const before = w.balance;
      const r = await payer.settle();
      assert.deepEqual({ returned: r.returned, gained: w.balance - before, waiting: payer.list().length }, { returned: 12, gained: 12, waiting: 0 }, '"Close all" swept it');
    } finally {
      inner.getKeyset = real;
    }
  });

  it('holds: change whose keyset does not expire soon is not offered (left to its own moment, as before)', async () => {
    const w = await ViewerWallet.open(MINT);
    await w.topUp(60);
    const payer = await ChannelPayer.load(w, memoryStore(), opts);
    await s.view(payer, 'v');
    assert.deepEqual({ mustBy: payer.list()[0]?.mustBy, leftOver: payer.leftOver, urgent: payer.changeUrgent ?? 0 }, { mustBy: undefined, leftOver: 0, urgent: 0 });
    assert.equal((await payer.settle()).returned, 0);
    assert.equal(payer.list()[0]?.state, 'change');
  });
});

const urlOf = (input: RequestInfo | URL) => (input instanceof Request ? input.url : String(input));
const methodOf = (input: RequestInfo | URL, init?: RequestInit) => (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
/** The mint rotates keyset `old` out: listed inactive, outputs on it refused as Nutshell refuses them (as test/audit-round9.test.ts). */
function rotateOut(old: string) {
  const native = globalThis.fetch;
  const refused = { n: 0 };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    const method = methodOf(input, init);
    if (method === 'GET' && url.endsWith('/v1/keysets')) {
      const j = (await (await native(input, init)).json()) as { keysets: { id: string; active: boolean }[] };
      for (const k of j.keysets) if (k.id === old) k.active = false;
      return new Response(JSON.stringify(j), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (method === 'POST' && (url.endsWith('/v1/mint/bolt11') || url.endsWith('/v1/swap')) && (JSON.parse(String(init?.body)) as { outputs: { id: string }[] }).outputs.some((o) => o.id === old)) {
      refused.n++;
      return new Response(JSON.stringify({ detail: 'keyset is inactive, cannot sign messages', code: 12002 }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
    return native(input, init);
  }) as typeof fetch;
  return { refused, undo: () => void (globalThis.fetch = native) };
}

describe('review-dec3: a keyset rotated while a payer runs (needs the 2-keyset test mint)', { skip: !mint2Up && `no mint at ${MINT_2KS}` }, () => {
  let s: Awaited<ReturnType<typeof shop>>;
  before(async () => {
    s = await shop(MINT_2KS);
  });
  after(async () => {
    await s.close();
  });

  it('a long-lived payer (the site server, a tab left open) whose sweep the mint refuses for a keyset rotated out since reads the keysets again and sweeps, rather than failing at every moment until a restart', { timeout: 60_000 }, async () => {
    const w = await ViewerWallet.open(MINT_2KS);
    await w.topUp(60);
    const payer = await ChannelPayer.load(w, memoryStore(), { sweepsBy: 'caller' });
    assert.equal((await s.view(payer, 'v')).later, 13, '(precondition) the change waits');
    const rot = rotateOut(w.wallet.keysetId);
    try {
      const id = payer.list()[0]!.channelId;
      const before = w.balance;
      const tries: { returned: number; done: boolean }[] = [];
      for (let i = 0; i < 2 && !tries.at(-1)?.done; i++) tries.push(await payer.sweepChange(id));
      assert.ok(rot.refused.n > 0, '(precondition) the mint refused outputs on the old keyset');
      assert.deepEqual({ last: tries.at(-1), gained: w.balance - before }, { last: { returned: 12, done: true }, gained: 12 }, `tries: ${JSON.stringify(tries)}; refused ${rot.refused.n}`);
    } finally {
      rot.undo();
    }
  });
});

describe('review-dec3: a fee token kept on a channel, through a restart without a watchtower (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-dec3-tower-'));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('finding 8: a fee token kept after a lost answer is not deleted with its channel’s row when the channel is pruned by a process started without the tower; the next with it takes the token back', { timeout: 120_000 }, async () => {
    const tower = { drop: true, tokens: [] as string[] };
    const towerServer: Server = createServer(async (req, res) => {
      for await (const _ of req) void _;
      const token = req.headers['x-cashu'];
      if (typeof token !== 'string') return void res.writeHead(402, { 'Content-Type': 'application/json' }).end(JSON.stringify({ fee: 1 }));
      if (tower.drop) return void req.socket.destroy();
      tower.tokens.push(token);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => towerServer.listen(0, '127.0.0.1', r));
    const towerUrl = `http://127.0.0.1:${(towerServer.address() as AddressInfo).port}`;
    const fund = await ViewerWallet.open(MINT);
    await fund.topUp(20);
    const made: string[] = [];
    const back: string[] = [];
    const SELLER_SK = newSecpKey().sk;
    const dbFile = join(root, 'tower.db');
    const w = new Wallet(MINT, { unit: 'sat' });
    await w.loadMint();
    /** The seller, with the tower or (`withTower` false) a restart without one; its rows kept in `dbFile`. */
    const start = async (withTower: boolean) => {
      const db = new StateDb(dbFile);
      const rcv = startChannelReceiver({
        wallet: w, mintUrl: MINT, unit: 'sat', privkey: SELLER_SK, db,
        stats: { channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintRedemptions: 0, rejected: 0 },
        minLifetime: 1, closeMarginSec: 2, checkMs: 3_600_000, checkOutputsMs: 3_600_000, sweepDelaySec: [0, 0],
        ...(withTower && {
          watchtower: {
            url: towerUrl, accountSk: SELLER_SK, everyMs: 3_600_000, idleSec: 0, leadSec: 1,
            payFee: async (fee: number) => {
              const { token } = await fund.pay(fee);
              made.push(token);
              return token;
            },
            takeBack: async (token: string) => {
              back.push(token);
              await fund.receive(token);
            },
          },
        }),
        collect: async (proofs, privkey) => (await w.receive(proofs as never, { privkey })).reduce((t, p) => t + p.amount.toNumber(), 0),
        log: () => undefined,
      });
      const server = createServer(async (req, res) => {
        const path = new URL(req.url ?? '/', 'http://x').pathname;
        const send = (status: number, body: string | Uint8Array, headers: Record<string, string> = {}) => void (res.writeHead(status, headers), res.end(body));
        if (path.startsWith('/channel/') && (await rcv.route(req, path, send))) return;
        const m = /^\/item\/(\w+)$/.exec(path);
        const header = req.headers['x-ppk-channel'];
        if (!m || typeof header !== 'string') return send(402, 'payment required');
        const paid = await rcv.pay(header, path, m[1]!, 1);
        send(paid.error === undefined ? 200 : 400, paid.error ?? 'ok');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      return {
        rcv,
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        stop: async () => {
          await rcv.stop();
          server.closeAllConnections();
          await new Promise((r) => server.close(r));
          db.close();
        },
      };
    };
    let seller = await start(true);
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(40);
      const payer = await ChannelPayer.load(wallet, memoryStore(), { changeDelaySec: [0, 0] });
      const opened = Date.now();
      const p = await payer.pay(seller.url, 1, { capacity: 16, lifetime: 8, scope: 'T' }, '/item/t1');
      assert.equal((await fetch(`${seller.url}/item/t1`, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
      await seller.rcv.uploadToTower();
      assert.equal(made.length, 1, '(precondition) a fee token made, its upload unanswered: kept on the channel');
      // Restarted without the tower (configured out, or for a while); the channel closes at its margin and is pruned at its expiry.
      await seller.stop();
      seller = await start(false);
      while (Date.now() < opened + 12_000) {
        await seller.rcv.closeExpiring();
        await sleep(500);
      }
      await seller.rcv.closeExpiring();
      // The tower again: its round takes back a closed channel's kept token.
      await seller.stop();
      seller = await start(true);
      tower.drop = false;
      await seller.rcv.uploadToTower();
      const states = await fund.wallet.checkProofsStates(getDecodedToken(made[0]!, [w.keysetId]).proofs as Proof[]);
      assert.ok(back.includes(made[0]!) && states.every((x) => x.state === 'SPENT'), `the kept token: taken back ${back.includes(made[0]!)}, at the mint ${states.map((x) => x.state).join(',')} (deleted with the row at the prune, held by nobody)`);
    } finally {
      await seller.stop();
      towerServer.closeAllConnections();
      await new Promise<void>((r) => towerServer.close(() => r()));
    }
  });
});
