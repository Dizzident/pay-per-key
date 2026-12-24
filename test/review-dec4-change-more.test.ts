/**
 * Review round 4 (2026-12-24): the fixes' own tests beyond the reviewer's
 * (test/review-dec4-change.test.ts):
 * - finding 4, the recovery side: a record kept for money the wallet could
 *   not store, its removal lost after the money was stored and spent, is
 *   not fetched and added again by "Close all" (a viewing's channel, and a
 *   change record);
 * - finding 11, the app: "Close all" and the load's settle run through
 *   ViewingActivity.during;
 * - two tabs' "Close all" sweeping the same change (its keyset expiring
 *   soon) make one sweep, not two;
 * - a kept watchtower fee token whose take-back keeps failing is tried
 *   again less and less often, and given up for lost after a bound.
 * Each fails on f3bc81b (the merge before these fixes).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Wallet, deserializeProofs, type Proof } from '@cashu/cashu-ts';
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

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const proofsOf = (w: ViewerWallet) => (w as unknown as { proofs: Proof[] }).proofs;
const opts: ChannelPayerOptions = { sweepsBy: 'caller' };

describe('review-dec4: change records, the fixes (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let v: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-dec4-more-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    v = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'review-dec4-more' });
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });

  /** Three keys bought on a 16-sat channel of viewing `scope`, not settled. */
  async function buy(payer: ChannelPayer, scope: string) {
    for (let i = 0; i < 3; i++) {
      const url = `${ks.url}/content/${v.contentId}/key/${i}`;
      const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope }, new URL(url).pathname);
      assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
  }

  for (const kind of ['a change record', 'a viewing’s channel'] as const) {
    it(`finding 4, recovery: ${kind} kept for money the wallet could not store, whose removal was lost after the money was stored and spent, is not added again by "Close all"`, async () => {
      const qw = new Quota();
      const qc = new Quota();
      const ws = qw.store();
      const cs = qc.store();
      // The last write of each record that held its sweep's outputs.
      const written = new Map<string, string>();
      const set = cs.entries!.set.bind(cs.entries);
      cs.entries!.set = (id: string, d: string) => (d.includes('"sweep_outputs"') && written.set(id, d), set(id, d));
      const w = await ViewerWallet.open(MINT, { store: ws });
      await w.topUp(60);
      const payer = await ChannelPayer.load(w, cs, opts);
      await buy(payer, 'v');
      const before = w.balance;
      if (kind === 'a change record') {
        assert.equal((await payer.settle(undefined, { scope: 'v' })).later, 13, '(precondition) the change waits');
        assert.equal((await payer.sweepChange(payer.list()[0]!.channelId)).done, true);
      } else assert.ok((await payer.settle()).returned > 0, '(precondition) "Close all" closed the channel and swept its change at once');
      assert.equal(w.balance - before, 12, '(precondition) the change is in the wallet, stored');
      assert.equal(payer.list().length, 0, '(precondition) and the record is gone');
      // Its removal lost (a page killed between the wallet's write and the record's, an older version's record): the
      // record as written before the sweep, now closed and kept for the wallet.
      const [id, json] = [...written][0]!;
      set(id, JSON.stringify({ ...JSON.parse(json), state: 'closed', unstored: Math.floor(Date.now() / 1000) - 60 }));
      w.pageGone();
      payer.pageGone();
      // The next visit: the change is in the wallet; the viewer spends everything.
      const w2 = await ViewerWallet.open(MINT, { store: ws });
      const p2 = await ChannelPayer.load(w2, cs, opts);
      const elsewhere = await ViewerWallet.open(MINT);
      await elsewhere.receive(await w2.withdraw());
      assert.equal(w2.balance, 0, '(precondition) all spent');
      await p2.settle(); // "Close all": fetches what a page could not store (recoverUnstored)
      const held = proofsOf(w2);
      const states = held.length ? await w2.wallet.checkProofsStates(held) : [];
      assert.deepEqual(
        { balance: w2.balance, spentHeld: states.filter((x) => x.state === 'SPENT').length, left: p2.list().length },
        { balance: 0, spentHeld: 0, left: 0 },
        `"Close all" added the swept change again: ${w2.balance} sat in ${held.length} proofs`,
      );
    });
  }

  it('two tabs’ "Close all" on the same change (its keyset expiring within a week) sweep it once, not each on outputs of its own', async () => {
    const qc = new Quota();
    const cs = qc.store();
    const w = await ViewerWallet.open(MINT);
    await w.topUp(60);
    const a = await ChannelPayer.load(w, cs, opts);
    await buy(a, 'v');
    assert.equal((await a.settle(undefined, { scope: 'v' })).later, 13, '(precondition) the change waits');
    const b = await ChannelPayer.load(w, cs, opts);
    const inner = w.wallet as unknown as { getKeyset: (id?: string) => { expiry?: number } };
    const real = inner.getKeyset.bind(w.wallet);
    const expiry = Math.floor(Date.now() / 1000) + 3 * 86_400;
    inner.getKeyset = (k?: string) =>
      new Proxy(real(k) as object, { get: (t, prop) => (prop === 'expiry' ? expiry : ((x) => (typeof x === 'function' ? x.bind(t) : x))(Reflect.get(t, prop, t))) }) as { expiry?: number };
    // Swaps at the mint spending the change's proofs.
    const rec = JSON.parse([...cs.m.values()].find((d) => d.includes('"changeKeys"'))!) as { change: Parameters<typeof deserializeProofs>[0] };
    const change = new Set(deserializeProofs(rec.change).map((x) => x.secret));
    const native = globalThis.fetch;
    let sweeps = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith('/v1/swap') && typeof init?.body === 'string') {
        const body = JSON.parse(init.body) as { inputs: { secret: string }[] };
        if (body.inputs.some((i) => change.has(i.secret))) sweeps++;
      }
      return native(input, init);
    }) as typeof fetch;
    try {
      assert.equal(a.leftOver, 13, '(precondition) offered to "Close all"');
      const before = w.balance;
      const [ra, rb] = await Promise.all([a.settle(), b.settle()]);
      assert.deepEqual({ sweeps, gained: w.balance - before, returned: ra.returned + rb.returned }, { sweeps: 1, gained: 12, returned: 12 });
    } finally {
      globalThis.fetch = native;
      inner.getKeyset = real;
    }
  });
});

