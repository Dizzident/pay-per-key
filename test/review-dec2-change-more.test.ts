/**
 * Review round 2 of item 6 (2026-12-24), beyond the reviewer's tests
 * (test/review-dec2-change.test.ts): item 12 taken to what the sweep needs,
 * and the plausible findings fixed (a keyset rotated between attempts, a Node
 * sweep timer that threw, payers with no store, the watchtower's kept fee
 * token, other mint activity next to a sweep). Each test asserts what should
 * hold, so it fails on the finding it is named after.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OutputData, Wallet } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer, type ChannelPayerOptions } from '../src/lib/channel-payer.ts';
import { startChannelReceiver } from '../src/lib/channel-receiver.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewingActivity, type LastActivity } from '../src/web/viewing-activity.ts';
import { memoryStore } from './linkability-model.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
/** Another mint (the rerandomizing test mint): a keyset the first mint does not sign in. */
const OTHER_MINT = process.env.PPK_MINT_RR ?? 'http://127.0.0.1:3341';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const otherUp = await fetch(`${OTHER_MINT}/v1/info`).then((r) => r.ok, () => false);
const MIN = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('review-dec2: the viewer’s later change sweep, more (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let v: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-dec2-more-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    v = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'review-dec2-more' });
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });

  /** One viewing of 3 keys on a 16-sat channel, settled at its end. Returns the channel's id (as the key server knows it). */
  async function view(payer: ChannelPayer, scope: string) {
    let id = '';
    for (let i = 0; i < 3; i++) {
      const url = `${ks.url}/content/${v.contentId}/key/${i}`;
      const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope }, new URL(url).pathname);
      id = p.channelId;
      assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
    return { id, r: await payer.settle(undefined, { scope }) };
  }
  /** A viewer with 60 sat; `store` null: none. */
  async function payerWith(store: ReturnType<typeof memoryStore> | null = memoryStore(), opts: ChannelPayerOptions = { sweepsBy: 'caller' }) {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(60);
    return { wallet, store: store!, payer: await ChannelPayer.load(wallet, store ?? undefined, opts) };
  }
  const waiting = (p: ChannelPayer) => p.list().filter((c) => c.state === 'change');

  it('item 12, to what the sweep needs: the record kept for the sweep names nothing of its channel (not its id, which is enough to ask its key server about it, nor the receiver’s key, nor the channel’s keys)', async () => {
    const { store, payer } = await payerWith();
    const { id, r } = await view(payer, 'v');
    assert.equal(r.later, 13, '(precondition) the change waits');
    const offer = (await (await fetch(`${ks.url}/channel/info?mint=${encodeURIComponent(MINT)}`)).json()) as { receiver_pubkey: string };
    const entries = [...store.entries.all()];
    assert.equal(entries.length, 1);
    const [key, json] = entries[0]!;
    const rec = JSON.parse(json) as Record<string, unknown>;
    const named = [
      key === id || rec.channel_id === id ? "the channel's id" : '',
      json.includes(id) ? "the channel's id, inside" : '',
      json.includes(offer.receiver_pubkey) ? "the receiver's key" : '',
      json.includes(new URL(ks.url).host) ? "the key server's address" : '',
      ...['params', 'sender_secret_key', 'funding', 'signature', 'keyServer', 'scope', 'used', 'balance', 'skew'].filter((k) => k in rec),
    ].filter(Boolean);
    assert.deepEqual(named, [], `the waiting change's record keeps: ${named.join(', ')}`);
    // And it is still swept.
    const s = await payer.sweepChange(waiting(payer)[0]!.channelId);
    assert.deepEqual(s, { returned: 12, done: true });
    assert.equal(store.entries.all().size, 0, 'swept and forgotten');
  });

  it('a keyset rotated between attempts: sweep outputs saved in a keyset the mint does not sign in (and never signed) are made again in the wallet’s keyset, and the change is swept', { skip: !otherUp && `no mint at ${OTHER_MINT}` }, async () => {
    const { wallet, store, payer } = await payerWith();
    await view(payer, 'v');
    const [entry] = [...store.entries.all()];
    // An earlier attempt saved its outputs, and never reached the mint; the keyset they are in is not one the mint signs in now.
    const other = new Wallet(OTHER_MINT, { unit: 'sat' });
    await other.loadMint();
    const rec = JSON.parse(entry![1]) as Record<string, unknown>;
    rec.sweep_outputs = OutputData.createRandomData(12, other.getKeyset()).map((o) => OutputData.serialize(o));
    store.entries.set(entry![0], JSON.stringify(rec));
    const next = await ChannelPayer.load(wallet, store, { sweepsBy: 'caller' });
    const before = wallet.balance;
    const s = await next.sweepChange(waiting(next)[0]!.channelId);
    assert.deepEqual({ ...s, gained: wallet.balance - before }, { returned: 12, done: true, gained: 12 }, 'swept with outputs in the keyset the mint signs in');
  });

  it('a Node payer whose timed sweep threw (a store that refused for a moment) arms it again, rather than never until a restart', async () => {
    let failGets = 0;
    const store = memoryStore();
    const get = store.entries.get;
    store.entries.get = (k: string) => {
      if (failGets > 0) {
        failGets--;
        throw new Error('storage refused (test)');
      }
      return get(k);
    };
    const { payer } = await payerWith(store, { changeDelaySec: [1, 1] });
    await view(payer, 'v');
    const [c] = waiting(payer);
    assert.ok(c, '(precondition) the change waits, on a timer');
    failGets = 1; // the timer's sweep finds the store refusing
    await sleep(1600);
    const timers = (payer as unknown as { sweepTimers: Map<string, unknown> }).sweepTimers;
    assert.equal(timers.has(c.channelId), true, 'its sweep is on a timer again');
    payer.forget(c.channelId); // (stops the timer; the test mint's 12 sat stay there)
  });

  it('a payer with no store (bench scripts, a search node’s relay payments, an index funder) sweeps its change at the close: kept in memory only, it would be lost when the process ends', async () => {
    const { payer } = await payerWith(null, {});
    const { r } = await view(payer, 'v');
    assert.deepEqual({ later: r.later, returned: r.returned, waiting: waiting(payer).length }, { later: 0, returned: 12, waiting: 0 });
  });
});

