/**
 * A service shutting down (close()) while work is in flight finishes that
 * work, or refuses it, before its state db closes: never a write to a closed
 * db, never money that reached the mint but not the db. Found as a flake in
 * test/linkability.test.ts ("database is not open", an unhandled rejection
 * after the key servers closed): the locked-proof flush its timer started
 * was still at the mint when close() ran, and close()'s own flush found the
 * queue already taken and returned at once.
 *
 * Each test holds one of the service's calls to the mint until close() has
 * begun, then lets it through. Needs the test mint.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { P2PKBuilder, getEncodedToken } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { startWatchtower, signTowerUpload, towerAccount } from '../src/tube/watchtower.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Unhandled rejections while a test runs (the flake's symptom). */
const rejections: string[] = [];
process.on('unhandledRejection', (e) => void rejections.push((e as Error)?.stack ?? String(e)));

/**
 * Hold the next request to the mint whose path ends with `path` (made by
 * anything in this process): `atMint` resolves when it is sent, and it goes
 * on to the mint once `release()` is called.
 */
function holdMint(path: string) {
  const native = globalThis.fetch;
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const atMint = new Promise<void>((r) => (reached = r));
  let held = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!held && url.startsWith(MINT) && url.endsWith(path)) {
      held = true;
      reached();
      await released;
    }
    return native(input, init);
  }) as typeof fetch;
  return { atMint, release, restore: () => void (globalThis.fetch = native) };
}

/** Whether `p` settles within `ms`. */
const settlesWithin = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true, () => true), sleep(ms).then(() => false)]);

