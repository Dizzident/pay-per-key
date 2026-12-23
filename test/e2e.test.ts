import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { canonicalJson } from '../src/lib/canonical.ts';
import { generateCreatorKeys, signManifest } from '../src/lib/crypto.ts';
import { verifyManifest, type SignedManifest } from '../src/lib/manifest.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { play } from '../src/lib/player.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('canonical JSON and manifests (offline)', () => {
  it('covers nested fields, unlike a JSON.stringify replacer array', () => {
    const a = { b: 1, a: { scopes: ['read'], id: 'x' } };
    const b = { b: 1, a: { scopes: ['admin'], id: 'x' } };
    assert.notEqual(canonicalJson(a), canonicalJson(b));
    assert.equal(canonicalJson({ z: 1, a: [2, { y: 1, x: 2 }] }), '{"a":[2,{"x":2,"y":1}],"z":1}');
    // The bug this guards against:
    assert.equal(JSON.stringify(a, Object.keys(a).sort()), JSON.stringify(b, Object.keys(b).sort()));
  });

  it('rejects a manifest whose price, key server or segment hash was altered', () => {
    const creator = generateCreatorKeys();
    const base = {
      version: 1 as const, contentId: '', title: 't', creator: creator.publicKey, keyServer: 'http://k', unit: 'sat',
      mints: ['http://m'], createdAt: '2026-01-01T00:00:00Z',
      segments: [{ index: 0, uri: 'seg000.ts', duration: 4, iv: '00', cipherSha256: 'aa', plainSha256: 'bb', price: 1 }],
    };
    const signed = signManifest(base, creator.privateKeyPem);
    assert.equal(verifyManifest(signed).ok, false, 'contentId must match');
    for (const mutate of [
      (m: SignedManifest['manifest']) => { m.segments[0]!.price = 0; },
      (m: SignedManifest['manifest']) => { m.keyServer = 'http://evil'; },
      (m: SignedManifest['manifest']) => { m.segments[0]!.plainSha256 = 'cc'; },
    ]) {
      const copy = structuredClone(signed);
      mutate(copy.manifest);
      const r = verifyManifest(copy);
      assert.equal(r.ok, false);
    }
    const other = generateCreatorKeys();
    assert.equal(verifyManifest(signed, other.publicKey).ok, false, 'pinned creator');
  });
});

describe('pay-per-key end to end (needs a local test mint)', { skip: mintUp ? false : `no mint at ${MINT}` }, () => {
  let out: string;
  let pkg: PackageResult;
  let pricey: PackageResult;
  let wallet: ViewerWallet;
  const closers: Array<() => Promise<void>> = [];
  let keyServerUrl = '';
  let seederUrl = '';
  let stats: { keysSold: number; earned: number; rejected: number };

  before(async () => {
    out = await mkdtemp(join(tmpdir(), 'ppk-test-'));
    // Reserve the key server first so its URL can go into the signed manifests.
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT });
    keyServerUrl = ks.url;
    stats = ks.stats;
    closers.push(ks.close);
    const creator = generateCreatorKeys();
    const common = { segmentSeconds: 4, unit: 'sat', keyServer: keyServerUrl, mints: [MINT], creator, outDir: out };
    pkg = await packageContent({ ...common, generateSeconds: 12, title: 'clip', pricePerSegment: 1 });
    pricey = await packageContent({ ...common, generateSeconds: 4, title: 'pricey', pricePerSegment: 3 });
    const seeder = await startSeeder({ roots: { '/content': join(out, 'public') } });
    seederUrl = seeder.url;
    closers.push(seeder.close);
    wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(64);
  });

  after(async () => {
    for (const c of closers) await c();
    await rm(out, { recursive: true, force: true });
  });

  it('buys every key anonymously and produces a playable stream', async () => {
    const outFile = join(out, 'watched.ts');
    const r = await play({ manifestUrl: `${seederUrl}/content/${pkg.contentId}/manifest.json`, wallet, budget: 10, outFile });
    assert.equal(r.stopped, undefined);
    assert.equal(r.played, 3);
    assert.equal(r.spent, 3);
    assert.ok(r.cost >= r.spent, 'fees are on top of the price');
    const { stdout } = await promisify(execFile)('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', outFile]);
    assert.ok(Math.abs(parseFloat(stdout) - 12) < 0.5, `duration ${stdout}`);
  });

  it('answers 402 with a NUT-18 request and rejects a replayed token', async () => {
    const url = `${keyServerUrl}/content/${pkg.contentId}/key/0`;
    const first = await fetch(url);
    assert.equal(first.status, 402);
    assert.match(first.headers.get('X-Cashu') ?? '', /^creqA/);
    const { token } = await wallet.pay(1);
    assert.equal((await fetch(url, { headers: { 'X-Cashu': token } })).status, 200);
    const replay = await fetch(url, { headers: { 'X-Cashu': token } });
    assert.equal(replay.status, 400, 'double spend must fail');
  });

  it('rejects an underpayment and lets the viewer reclaim the token', async () => {
    const before = wallet.balance;
    const { token, refund } = await wallet.pay(1);
    const res = await fetch(`${keyServerUrl}/content/${pricey.contentId}/key/0`, { headers: { 'X-Cashu': token } });
    assert.equal(res.status, 400);
    assert.equal(await refund(), true);
    assert.ok(before - wallet.balance <= 3, 'only mint fees are lost');
  });

  it('stops after one bad key when the key server cheats', async () => {
    // A dishonest creator: valid signed manifest, but their key server sells wrong keys from segment 1.
    // Its own state db: one key server per state db (the first one holds out/private/state.db).
    const cheat = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', cheatFromSegment: 1 });
    closers.push(cheat.close);
    const creator = generateCreatorKeys();
    const cheatPkg = await packageContent({
      segmentSeconds: 4, unit: 'sat', keyServer: cheat.url, mints: [MINT], creator, outDir: out,
      generateSeconds: 12, title: 'cheat', pricePerSegment: 1,
    });
    const r2 = await play({ manifestUrl: `${seederUrl}/content/${cheatPkg.contentId}/manifest.json`, wallet, budget: 10 });
    assert.equal(r2.played, 1);
    assert.equal(r2.spent, 2, 'paid for the good key and exactly one bad key');
    assert.match(r2.stopped ?? '', /wrong key/);
  });

  it('refuses to pay when a mirror serves tampered ciphertext', async () => {
    const bad = join(out, 'public-bad');
    await cp(join(out, 'public'), bad, { recursive: true });
    await writeFile(join(bad, pkg.contentId, 'seg000.ts'), Buffer.from('not the real segment'));
    const mirror = await startSeeder({ roots: { '/content': bad } });
    closers.push(mirror.close);
    const before = wallet.balance;
    const r = await play({ manifestUrl: `${mirror.url}/content/${pkg.contentId}/manifest.json`, wallet, budget: 10 });
    assert.equal(r.played, 0);
    assert.match(r.stopped ?? '', /tampered/);
    assert.equal(wallet.balance, before, 'nothing paid');
  });

  it('enforces the viewer budget', async () => {
    const r = await play({ manifestUrl: `${seederUrl}/content/${pkg.contentId}/manifest.json`, wallet, budget: 2 });
    assert.equal(r.played, 2);
    assert.match(r.stopped ?? '', /budget/);
  });

  it('key server tallies sales and rejections', () => {
    assert.ok(stats.keysSold >= 4);
    assert.ok(stats.rejected >= 2);
  });
});