describe('review-dec2: the watchtower fee token kept after a lost answer (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-dec2-tower-'));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** A tower that quotes `fee`, and answers a paid upload or (drop) closes the connection without a word. */
  async function fakeTower() {
    const state = { fee: 1, drop: false, tokens: [] as string[] };
    const server: Server = createServer(async (req, res) => {
      for await (const _ of req) void _;
      const token = req.headers['x-cashu'];
      if (typeof token !== 'string') return void (res.writeHead(402, { 'Content-Type': 'application/json' }), res.end(JSON.stringify({ fee: state.fee })));
      if (state.drop) return void req.socket.destroy();
      state.tokens.push(token);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { url, state, close: () => (server.closeAllConnections(), new Promise<void>((r) => server.close(() => r()))) };
  }

  /** A bare receiver selling 1-sat items, with the tower; `dbFile` kept across restarts. */
  async function seller(dbFile: string, tower: { url: string; payFee: (fee: number) => Promise<string | undefined>; takeBack: (token: string) => Promise<void> }) {
    const w = new Wallet(MINT, { unit: 'sat' });
    await w.loadMint();
    const db = new StateDb(dbFile);
    const stats = { channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintRedemptions: 0, rejected: 0 };
    const rcv = startChannelReceiver({
      wallet: w,
      mintUrl: MINT,
      unit: 'sat',
      privkey: SELLER_SK,
      stats,
      db,
      minLifetime: 1,
      checkMs: 3_600_000,
      checkOutputsMs: 3_600_000,
      sweepDelaySec: [0, 0],
      watchtower: { url: tower.url, accountSk: SELLER_SK, everyMs: 3_600_000, idleSec: 0, payFee: tower.payFee, takeBack: tower.takeBack },
      collect: async (proofs, privkey) => (await w.receive(proofs as never, { privkey })).reduce((t, p) => t + p.amount.toNumber(), 0),
      log: () => undefined,
    });
    const server = createServer(async (req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const send = (status: number, body: string | Uint8Array, headers: Record<string, string> = {}) => void (res.writeHead(status, headers), res.end(body));
      if (path.startsWith('/channel/') && (await rcv.route(req, path, send))) return;
      const m = /^\/item\/(\d+)$/.exec(path);
      const header = req.headers['x-ppk-channel'];
      if (!m || typeof header !== 'string') return send(402, 'payment required');
      const paid = await rcv.pay(header, path, m[1]!, 1);
      send(paid.error === undefined ? 200 : 400, paid.error ?? 'ok');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return {
      url,
      rcv,
      close: async () => {
        await rcv.stop();
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
        db.close();
      },
    };
  }
  const SELLER_SK = newSecpKey().sk;
  async function buyItems(url: string, n: number) {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(40);
    const payer = await ChannelPayer.load(wallet, memoryStore(), { changeDelaySec: [0, 0] });
    for (let i = 0; i < n; i++) {
      const p = await payer.pay(url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, `/item/${i}`);
      assert.equal((await fetch(`${url}/item/${i}`, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
    return payer;
  }
  /** The service's float: pays fees, and takes tokens back (as the key server does with its purse). */
  async function float() {
    const fund = await ViewerWallet.open(MINT);
    await fund.topUp(20);
    const paid: number[] = [];
    const back: string[] = [];
    return {
      fund,
      paid,
      back,
      payFee: async (fee: number) => (paid.push(fee), (await fund.pay(fee)).token),
      takeBack: async (token: string) => {
        back.push(token);
        await fund.receive(token);
      },
    };
  }

  it('a fee token kept after a lost answer, then a new fee: the kept token is taken back, not overwritten and lost', async () => {
    const tower = await fakeTower();
    const f = await float();
    const s = await seller(join(root, 'fee-change.db'), { url: tower.url, payFee: f.payFee, takeBack: f.takeBack });
    try {
      await buyItems(s.url, 2);
      tower.state.drop = true; // the tower goes down between its quote and the paid upload
      await s.rcv.uploadToTower();
      assert.deepEqual(f.paid, [1], '(precondition) a 1-sat token was made, and its upload got no answer');
      tower.state.drop = false;
      tower.state.fee = 2; // back, with a new price
      await s.rcv.uploadToTower();
      assert.deepEqual({ paid: f.paid, takenBack: f.back.length, uploaded: tower.state.tokens.length }, { paid: [1, 2], takenBack: 1, uploaded: 1 }, 'the 1-sat token taken back, the 2-sat one uploaded');
    } finally {
      await s.close();
      await tower.close();
    }
  });

  it('a fee token kept after a lost answer survives a restart: the next round uses it (same fee), rather than paying again', async () => {
    const tower = await fakeTower();
    const f = await float();
    const dbFile = join(root, 'restart.db');
    let s = await seller(dbFile, { url: tower.url, payFee: f.payFee, takeBack: f.takeBack });
    try {
      await buyItems(s.url, 2);
      tower.state.drop = true;
      await s.rcv.uploadToTower();
      assert.deepEqual(f.paid, [1], '(precondition) a token made, no answer');
      await s.close();
      s = await seller(dbFile, { url: tower.url, payFee: f.payFee, takeBack: f.takeBack });
      tower.state.drop = false;
      await s.rcv.uploadToTower();
      assert.deepEqual({ paid: f.paid, uploaded: tower.state.tokens.length }, { paid: [1], uploaded: 1 }, 'the kept token uploaded after the restart, nothing paid twice');
    } finally {
      await s.close();
      await tower.close();
    }
  });
});

describe('review-dec2: other mint activity keeps sweeps away too', () => {
  it('ViewingActivity.during: busy while a top-up (or any other request to the mint) runs, and 10 minutes after', async () => {
    let stored = 0;
    const last: LastActivity = { read: () => stored, write: (ms) => void (stored = ms) };
    const a = new ViewingActivity(last);
    const t0 = Date.now();
    assert.equal(await a.busy(t0), false, '(precondition) quiet');
    let inside: boolean | undefined;
    await (a as unknown as { during: <T>(fn: () => Promise<T>) => Promise<T> }).during(async () => {
      inside = await a.busy();
    });
    assert.equal(inside, true, 'busy while it runs');
    assert.equal(await a.busy(Date.now() + 10 * MIN - 1000), true, 'busy 10 minutes after');
    assert.equal(await a.busy(Date.now() + 10 * MIN + 1000), false, 'then quiet');
  });
});
