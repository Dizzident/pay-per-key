/**
 * Adversarial review (2026-12-23) of the key server / receiver side of the
 * channel decisions: amounts (a) (the key server sweeps its part of a close
 * later), S2 and S6, and the watchtower float retry. Each test asserts what
 * should hold; a failure is a finding.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Wallet } from '@cashu/cashu-ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startChannelReceiver } from '../src/lib/channel-receiver.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { startWatchtower } from '../src/tube/watchtower.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { pubkeyOf } from '../src/tube/nostr.ts';
import { memoryStore } from './linkability-model.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What the mint sees of one swap: when, and the amounts in and out. */
interface SwapSeen {
  t: number;
  ins: number[];
  outs: number[];
}

/** A transparent proxy in front of the mint: records every swap's amounts (what the mint sees), and can refuse swaps. */
async function mintProxy() {
  const swaps: SwapSeen[] = [];
  const state = { failSwaps: false };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const path = req.url ?? '/';
    if (req.method === 'POST' && path.startsWith('/v1/swap')) {
      const j = JSON.parse(body.toString('utf8')) as { inputs: { amount: number | string }[]; outputs: { amount: number | string }[] };
      if (state.failSwaps) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return void res.end(JSON.stringify({ detail: 'mint unavailable (test)', code: 0 }));
      }
      swaps.push({ t: Date.now(), ins: j.inputs.map((x) => Number(x.amount)), outs: j.outputs.map((x) => Number(x.amount)) });
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !['host', 'connection', 'content-length'].includes(k)) headers[k] = v;
    const up = await fetch(`${MINT}${path}`, { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body });
    const out = Buffer.from(await up.arrayBuffer());
    res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') ?? 'application/json' });
    res.end(out);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    swaps,
    state,
    close: () => (server.closeAllConnections(), new Promise<void>((r) => server.close(() => r()))),
  };
}

/** Is `sub` a sub-multiset of `all`? */
function subMultiset(sub: number[], all: number[]): boolean {
  const left = [...all];
  for (const x of sub) {
    const i = left.indexOf(x);
    if (i < 0) return false;
    left.splice(i, 1);
  }
  return true;
}
const sum = (xs: number[]) => xs.reduce((t, x) => t + x, 0);

