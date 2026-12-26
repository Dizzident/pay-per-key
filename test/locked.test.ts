import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { P2PKBuilder, getEncodedToken, type Proof } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { play } from '../src/lib/player.ts';
import { newSecpKey, prepayLocked } from '../src/lib/locked.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('fee-amortised locked payments (needs a local test mint)', { skip: mintUp ? false : `no mint at ${MINT}` }, () => {
  let out: string;
  let pkg: PackageResult;
  let wallet: ViewerWallet;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let seederUrl = '';
  let closeSeeder: () => Promise<void>;
  const creatorLock = newSecpKey();
  const keyUrl = (i = 0) => `${ks.url}/content/${pkg.contentId}/key/${i}`;
  const now = () => Math.floor(Date.now() / 1000);

  /** Lock `count` 1-sat proofs with an arbitrary lock, bypassing prepayLocked's sane defaults. */
  const lockWith = (lock: ReturnType<P2PKBuilder['toOptions']>, count = 1) =>
    wallet.lockOut(count, lock, Array.from({ length: count }, () => 1));
  const token = (proofs: Proof[]) => getEncodedToken({ mint: MINT, unit: 'sat', proofs });
  const buy = (t: string, i = 0) => fetch(keyUrl(i), { headers: { 'X-Cashu': t } });

  before(async () => {
    out = await mkdtemp(join(tmpdir(), 'ppk-locked-'));
    ks = await startKeyServer({ outDir: out, mintUrl: MINT, locked: { privkey: creatorLock.sk, batchSize: 1000, minLockSeconds: 600 } });
    pkg = await packageContent({
      generateSeconds: 12, segmentSeconds: 4, title: 'locked', pricePerSegment: 1, unit: 'sat',
      keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: out,
    });
    const seeder = await startSeeder({ roots: { '/content': join(out, 'public') } });
    seederUrl = seeder.url;
    closeSeeder = seeder.close;
    wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(64);
  });

  after(async () => {
    await closeSeeder();
    await ks.close();
    await rm(out, { recursive: true, force: true });
  });

  it('advertises the creator lock in the 402 payment request', async () => {
    const { decodePaymentRequest } = await import('@cashu/cashu-ts');
    const pr = decodePaymentRequest((await fetch(keyUrl())).headers.get('X-Cashu')!);
    assert.deepEqual({ kind: pr.nut10?.kind, data: pr.nut10?.data }, { kind: 'P2PK', data: creatorLock.pk });
  });

  it('plays a whole clip with no per-segment mint calls, then redeems in one batch', async () => {
    const prepaid = await prepayLocked(wallet, { creatorPubkey: creatorLock.pk, count: 3, price: 1, lockSeconds: 3600 });
    const redemptionsBefore = ks.stats.mintRedemptions;
    const r = await play({ manifestUrl: `${seederUrl}/content/${pkg.contentId}/manifest.json`, wallet, budget: 10, prepaid });
    assert.equal(r.played, 3);
    assert.equal(prepaid.proofs.length, 0);
    assert.equal(ks.stats.mintRedemptions, redemptionsBefore, 'no mint calls while playing');
    assert.equal(ks.stats.pendingLocked, 3);
    const earnedBefore = ks.stats.earned;
    await ks.flush();
    assert.equal(ks.stats.mintRedemptions, redemptionsBefore + 1, 'one batch swap');
    assert.ok(ks.stats.earned - earnedBefore >= 2, 'creator redeemed the batch (minus at most the mint fee)');
  });

  it('rejects a locked proof presented twice', async () => {
    const long = () => new P2PKBuilder().addLockPubkey(creatorLock.pk).lockUntil(now() + 7200).addRefundPubkey(newSecpKey().pk).toOptions();
    const t = token(await lockWith(long()));
    assert.equal((await buy(t, 0)).status, 200);
    const replay = await buy(t, 1);
    assert.equal(replay.status, 400);
    assert.match(await replay.text(), /already presented/);
    // The same proof listed twice in one payment counts once: a 1-sat proof twice does not pay a 2-sat key, nor two keys.
    const [p] = await lockWith(long());
    const twice = await buy(token([p!, p!]), 2);
    assert.equal(twice.status, 400);
    assert.match(await twice.text(), /already presented/);
  });

  it('rejects a lock with no refund locktime (its used-secret record could not expire safely)', async () => {
    const res = await buy(token(await lockWith(new P2PKBuilder().addLockPubkey(creatorLock.pk).toOptions())));
    assert.equal(res.status, 400);
    assert.match(await res.text(), /no refund locktime/);
  });

  it('rejects a proof locked to someone else', async () => {
    const res = await buy(token(await lockWith(new P2PKBuilder().addLockPubkey(newSecpKey().pk).lockUntil(now() + 7200).addRefundPubkey(newSecpKey().pk).toOptions())));
    assert.equal(res.status, 400);
    assert.match(await res.text(), /not locked to this creator/);
  });

  it('rejects a lock that another key could also spend', async () => {
    const res = await buy(token(await lockWith(new P2PKBuilder().addLockPubkey([creatorLock.pk, newSecpKey().pk]).lockUntil(now() + 7200).addRefundPubkey(newSecpKey().pk).toOptions())));
    assert.equal(res.status, 400);
    assert.match(await res.text(), /other spenders/);
  });

  it('rejects a refund locktime that would let the viewer claw back before batch redemption', async () => {
    const lock = new P2PKBuilder().addLockPubkey(creatorLock.pk).lockUntil(now() + 60).addRefundPubkey(newSecpKey().pk).toOptions();
    const res = await buy(token(await lockWith(lock)));
    assert.equal(res.status, 400);
    assert.match(await res.text(), /locktime too soon/);
  });

  it('rejects forged or unproven proofs (DLEQ required offline)', async () => {
    const [a, b] = await lockWith(new P2PKBuilder().addLockPubkey(creatorLock.pk).lockUntil(now() + 7200).addRefundPubkey(newSecpKey().pk).toOptions(), 2);
    const forged = { ...a!, C: b!.C }; // signature belongs to a different secret
    const r1 = await buy(token([forged]));
    assert.equal(r1.status, 400);
    assert.match(await r1.text(), /DLEQ/);
    const { dleq: _dleq, ...noDleq } = b!;
    const r2 = await buy(token([noDleq as Proof]));
    assert.equal(r2.status, 400);
    assert.match(await r2.text(), /DLEQ/);
  });
});
