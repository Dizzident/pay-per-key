/**
 * Many viewers paying one seeder with tokens at once (src/tube/seeder.ts
 * takeToken): tokens waiting for the mint are redeemed together, in one swap,
 * instead of one swap each in turn. One bad token among them costs the others
 * nothing.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { RelayPool } from '../src/tube/nostr.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { blobHost } from './lib/blobs.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('a seeder paid by many tokens at once (needs the test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  let blobs: Awaited<ReturnType<typeof blobHost>>;
  let seeder: Awaited<ReturnType<typeof startSeeder>>;
  let video: PackageResult;
  let wallet: ViewerWallet;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-batch-'));
    video = await packageContent({ generateSeconds: 4, segmentSeconds: 4, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'batch' });
    blobs = await blobHost([video]);
    seeder = await startSeeder({ mintUrl: MINT, price: 1, relays: new RelayPool([]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000, name: 'S', dir: join(root, 's'), nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, ohttp: false });
    await seeder.seed(blobs.manifestSha(video), [blobs.url]);
    for (let i = 0; i < 100 && seeder.stats.fetched !== 1; i++) await new Promise((r) => setTimeout(r, 100));
    wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(200);
  });
  after(async () => {
    await seeder?.close();
    await blobs?.close();
    await rm(root, { recursive: true, force: true });
  });
  const send = (token: string) => fetch(`${seeder.url}/${video.signed.manifest.segments[0]!.cipherSha256}`, { headers: { 'X-Cashu': token } }).then(async (r) => ({ status: r.status, bytes: (await r.arrayBuffer()).byteLength }));
  const tokens = async (n: number) => {
    const out: string[] = [];
    for (let i = 0; i < n; i++) out.push((await wallet.pay(1)).token);
    return out;
  };

  it('24 tokens at once take a few mint swaps, not 24, and each buys its segment', { timeout: 120_000 }, async () => {
    const t = await tokens(24);
    const at = { swaps: seeder.stats.mintRedemptions, sold: seeder.stats.segmentsSold, tokens: seeder.stats.tokenPayments, held: seeder.balance, earned: seeder.stats.earned };
    const got = await Promise.all(t.map(send));
    assert.ok(got.every((r) => r.status === 200 && r.bytes > 1000), JSON.stringify(got.map((r) => r.status)));
    assert.equal(seeder.stats.segmentsSold - at.sold, 24);
    assert.equal(seeder.stats.tokenPayments - at.tokens, 24);
    assert.ok(seeder.balance - at.held >= 24, `the seeder holds what it charged: ${seeder.balance - at.held} for 24`);
    assert.equal(seeder.stats.earned - at.earned, seeder.balance - at.held);
    const swaps = seeder.stats.mintRedemptions - at.swaps;
    assert.ok(swaps <= 6, `${swaps} mint swaps for 24 tokens`);
  });

  it('among them, a spent token and one sent twice at once: the first is refused, the other sold once', { timeout: 120_000 }, async () => {
    const [spent, twice, ...good] = await tokens(12);
    await wallet.receive(spent!); // spent at the mint, not at this seeder (which would serve a repeat)
    const at = { sold: seeder.stats.segmentsSold, held: seeder.balance, repeats: seeder.stats.repeats };
    const got = await Promise.all([good[0]!, spent!, twice!, twice!, ...good.slice(1)].map(send));
    const s = got.map((r) => r.status);
    assert.equal(s[1], 400, 'the spent token');
    assert.deepEqual([s[2], s[3]], [200, 200], 'the token sent twice for one segment gets it twice, as when asking again');
    assert.equal(seeder.stats.repeats - at.repeats, 1, '…and buys it once');
    assert.ok([s[0], ...s.slice(4)].every((x) => x === 200), `every good token buys its segment: ${s}`);
    assert.equal(seeder.stats.segmentsSold - at.sold, 11);
    assert.ok(seeder.balance - at.held >= 11, `and is money held: ${seeder.balance - at.held}`);
  });
});