describe('shutting down with work in flight (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let video: PackageResult;
  const creator = newSecpKey();
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-shutdown-'));
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: 'http://127.0.0.1:9', mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'shutdown' });
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const keyUrl = (ks: { url: string }, i: number) => `${ks.url}/content/${video.contentId}/key/${i}`;
  const start = (stateFile: string, more: Partial<Parameters<typeof startKeyServer>[0]> = {}) =>
    startKeyServer({ outDir: root, mintUrl: MINT, stateFile, ohttp: false, referralEpochSec: 0, locked: { privkey: creator.sk, minLockSeconds: 600 }, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, sweepDelaySec: [0, 0] }, ...more }); // swept at the close (a pending sweep kept across a restart: channel-decisions.test.ts)

  it('close() waits for the locked-proof flush its timer started; the redeemed proofs are in the purse, and nothing rejects', async () => {
    rejections.length = 0;
    const file = join(root, 'flush', 'state.db');
    const ks = await start(file, { locked: { privkey: creator.sk, minLockSeconds: 600, flushMs: 150 } });
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(20);
    const lock = new P2PKBuilder().addLockPubkey(creator.pk).lockUntil(Math.floor(Date.now() / 1000) + 7200).addRefundPubkey(newSecpKey().pk).toOptions();
    const token = getEncodedToken({ mint: MINT, unit: 'sat', proofs: await wallet.lockOut(4, lock, [4]) });
    const mint = holdMint('/v1/swap');
    let closing: Promise<void> | undefined;
    try {
      assert.equal((await fetch(keyUrl(ks, 0), { headers: { 'X-Cashu': token } })).status, 200);
      assert.equal(ks.stats.pendingLocked, 1, 'queued, to redeem in a batch');
      await mint.atMint; // the timer's flush: its swap is at the mint
      closing = ks.close();
      assert.equal(await settlesWithin(closing, 300), false, 'close() waits for it');
    } finally {
      mint.release();
      mint.restore();
    }
    await closing;
    assert.equal(ks.purse(), 4 - 1, 'the 4 sat redeemed (less the mint fee), in the purse when close() returns');
    await sleep(100);
    assert.deepEqual(rejections, [], 'no write to the closed db');
    const again = await start(file);
    try {
      assert.equal(again.purse(), 3, 'and on disk');
      assert.equal(again.stats.pendingLocked, 0, 'nothing left queued');
    } finally {
      await again.close();
    }
  });

  it('close() waits for a channel close in flight whose client has gone (a give-away copy, say); the close is recorded and its money in the purse', async () => {
    rejections.length = 0;
    const file = join(root, 'close', 'state.db');
    const ks = await start(file);
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(40);
    const payer = await ChannelPayer.load(wallet);
    const { res } = await payer.buy(ks.url, keyUrl(ks, 0), 1, { capacity: 16, lifetime: 3600 });
    assert.equal(res.status, 200);
    const id = payer.list()[0]!.channelId;
    const [url, init] = payer.giveAwayRequest(id);
    const mint = holdMint('/v1/swap');
    const gone = new AbortController();
    let closing: Promise<void> | undefined;
    try {
      const sent = fetch(url, { ...init, signal: gone.signal }).catch(() => undefined);
      await mint.atMint; // the close's swap is at the mint
      gone.abort(); // the page that sent it is gone: its connection closes
      await sent;
      closing = ks.close();
      assert.equal(await settlesWithin(closing, 300), false, 'close() waits for it');
    } finally {
      mint.release();
      mint.restore();
    }
    await closing;
    await sleep(100);
    assert.deepEqual(rejections, []);
    const again = await start(file);
    try {
      const st = (await (await fetch(`${again.url}/channel/${id}`)).json()) as { closed: { balance: number } | null };
      assert.equal(st.closed?.balance, 16, 'closed at the whole capacity (the give-away), on record');
      assert.ok(again.purse() >= 13, `its 16 sat, less fees, in the purse: ${again.purse()}`);
    } finally {
      await again.close();
    }
  });

  it('a request that comes once close() has begun is refused, not half done', async () => {
    const ks = await start(':memory:');
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(40);
    const payer = await ChannelPayer.load(wallet);
    assert.equal((await payer.buy(ks.url, keyUrl(ks, 0), 1, { capacity: 16, lifetime: 3600 })).res.status, 200);
    const id = payer.list()[0]!.channelId;
    const [url, init] = payer.giveAwayRequest(id);
    const mint = holdMint('/v1/swap');
    let closing: Promise<void> | undefined;
    let late: Response | undefined;
    try {
      // A first close holds the key server in close() (its swap at the mint)…
      const first = fetch(url, init);
      await mint.atMint;
      closing = ks.close();
      // …and a second copy comes on a connection already open (keep-alive) or a new one.
      late = await fetch(url, init).catch(() => undefined);
      mint.release();
      assert.equal((await first).status, 200, 'the first, in flight, finishes');
    } finally {
      mint.release();
      mint.restore();
    }
    await closing;
    assert.ok(!late || late.status === 503, `the late one is refused (or cannot connect): ${late?.status}`);
  });

  it('the watchtower: close() waits for a submission its timer started, and nothing rejects', async () => {
    rejections.length = 0;
    const tower = await startWatchtower({ name: 't', dir: join(root, 'tower'), mintUrl: MINT, fee: 0, checkMs: 100 });
    const sk = newSecpKey().sk;
    const id = 'c'.repeat(64);
    const now = Math.floor(Date.now() / 1000);
    const upload = signTowerUpload(sk, id, { balance: 1, closeBy: now, swap: { inputs: [{ id: '00', amount: 1, secret: 'x', C: '02' }], outputs: [{ id: '00', amount: 1, B_: '02' }] } });
    assert.equal((await fetch(`${tower.url}/tower/${towerAccount(sk)}/${id}`, { method: 'POST', body: JSON.stringify(upload) })).status, 200);
    const mint = holdMint('/v1/swap');
    let closing: Promise<void> | undefined;
    try {
      await mint.atMint; // its timer submits the close (the mint will refuse this one)
      closing = tower.close();
      assert.equal(await settlesWithin(closing, 300), false, 'close() waits for it');
    } finally {
      mint.release();
      mint.restore();
    }
    await closing;
    await sleep(100);
    assert.deepEqual(rejections, []);
  });
});
