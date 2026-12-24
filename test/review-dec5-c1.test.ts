/**
 * Adversarial review, round 5: review C1's fix (1a06881, a give-away that
 * comes during a close's pre-check is carried out instead), and the
 * watchtower token's give-up (947974a). Each test asserts what should hold,
 * so it fails while its finding stands.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startChannelReceiver } from '../src/lib/channel-receiver.ts';
import { StateDb } from '../src/lib/state-db.ts';
import type { ChannelStatus } from '../src/lib/channel-wire.ts';
import type { SpilmanSender } from '../src/lib/spilman/sender.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { GiveAway, directPrepare } from '../src/web/give-away.ts';
import { memoryStore } from './linkability-model.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, cond: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(10);
  }
};

/** The mint behind a proxy: while `gate` is set, the next /v1/restore waits for it (the key server's pre-check). */
async function mintProxy() {
  const st = { gate: undefined as Promise<void> | undefined, restores: 0, swaps: 0 };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      if (req.url === '/v1/swap') st.swaps++;
      if (req.url === '/v1/restore') {
        st.restores++;
        const g = st.gate;
        st.gate = undefined; // only the pre-check running now
        await g;
      }
      try {
        const r = await fetch(MINT + (req.url ?? '/'), { method: req.method, headers: { 'Content-Type': 'application/json' }, body: req.method === 'POST' ? new Uint8Array(Buffer.concat(chunks)) : undefined });
        const out = Buffer.from(await r.arrayBuffer());
        res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(out);
      } catch {
        res.writeHead(502).end();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, st, close: () => (server.closeAllConnections(), new Promise<void>((r) => server.close(() => r()))) };
}

describe('review-dec5: a give-away during a close’s pre-check (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let mint: Awaited<ReturnType<typeof mintProxy>>;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-rd5-c1-'));
    mint = await mintProxy();
    ks = await startKeyServer({ outDir: root, mintUrl: mint.url, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    video = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [mint.url], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'rd5-c1' });
  });
  after(async () => {
    await ks?.close();
    await mint?.close();
    await rm(root, { recursive: true, force: true });
  });
  const status = async (id: string) => (await (await fetch(`${ks.url}/channel/${id}`)).json()) as ChannelStatus;
  const want = { capacity: 16, lifetime: 3600, scope: 'v' };

  /** The viewing is settled; once its close's pre-check is at the mint, the tab goes (the give-away is fired and answered or joined); then the pre-check goes on. */
  async function settleThenLeave(payer: ChannelPayer) {
    const id = payer.openIn('v')[0]!;
    const give = new GiveAway({ viewingChannels: () => payer.openIn('v').map((channelId) => ({ channelId, payer, left: payer.valueLeft(channelId) })) } as never, directPrepare);
    await give.arm();
    const restores = mint.st.restores;
    const swaps = mint.st.swaps;
    let open!: () => void;
    mint.st.gate = new Promise<void>((r) => (open = r));
    const settling = payer.settle(undefined, { scope: 'v' });
    await until('the close’s pre-check at the mint', () => mint.st.restores > restores);
    assert.equal(give.fire(), 1, '(precondition) the give-away went');
    await until('the give-away taken by the key server', async () => (await status(id)).balance === 16);
    open();
    await settling;
    await sleep(500);
    return { id, st: await status(id), swaps: mint.st.swaps - swaps, held: ks.pendingSweeps().find((c) => c.channelId === id)?.amount ?? 0 };
  }

  it('a channel opened but never paid from (its first key was refused): the give-away carried out in place of its close at 0 reaches the creator, as the fix says; it is not dropped', { timeout: 60_000 }, async () => {
    const wallet = await ViewerWallet.open(mint.url);
    await wallet.topUp(40);
    const payer = await ChannelPayer.load(wallet, memoryStore(), { sweepsBy: 'caller' });
    // The first key refused before its payment is taken (here: no such segment); the payer takes the payment back.
    const { res, opened } = await payer.buy(ks.url, `${ks.url}/content/${video.contentId}/key/99`, 1, want);
    assert.deepEqual([res.status, opened?.capacity], [404, 16], '(precondition) refused, on a channel just opened');
    const income = ks.stats.channelsClosed;
    const { st, swaps, held } = await settleThenLeave(payer);
    assert.deepEqual({ closed: ks.stats.channelsClosed - income, closedAt: st.closed?.balance, viewerOutputs: st.closed?.sender_signatures.length, swaps }, { closed: 1, closedAt: 16, viewerOutputs: 0, swaps: 1 }, '(precondition) closed once, at the whole capacity, nothing to the viewer');
    assert.ok(held >= 16, `the close paid all 16 sat to the creator's outputs, and the key server holds ${held} of them to sweep: doClose's "never used" branch throws execute's proofs away and marks the channel swept ("everything back to the payer")`);
  });

  it('a give-away whose own close is blocked (one of its outputs signed at the mint beforehand) does not cost the creator what was signed before it: the close at 15, just found clean, still goes', { timeout: 60_000 }, async () => {
    const wallet = await ViewerWallet.open(mint.url);
    await wallet.topUp(80);
    const payer = await ChannelPayer.load(wallet, memoryStore(), { sweepsBy: 'caller' });
    // 15 of the 16 signed (in one payment: how many keys it bought does not matter here).
    const { res } = await payer.buy(ks.url, `${ks.url}/content/${video.contentId}/key/0`, 15, want);
    assert.equal(res.status, 200);
    const id = payer.openIn('v')[0]!;
    const inner = payer as unknown as { channels: { channel_id: string }[]; sender: (c: unknown) => SpilmanSender };
    const ch = inner.sender(inner.channels.find((c) => c.channel_id === id)).channel;
    // The viewer has the mint sign the smallest output of the close at 16 that is not in the close at 15.
    const at15 = new Set(ch.commitmentOutputs(15).map((o) => o.B_));
    const target = ch.commitmentOutputs(16).filter((o) => !at15.has(o.B_)).sort((a, b) => a.amount - b.amount)[0]!;
    await wallet.sendToOutputs(target.amount, [ch.outputData(target)]);
    const blocked = ks.stats.channelsBlocked;
    const { st, held } = await settleThenLeave(payer);
    assert.deepEqual({ closedAt: st.closed?.balance, creatorHolds: held >= 15 }, { closedAt: 15, creatorHolds: true }, `the close at 15 passed its pre-check, then was replaced by a give-away that cannot be closed (cost to the viewer: ${target.amount} sat): blocked ${ks.stats.channelsBlocked - blocked}, the creator holds ${held}, and the viewer can refund the whole channel after expiry`);
  });
});