describe('review-dec: key server sweeps, S2, S6, tower float (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  let proxy: Awaited<ReturnType<typeof mintProxy>>;
  const servers: Awaited<ReturnType<typeof startKeyServer>>[] = [];
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-dec-sweep-'));
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
    proxy = await mintProxy();
  });
  after(async () => {
    for (const s of servers) await s.close();
    await files.close();
    await proxy.close();
    await rm(root, { recursive: true, force: true });
  });

  type Ks = Awaited<ReturnType<typeof startKeyServer>>;
  /** A key server at `mint` (default: through the recording proxy), commission visible at once. */
  async function keyServer(channels: Record<string, unknown> = {}, mint = proxy.url): Promise<Ks> {
    const ks = await startKeyServer({ outDir: root, mintUrl: mint, stateFile: ':memory:', ohttp: false, referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, ...channels } });
    servers.push(ks);
    return ks;
  }
  async function video(ks: Ks, price: number, commission?: { max: number }, mint = proxy.url): Promise<PackageResult> {
    const v = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [mint], creator: generateCreatorKeys(), outDir: root, pricePerSegment: price, title: 'review-dec' });
    if (commission) await writeFile(join(root, 'private', v.contentId, 'terms.json'), JSON.stringify({ commission }));
    return v;
  }
  const payerWith = async (sats: number, mint = proxy.url) => {
    const wallet = await ViewerWallet.open(mint);
    await wallet.topUp(sats);
    return ChannelPayer.load(wallet, memoryStore());
  };
  const owed = (ks: Ks, site: string) => fetch(`${ks.url}/referrals/${site}`).then(async (r) => ((await r.json()) as { owedMsat: number }).owedMsat);

  // ------------------------------------------------------------------ amounts (a)

  it("amounts (a): the key server's later sweep hides its part from the mint (it must not be readable from the viewer's own change sweep right after the close)", async () => {
    const ks = await keyServer(); // default sweepDelaySec: 10 min to 12 h
    const v = await video(ks, 1);
    const payer = await payerWith(40);
    for (let i = 0; i < 3; i++) {
      const url = `${ks.url}/content/${v.contentId}/key/${i}`;
      const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, new URL(url).pathname);
      assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
    proxy.swaps.length = 0;
    assert.equal((await payer.settle(undefined, { scope: 'v' })).closed, 1, 'settled: watched to the end');
    await sleep(500);
    const ksPart = ks.pendingSweeps()[0]!.amount;
    assert.equal(ks.pendingSweeps().length, 1, '(precondition) the key server has not swept: its part waits');
    // The mint's view: the close, then any swap within 5 s that spends only outputs of that close.
    const [close, ...later] = proxy.swaps;
    assert.ok(close, '(precondition) the close went to the mint');
    const tied = later.find((s) => s.t - close.t <= 5_000 && subMultiset(s.ins, close.outs));
    const inferred = tied ? sum(close.outs) - sum(tied.ins) : undefined;
    assert.notEqual(
      inferred,
      ksPart,
      `the mint ties a swap ${tied && tied.t - close.t} ms after the close (inputs ${tied?.ins.join(',')}, all outputs of the close ${close.outs.join(',')}) to it: ` +
        `the key server's part is the rest, ${inferred} sat, exactly the ${ksPart} sat its sweep waits 10 min to 12 h to hide`,
    );
  });

  // ------------------------------------------------------------------ S6

  it("S6: a give-away the key server could not close at once (mint briefly down) still earns the site its share when the key server closes it later", async () => {
    // Every channel is within the close margin: closeExpiringChannels closes it, as it would before expiry.
    const ks = await keyServer({ closeMarginSec: 7200 });
    const v = await video(ks, 10, { max: 10 });
    const site = pubkeyOf(newSk());
    const payer = await payerWith(120);
    const want = { capacity: 40, lifetime: 3600, ahead: 10, scope: 'v' };
    const url = `${ks.url}/content/${v.contentId}/key/0`;
    const p = await payer.pay(ks.url, 10, want, new URL(url).pathname);
    assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header, 'X-PPK-Referrer': site, 'X-PPK-Commission': '10' } })).status, 200);
    assert.equal(await owed(ks, site), 1000, '10% of the key sold');
    const id = payer.list()[0]!.channelId;
    // The tab closes: the give-away goes, two copies at once (web/give-away.ts). The mint refuses swaps for the moment.
    proxy.state.failSwaps = true;
    let statuses: number[];
    try {
      const [gurl, init] = payer.giveAwayRequest(id);
      statuses = await Promise.all([fetch(gurl, init), fetch(gurl, init)].map((r) => r.then((x) => x.status)));
    } finally {
      proxy.state.failSwaps = false;
    }
    const st = (await (await fetch(`${ks.url}/channel/${id}`)).json()) as { balance: number; closed: unknown };
    assert.deepEqual({ statuses: statuses.sort(), balance: st.balance, closed: st.closed }, { statuses: [503, 503], balance: 40, closed: null }, '(precondition) the payer gave the rest (40 signed), the close failed');
    // The page is gone; the given channel is not asked again before expiry. The key server closes it at the margin.
    await ks.closeExpiringChannels();
    const after = (await (await fetch(`${ks.url}/channel/${id}`)).json()) as { balance: number; closed: { balance: number } | null };
    assert.equal(after.closed?.balance, 40, '(precondition) closed at the 40 the payer gave');
    assert.equal((await owed(ks, site)) - 1000, 3000, "10% of the 30 sat the payer gave beyond the key sold (it is the payer's give-away, closed late)");
  });

  // ------------------------------------------------------------------ bare receivers

  /** A bare receiver selling items at 1 sat (as a key server sells keys), sweeping later, with an optional watchtower. */
  async function seller(o: { delay: [number, number]; tower?: { url: string; payFee: (fee: number) => Promise<string | undefined> } }) {
    const w = new Wallet(MINT, { unit: 'sat' });
    await w.loadMint();
    const db = new StateDb(join(root, `seller-${Math.random().toString(16).slice(2)}.db`));
    const stats = { channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintRedemptions: 0, rejected: 0 };
    const rcv = startChannelReceiver({
      wallet: w,
      mintUrl: MINT,
      unit: 'sat',
      privkey: newSecpKey().sk,
      stats,
      db,
      minLifetime: 1,
      checkMs: 3_600_000,
      checkOutputsMs: 3_600_000,
      sweepDelaySec: o.delay,
      ...(o.tower && { watchtower: { url: o.tower.url, accountSk: newSecpKey().sk, everyMs: 3_600_000, idleSec: 0, payFee: o.tower.payFee } }),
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
    const close = async () => {
      await rcv.stop();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      db.close();
    };
    return { url, rcv, close };
  }
  async function buyItems(url: string, n: number) {
    const payer = await payerWith(40, MINT);
    for (let i = 0; i < n; i++) {
      const p = await payer.pay(url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, `/item/${i}`);
      assert.equal((await fetch(`${url}/item/${i}`, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
    return { payer, id: payer.list()[0]!.channelId };
  }

  it('watchtower float retry: a channel waiting for float is not paid for at a stale fee (the tower raised it since): one watched channel costs one fee', async () => {
    const dir = join(root, 'tower-stale');
    let tower = await startWatchtower({ name: 'tower', dir, mintUrl: MINT, fee: 1, checkMs: 3_600_000 });
    const port = Number(new URL(tower.url).port);
    const fund = await ViewerWallet.open(MINT);
    await fund.topUp(20);
    let float = false;
    const paid: number[] = [];
    const payFee = async (fee: number) => {
      if (!float) return undefined;
      paid.push(fee);
      return (await fund.pay(fee)).token;
    };
    const s = await seller({ delay: [0, 0], tower: { url: tower.url, payFee } });
    try {
      await buyItems(s.url, 2);
      await s.rcv.uploadToTower(); // 402, fee 1, no float: waits for float
      const watching = async () => ((await (await fetch(`${tower.url}/tower/info`)).json()) as { watching: number }).watching;
      assert.equal(await watching(), 0, '(precondition) not watched: no float');
      // The tower's operator raises its fee (a restart with a new price), then float comes in.
      await tower.close();
      tower = await startWatchtower({ name: 'tower', dir, mintUrl: MINT, fee: 2, checkMs: 3_600_000, port });
      float = true;
      await s.rcv.uploadToTower();
      await s.rcv.uploadToTower();
      assert.equal(await watching(), 1, 'watched once float came in');
      assert.deepEqual(paid, [2], `one watched channel, one fee of 2: paid ${JSON.stringify(paid)} (the tower kept the stale 1 sat it refused)`);
    } finally {
      await s.close();
      await tower.close();
    }
  });

  it('watchtower float retry: float coming in while the tower is unreachable does not lose a fee (the token is made before the tower is reached)', async () => {
    const dir = join(root, 'tower-down');
    let tower = await startWatchtower({ name: 'tower', dir, mintUrl: MINT, fee: 1, checkMs: 3_600_000 });
    const port = Number(new URL(tower.url).port);
    const fund = await ViewerWallet.open(MINT);
    await fund.topUp(20);
    let float = false;
    const paid: number[] = [];
    const payFee = async (fee: number) => {
      if (!float) return undefined;
      paid.push(fee);
      return (await fund.pay(fee)).token;
    };
    const s = await seller({ delay: [0, 0], tower: { url: tower.url, payFee } });
    try {
      await buyItems(s.url, 2);
      await s.rcv.uploadToTower(); // 402, fee 1, no float: waits for float
      await tower.close(); // the tower is down for a while; float comes in meanwhile
      float = true;
      await s.rcv.uploadToTower();
      tower = await startWatchtower({ name: 'tower', dir, mintUrl: MINT, fee: 1, checkMs: 3_600_000, port });
      await s.rcv.uploadToTower();
      const watching = ((await (await fetch(`${tower.url}/tower/info`)).json()) as { watching: number }).watching;
      assert.equal(watching, 1, 'watched once the tower is back');
      assert.deepEqual(paid, [1], `one watched channel, one fee: paid ${JSON.stringify(paid)} (a token made for a tower that was down is lost)`);
    } finally {
      await s.close();
      await tower.close();
    }
  });

  it('closeAll ("close everything now, and sweep at once": shutting down for good) leaves no close unswept', async () => {
    const s = await seller({ delay: [3600, 3600] });
    try {
      const a = await buyItems(s.url, 3);
      await a.payer.settle(undefined, { scope: 'v' });
      assert.equal(s.rcv.pendingSweeps().length, 1, '(precondition) a close whose part waits an hour');
      await s.rcv.closeAll();
      assert.deepEqual(
        s.rcv.pendingSweeps().map((p) => p.amount),
        [],
        'after closeAll every part is in the wallet (not left in the db for a service shut down for good)',
      );
    } finally {
      await s.close();
    }
  });
});
