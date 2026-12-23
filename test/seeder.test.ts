import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { verifyManifest, type SignedManifest } from '../src/lib/manifest.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { KIND, RelayPool, parseSeedOffer, wantEvent } from '../src/tube/nostr.ts';
import { creatorDir, loadOrCreateCreator, publishProfile, publishVideo } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder } from '../src/tube/seeder.ts';

const MINT = 'http://127.0.0.1:3338';
const newSk = () => bytesToHex(generateSecretKey());
const until = async (cond: () => boolean | Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 200));
  }
};

test('paid seeding: demand brings a seeder in, viewers pay it per segment, and it drops the video when demand ends', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ppk-seed-'));
  const relay = await startRelay({ name: 'R' });
  const pool = new RelayPool([relay.url]);
  const mirror = await startBlossom({ name: 'Creator mirror', dir: join(root, 'mirror'), perSecond: 2 });
  const garbage = createServer((_, res) => res.end('not the video'));
  await new Promise<void>((r) => garbage.listen(0, '127.0.0.1', r));
  const garbageUrl = `http://127.0.0.1:${(garbage.address() as { port: number }).port}`;
  const { creator } = await loadOrCreateCreator(root, 'Seed Test', '', 17401);
  const ks = await startKeyServer({ outDir: creatorDir(root, creator.slug), mintUrl: MINT, port: creator.keyServerPort, locked: { privkey: creator.lockSk }, channels: { minLifetime: 1 } });
  const seederKey = newSecpKey();
  const seeder = await startSeeder({
    name: 'Seeder A', dir: join(root, 'seeder'), nostrSk: newSk(), channelSk: seederKey.sk, mintUrl: MINT,
    price: 1, relays: new RelayPool([relay.url]), wantThreshold: 2, wantPow: 8, idleSec: 2, checkMs: 3_600_000,
  });
  t.after(async () => {
    await seeder.close();
    await ks.close();
    await mirror.close();
    garbage.close();
    pool.close();
    await relay.close();
    await rm(root, { recursive: true, force: true });
  });

  await publishProfile(creator, pool, [mirror.url]);
  const pub = await publishVideo(creator, {
    generate: { source: 'testsrc2=size=160x90:rate=10', seconds: 12 }, title: 'Popular clip', summary: '', hashtags: ['test'],
    pricePerSegment: 1, mint: MINT, blossoms: [mirror.url], relays: pool, root,
  });
  const signed = (await (await fetch(`${mirror.url}/${pub.manifestSha256}.json`)).json()) as SignedManifest;
  const check = verifyManifest(signed);
  assert.ok(check.ok);
  const m = check.manifest;

  // The free mirror has limited capacity: past it, it says busy.
  await new Promise((r) => setTimeout(r, 1100));
  const burst = await Promise.all([0, 1, 2, 0, 1, 2].map((i) => fetch(`${mirror.url}/${m.segments[i]!.cipherSha256}`).then((r) => r.status)));
  assert.ok(burst.filter((s) => s === 503).length >= 3, `busy past capacity: ${burst}`);

  // One "wanted" note (with the 8 bits of proof of work this seeder asks) is
  // not enough demand; a source serving wrong bytes is ignored.
  await pool.publish(wantEvent(pub.manifestSha256, [garbageUrl], newSk(), 8));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(seeder.seeding().length, 0, 'below the threshold: not seeding');
  // A second viewer's note crosses the threshold; the seeder fetches from the
  // real mirror (retrying while it is busy) and checks every byte.
  await pool.publish(wantEvent(pub.manifestSha256, [mirror.url], newSk(), 8));
  await until(() => seeder.stats.fetched === 1); // the whole copy (it sells segments as they arrive)
  const offers = (await pool.query([{ kinds: [KIND.seedOffer], '#d': [pub.manifestSha256] }])).events.map((e) => parseSeedOffer(e)).filter(Boolean);
  assert.equal(offers.length, 1, 'the seeder announced an offer');
  assert.equal(offers[0]!.url, seeder.url);
  assert.equal(offers[0]!.price, 1);

  // Ciphertext is sold, never given away.
  const unpaid = await fetch(`${seeder.url}/${m.segments[0]!.cipherSha256}`);
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.headers.get('X-PPK-Channels'), '/channel/info');
  assert.equal((await fetch(`${seeder.url}/${pub.manifestSha256}.json`)).status, 200, 'the manifest is free');

  // A viewer whose free mirror is unreachable watches the whole video through
  // the seeder: paid per segment to the seeder, per key to the creator.
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(100);
  const payer = await ChannelPayer.load(wallet);
  const events: SessionEvent[] = [];
  const s = new KeySession(m, `${mirror.url}/${pub.manifestSha256}.json`, wallet, {
    budget: 50, mode: 'channel', channels: payer, seedPayer: payer, onEvent: (e) => events.push(e),
    sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`],
    seeders: () => offers.map((o) => ({ url: o!.url, price: o!.price })),
  });
  for (let i = 0; i < m.segments.length; i++) await s.buyKey(i);
  assert.equal(s.keys.size, m.segments.length, 'every key verified against the manifest');
  assert.equal(s.bandwidth, m.segments.length, 'paid the seeder 1 sat per segment');
  assert.equal(seeder.stats.segmentsSold, m.segments.length);
  assert.equal(seeder.stats.mintRedemptions, 0, 'the seeder sold everything without a mint call');
  assert.ok(events.some((e) => e.type === 'mirror' && e.ok && e.paid === 1));
  assert.equal(payer.list().filter((c) => c.state === 'open').length, 2, 'one channel to the creator, one to the seeder');

  // A channel opened but never used (the seeder said busy after it opened)
  // closes cooperatively at once: the money is not stuck until expiry.
  const idle = await ChannelPayer.load(wallet);
  const before = wallet.balance;
  const p = await idle.pay(seeder.url, 1, { capacity: 4, lifetime: 3600 });
  await p.undo();
  assert.equal(idle.list()[0]!.balance, 0);
  const back = await idle.settle();
  assert.equal(back.closed, 1);
  assert.deepEqual(idle.list(), [], 'closed, then forgotten (audit Q1)');
  assert.ok(before - wallet.balance <= 4, `only fees lost: ${before} -> ${wallet.balance}`);

  // The viewing ends (settleChannels, as the app does): settling pays both; the seeder collects its earnings in two swaps.
  await s.settleChannels();
  await until(() => seeder.stats.channelsClosed === 2);
  assert.ok(seeder.stats.earned >= m.segments.length - 1, `seeder earned ${seeder.stats.earned} (after the mint fee)`);

  // Demand ends: the seeder drops the video and its offer lapses.
  await new Promise((r) => setTimeout(r, 2200));
  await seeder.tick();
  assert.equal(seeder.seeding().length, 0, 'dropped once nobody wanted it');
  assert.equal((await fetch(`${seeder.url}/${m.segments[0]!.cipherSha256}`)).status, 404);
  const lapsed = (await pool.query([{ kinds: [KIND.seedOffer], '#d': [pub.manifestSha256] }])).events;
  assert.equal(lapsed.length, 1);
  assert.equal(parseSeedOffer(lapsed[0]!), undefined, 'the replacement offer has already expired');
});