describe('review-dec5: the watchtower token’s give-up (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('a kept fee token whose take-back failed once, the key server then off for longer than the bound, is tried again before it is given up for lost', { timeout: 60_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'ppk-rd5-tower-'));
    const tower: Server = createServer(async (req, res) => {
      for await (const _ of req) void _;
      if (typeof req.headers['x-cashu'] !== 'string') return void res.writeHead(402, { 'Content-Type': 'application/json' }).end(JSON.stringify({ fee: 1 }));
      req.socket.destroy(); // no answer: the token is kept
    });
    await new Promise<void>((r) => tower.listen(0, '127.0.0.1', r));
    const towerUrl = `http://127.0.0.1:${(tower.address() as AddressInfo).port}`;
    const fund = await ViewerWallet.open(MINT);
    await fund.topUp(20);
    const sk = newSecpKey().sk;
    const w = new Wallet(MINT, { unit: 'sat' });
    await w.loadMint();
    const logs: string[] = [];
    const st = { mintAnswers: false, tries: 0, back: 0, token: '' };
    /** The receiver on its db, as started (and, later, restarted). */
    const start = (db: StateDb) =>
      startChannelReceiver({
        wallet: w, mintUrl: MINT, unit: 'sat', privkey: sk, db,
        stats: { channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintRedemptions: 0, rejected: 0 },
        minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, sweepDelaySec: [0, 0],
        watchtower: {
          url: towerUrl, accountSk: sk, everyMs: 3_600_000, idleSec: 0, takeBackGiveUpSec: 2, // for 7 days
          payFee: async (fee) => (st.token = (await fund.pay(fee)).token),
          takeBack: async (token) => {
            st.tries++;
            if (!st.mintAnswers) throw new Error('the mint does not answer (test)');
            st.back += await fund.receive(token);
          },
        },
        collect: async (proofs, privkey) => (await w.receive(proofs as never, { privkey })).reduce((t, p) => t + p.amount.toNumber(), 0),
        log: (l) => void logs.push(l),
      });
    let db = new StateDb(join(root, 'r.db'));
    let rcv = start(db);
    const shop = createServer(async (req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const send = (s: number, b: string | Uint8Array, h: Record<string, string> = {}) => void (res.writeHead(s, h), res.end(b));
      if (path.startsWith('/channel/') && (await rcv.route(req, path, send))) return;
      const paid = await rcv.pay(String(req.headers['x-ppk-channel']), path, 'a', 1);
      send(paid.error === undefined ? 200 : 400, paid.error ?? 'ok');
    });
    await new Promise<void>((r) => shop.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(40);
      const payer = await ChannelPayer.load(wallet, memoryStore(), { changeDelaySec: [0, 0] });
      assert.equal((await payer.buy(url, `${url}/item/a`, 1, { capacity: 16, lifetime: 3600, scope: 'v' })).res.status, 200);
      await rcv.uploadToTower();
      await payer.settle(undefined, { scope: 'v' });
      await rcv.uploadToTower(); // the first take-back: the mint does not answer just then
      assert.equal(st.tries, 1, '(precondition) one failed take-back');
      // The service goes off, and comes back after the bound, the mint answering.
      await rcv.stop();
      db.close();
      await sleep(3_100);
      st.mintAnswers = true;
      db = new StateDb(join(root, 'r.db'));
      rcv = start(db);
      await rcv.uploadToTower();
      await rcv.uploadToTower();
      const proofs = w.decodeToken(st.token).proofs;
      const states = (await w.checkProofsStates(proofs)).map((x) => x.state);
      assert.deepEqual({ triedAgain: st.tries > 1, states: [...new Set(states)] }, { triedAgain: true, states: ['SPENT'] }, `after one failed try and a pause the token was dropped untried, still ${states.join(',')} at a mint that answers: ${logs.filter((l) => /given up/.test(l)).join('; ')}`);
    } finally {
      await rcv.stop();
      db.close();
      for (const s of [shop, tower]) (s.closeAllConnections(), await new Promise<void>((r) => s.close(() => r())));
      await rm(root, { recursive: true, force: true });
    }
  });
});
