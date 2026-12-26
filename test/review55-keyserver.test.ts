/**
 * Review 55: the key server's purse (src/lib/keyserver.ts, src/lib/mint-purse.ts,
 * src/lib/locked.ts, src/lib/channel-receiver.ts). Needs a test mint: PPK_MINT
 * (default http://127.0.0.1:3338). Each test fails on the current code for
 * the reason in its name, after checking its preconditions.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { P2PKBuilder, getEncodedToken } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey, prepayLocked } from '../src/lib/locked.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const listen = (s: Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`)));
const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));
const now = () => Math.floor(Date.now() / 1000);

let out: string;
let pkg: PackageResult;
let viewer: ViewerWallet;
const keyUrl = (ks: { url: string }, i: number) => `${ks.url}/content/${pkg.contentId}/key/${i}`;

before(async () => {
  out = await mkdtemp(join(tmpdir(), 'ppk-review55-ks-'));
  pkg = await packageContent({ generateSeconds: 16, segmentSeconds: 4, title: 'review55', pricePerSegment: 1, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: out });
  viewer = await ViewerWallet.open(MINT);
  await viewer.topUp(200);
});
after(async () => {
  await rm(out, { recursive: true, force: true });
});

test('review55 W1: a watchtower that takes its fee and then answers 500 is paid again every round, at whatever fee it names, from the creator’s purse', { timeout: 60_000 }, async () => {
  // The tower: asks a fee of its choosing; with a token, receives it, then says it failed.
  const towerWallet = await ViewerWallet.open(MINT);
  let paid = 0;
  const tower = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const token = req.headers['x-cashu'];
      if (typeof token !== 'string') return void res.writeHead(402, { 'Content-Type': 'application/json' }).end(JSON.stringify({ fee: 20 }));
      towerWallet.receive(token).then(
        () => (paid++, res.writeHead(500).end('busy, try again')),
        () => res.writeHead(400).end('bad token'),
      );
    });
  });
  const towerUrl = await listen(tower);
  const creator = newSecpKey();
  const ks = await startKeyServer({
    outDir: out, mintUrl: MINT, stateFile: ':memory:',
    channels: { privkey: creator.sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, watchtower: { url: towerUrl, accountSk: newSecpKey().sk, everyMs: 3_600_000, idleSec: 0 } },
  });
  try {
    // Float in the purse: a key bought with a plain token.
    const { token } = await viewer.pay(60);
    assert.equal((await fetch(keyUrl(ks, 3), { headers: { 'X-Cashu': token } })).status, 200);
    const purse0 = ks.purse();
    // One key over a channel, which is then idle: handed to the tower.
    const payer = await ChannelPayer.load(viewer, undefined, { changeDelaySec: [0, 0] });
    assert.equal((await payer.buy(ks.url, keyUrl(ks, 0), 1, { capacity: 4, lifetime: 3600 })).res.status, 200);
    await ks.uploadToTower();
    assert.equal(paid, 1, 'control: the tower’s fee is paid from the purse');
    await ks.uploadToTower();
    await ks.uploadToTower();
    assert.ok(paid <= 1, `one channel, one fee; yet the tower was paid ${paid} times (the purse went from ${purse0} to ${ks.purse()} sat), and is paid again every round (30 s by default) for each idle channel`);
  } finally {
    await ks.close();
    await close(tower);
  }
});

test('review55 K1: a locked proof with SIG_ALL buys nothing, and holds up no other payment', { timeout: 60_000 }, async () => {
  const lockKey = newSecpKey();
  const logs: string[] = [];
  const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', log: (m) => void logs.push(m), locked: { privkey: lockKey.sk, batchSize: 1000, minLockSeconds: 2 } });
  try {
    // The stranger's first payment: locked to the creator as the 402 asks, but SIG_ALL.
    const sigAll = new P2PKBuilder().addLockPubkey(lockKey.pk).lockUntil(now() + 3600).addRefundPubkey(newSecpKey().pk).sigAll().toOptions();
    const odd = getEncodedToken({ mint: MINT, unit: 'sat', proofs: await viewer.lockOut(1, sigAll, [1]) });
    assert.equal((await fetch(keyUrl(ks, 0), { headers: { 'X-Cashu': odd } })).status, 400, 'no key is sold for it');
    // Its next payment: an ordinary locked proof, with a refund key of its own (locktime: the minimum, 2 s in this test, 600 s by default).
    const refund = newSecpKey();
    const plain = new P2PKBuilder().addLockPubkey(lockKey.pk).lockUntil(now() + 3).addRefundPubkey(refund.pk).toOptions();
    const own = getEncodedToken({ mint: MINT, unit: 'sat', proofs: await viewer.lockOut(4, plain, [4]) });
    assert.equal((await fetch(keyUrl(ks, 1), { headers: { 'X-Cashu': own } })).status, 200, 'a second key is sold');
    // An honest viewer's prepaid payment, as the app makes it.
    const prepaid = await prepayLocked(viewer, { creatorPubkey: lockKey.pk, count: 1, price: 1, lockSeconds: 3600 });
    assert.equal((await fetch(keyUrl(ks, 2), { headers: { 'X-Cashu': getEncodedToken({ mint: MINT, unit: 'sat', proofs: prepaid.proofs }) } })).status, 200);
    assert.equal(ks.stats.pendingLocked, 2);
    await ks.flush();
    await ks.flush();
    const stuck = ks.stats.pendingLocked;
    // After its locktime, the stranger takes its second payment back: the key server never redeemed it.
    await new Promise((r) => setTimeout(r, 5_000));
    const back = await (await ViewerWallet.open(MINT)).receive(own, refund.sk).then((n) => `taken back by its sender (+${n} sat): a free key`, (e: Error) => `not taken back: ${e.message}`);
    assert.equal(stuck, 0, `the key server should redeem its locked payments; after two flushes ${stuck} are still queued (the honest one too; the key server says: ${logs.filter((l) => /batch/.test(l)).at(-1)}), and the stranger's 4 sat payment was ${back}`);
  } finally {
    await ks.close();
  }
});

test('review55 K2: a locked batch whose swap answer is lost is recovered, whatever is sold before the restart', { timeout: 90_000 }, async () => {
  const lockKey = newSecpKey();
  const dir = await mkdtemp(join(tmpdir(), 'ppk-review55-k2-'));
  const logs: string[] = [];
  // loseAnswerOnce: the next swap goes through at the mint, and its answer is lost (as on a timeout or a reset connection).
  const start = (lostAnswer: boolean) =>
    startKeyServer({ outDir: out, mintUrl: MINT, stateFile: join(dir, 'state.db'), loseAnswerOnce: lostAnswer, log: (m) => void logs.push(m), locked: { privkey: lockKey.sk, batchSize: 1000, minLockSeconds: 600 } });
  const sellLocked = async (ks: { url: string }, from: number) => {
    const prepaid = await prepayLocked(viewer, { creatorPubkey: lockKey.pk, count: 4, price: 1, lockSeconds: 3600 });
    for (let i = 0; i < 4; i++) assert.equal((await fetch(keyUrl(ks, (from + i) % 4), { headers: { 'X-Cashu': getEncodedToken({ mint: MINT, unit: 'sat', proofs: [prepaid.proofs[i]!] }) } })).status, 200);
  };
  let ks = await start(true);
  try {
    // Control: the answer is lost, and the key server restarts before anything else: the batch is recovered from the mint.
    await sellLocked(ks, 0);
    await ks.flush();
    assert.equal(ks.stats.pendingLocked, 0, 'the batch left the queue (the mint says its proofs are spent)');
    await ks.close();
    ks = await start(true);
    const recovered = ks.purse();
    assert.ok(recovered >= 3, `control: the batch is recovered (+${recovered})`);
    // The same, but one ordinary sale (an online token) comes before the restart.
    await sellLocked(ks, 4);
    await ks.flush();
    assert.equal(ks.stats.pendingLocked, 0);
    const { token } = await viewer.pay(8);
    assert.equal((await fetch(keyUrl(ks, 3), { headers: { "X-Cashu": token } })).status, 200);
    await ks.close();
    ks = await start(false);
    const got = ks.purse() - recovered - 7; // (the sale: 8 sat less the mint's fee)
    assert.ok(got >= 3, `the lost batch should be recovered as in the control (+${recovered}); after one other sale it is not (+${got}): its 4 sat are gone (${logs.filter((l) => /batch|recovered/.test(l)).slice(-2).join(' | ')})`);
  } finally {
    await ks.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test('review55 K3: after packaging (the README flow), the key server’s state db, which holds its purse and wallet seed, is readable by every local user', { timeout: 30_000 }, async () => {
  const { stat } = await import('node:fs/promises');
  // `out` was packaged in before(): packageContent made out/private (with the default mode). The key server keeps its state there by default.
  const ks = await startKeyServer({ outDir: out, mintUrl: MINT, locked: { privkey: newSecpKey().sk } });
  try {
    const db = (await stat(join(out, 'private', 'state.db'))).mode & 0o777;
    const dir = (await stat(join(out, 'private'))).mode & 0o777;
    assert.equal(db & 0o077, 0, `docs/SECURITY_REVIEW.md 2.3: "The state directory is created with mode 0700"; yet private/ is ${dir.toString(8)} and state.db is ${db.toString(8)} (umask ${process.umask().toString(8)})`);
  } finally {
    await ks.close();
  }
});