describe('review-dec4: the app runs "Close all" and the load’s settle as activity (finding 11)', () => {
  it('app.ts: both go through ViewingActivity.during (busy while they talk to the mint), not settledOutside at their end', () => {
    const app = readFileSync(join(import.meta.dirname, '..', 'src', 'web', 'tube', 'app.ts'), 'utf8').split('\n');
    const load = app.filter((l) => l.includes('settleAll()'));
    const closeAll = app.filter((l) => l.includes("'Close all and take the change back'"));
    assert.equal(load.length, 1, '(precondition) one call of the load’s settle');
    assert.equal(closeAll.length, 1, '(precondition) one "Close all" button');
    for (const [what, line] of [['the load’s settle', load[0]!], ['"Close all"', closeAll[0]!]] as const)
      assert.ok(line.includes('activity.during(') && !line.includes('settledOutside'), `${what}: ${line.trim().slice(0, 160)}`);
  });
});

describe('review-dec4: a kept fee token whose take-back keeps failing (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-dec4-tower-'));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('is tried again less and less often (not at every round, ~3 requests to the mint each), and given up for lost, logged, after a bound', { timeout: 60_000 }, async () => {
    const tower = { drop: true };
    const towerServer: Server = createServer(async (req, res) => {
      for await (const _ of req) void _;
      const token = req.headers['x-cashu'];
      if (typeof token !== 'string') return void res.writeHead(402, { 'Content-Type': 'application/json' }).end(JSON.stringify({ fee: 1 }));
      if (tower.drop) return void req.socket.destroy();
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => towerServer.listen(0, '127.0.0.1', r));
    const towerUrl = `http://127.0.0.1:${(towerServer.address() as AddressInfo).port}`;
    const fund = await ViewerWallet.open(MINT);
    await fund.topUp(20);
    let takeBacks = 0;
    const logs: string[] = [];
    const SELLER_SK = newSecpKey().sk;
    const w = new Wallet(MINT, { unit: 'sat' });
    await w.loadMint();
    const db = new StateDb(join(root, 'tower.db'));
    const rcv = startChannelReceiver({
      wallet: w, mintUrl: MINT, unit: 'sat', privkey: SELLER_SK, db,
      stats: { channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintRedemptions: 0, rejected: 0 },
      minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, sweepDelaySec: [0, 0],
      watchtower: {
        url: towerUrl, accountSk: SELLER_SK, everyMs: 3_600_000, idleSec: 0, takeBackGiveUpSec: 3,
        payFee: async (fee: number) => (await fund.pay(fee)).token,
        // The mint refuses this token for good (say): every take-back fails.
        takeBack: async () => {
          takeBacks++;
          throw new Error('refused (test)');
        },
      },
      collect: async (proofs, privkey) => (await w.receive(proofs as never, { privkey })).reduce((t, p) => t + p.amount.toNumber(), 0),
      log: (line: string) => void logs.push(line),
    });
    const shop = createServer(async (req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const send = (status: number, body: string | Uint8Array, headers: Record<string, string> = {}) => void (res.writeHead(status, headers), res.end(body));
      if (path.startsWith('/channel/') && (await rcv.route(req, path, send))) return;
      const m = /^\/item\/(\w+)$/.exec(path);
      const header = req.headers['x-ppk-channel'];
      if (!m || typeof header !== 'string') return send(402, 'payment required');
      const paid = await rcv.pay(header, path, m[1]!, 1);
      send(paid.error === undefined ? 200 : 400, paid.error ?? 'ok');
    });
    await new Promise<void>((r) => shop.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(40);
      const payer = await ChannelPayer.load(wallet, memoryStore(), { changeDelaySec: [0, 0] });
      const p = await payer.pay(url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, '/item/a');
      assert.equal((await fetch(`${url}/item/a`, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
      await rcv.uploadToTower();
      await payer.settle(undefined, { scope: 'v' }); // closed: its kept token is to be taken back
      for (let i = 0; i < 4; i++) {
        await rcv.uploadToTower();
        await rcv.closeExpiring();
      }
      assert.equal(takeBacks, 1, `tried at every round: ${takeBacks} take-backs in 4 rounds`);
      await sleep(3_100);
      await rcv.uploadToTower();
      await rcv.uploadToTower();
      assert.deepEqual({ takeBacks, gaveUp: logs.filter((l) => /given up for lost/.test(l)).length }, { takeBacks: 2, gaveUp: 1 }, `once more past the bound, then given up (round 5): ${logs.join('\n')}`);
    } finally {
      await rcv.stop();
      shop.closeAllConnections();
      await new Promise((r) => shop.close(r));
      db.close();
      towerServer.closeAllConnections();
      await new Promise<void>((r) => towerServer.close(() => r()));
    }
  });
});
