import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { RelayPool, pubkeyOf, sign, wantEvent } from '../src/tube/nostr.ts';
import { mineSync } from '../src/lib/pow.ts';
import { loadOrCreateCreator, publishProfile, publishVideo } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder } from '../src/tube/seeder.ts';

const MINT = 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const newSk = () => bytesToHex(generateSecretKey());

test('D8: a flood of free "wanted" notes from throwaway keys does not make a seeder copy a video', { skip: mintUp ? false : `no mint at ${MINT}` }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ppk-flood-'));
  const relay = await startRelay({ name: 'open relay' });
  const pool = new RelayPool([relay.url]);
  const mirror = await startBlossom({ name: 'Creator mirror', dir: join(root, 'mirror') });
  const { creator } = await loadOrCreateCreator(root, 'Flood Test', '', 17601);
  const seeder = await startSeeder({
    name: 'Seeder', dir: join(root, 'seeder'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT,
    price: 1, relays: new RelayPool([relay.url]), wantThreshold: 2, checkMs: 3_600_000,
  });
  t.after(async () => {
    await seeder.close();
    await mirror.close();
    pool.close();
    await relay.close();
    await rm(root, { recursive: true, force: true });
  });
  await publishProfile(creator, pool, [mirror.url]);
  const pub = await publishVideo(creator, {
    generate: { source: 'testsrc2=size=160x90:rate=10', seconds: 4 }, title: 'Nobody watches this', summary: '', hashtags: ['test'],
    pricePerSegment: 1, mint: MINT, blossoms: [mirror.url], relays: pool, root,
  });

  // 200 notes, each from a fresh key, none carrying any work: free to make.
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) await pool.publish(wantEvent(pub.manifestSha256, [mirror.url], newSk()));
  const ms = performance.now() - t0;
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(seeder.stats.fetched + seeder.seeding().length, 0, `the seeder copied the video on ${seeder.stats.wantsSeen} free notes (made in ${ms.toFixed(0)} ms)`);
});

test('D8: notes with enough work bring one copy, but with no sales it is dropped and the same demand does not bring it back', { skip: mintUp ? false : `no mint at ${MINT}` }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ppk-flood-'));
  const relay = await startRelay({ name: 'open relay' });
  const pool = new RelayPool([relay.url]);
  const mirror = await startBlossom({ name: 'Creator mirror', dir: join(root, 'mirror') });
  const { creator } = await loadOrCreateCreator(root, 'Unsold Test', '', 17602);
  const seeder = await startSeeder({
    name: 'Seeder', dir: join(root, 'seeder'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT,
    price: 1, relays: new RelayPool([relay.url]), wantThreshold: 2, wantWindowSec: 60, idleSec: 2, checkMs: 3_600_000,
    wantPow: 8, // low, so the test is fast; the default is 18
  });
  t.after(async () => {
    await seeder.close();
    await mirror.close();
    pool.close();
    await relay.close();
    await rm(root, { recursive: true, force: true });
  });
  await publishProfile(creator, pool, [mirror.url]);
  const pub = await publishVideo(creator, {
    generate: { source: 'testsrc2=size=160x90:rate=10', seconds: 4 }, title: 'Faked demand', summary: '', hashtags: ['test'],
    pricePerSegment: 1, mint: MINT, blossoms: [mirror.url], relays: pool, root,
  });
  const mined = () => {
    const sk = newSk();
    const m = mineSync({ ...wantEvent(pub.manifestSha256, [mirror.url], sk), pubkey: pubkeyOf(sk) }, 8);
    return sign({ kind: m.kind, created_at: m.created_at, tags: m.tags, content: m.content }, sk);
  };
  const until = async (cond: () => boolean, ms = 20_000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  await pool.publish(mined());
  await pool.publish(mined());
  await until(() => seeder.stats.fetched === 1);
  // The notes keep coming, but nobody buys a segment.
  const end = Date.now() + 6000;
  while (seeder.seeding().length && Date.now() < end) {
    await pool.publish(mined());
    await new Promise((r) => setTimeout(r, 300));
    await seeder.tick();
  }
  assert.equal(seeder.seeding().length, 0, 'dropped: notes alone do not keep a video that sells nothing');
  assert.equal(seeder.stats.unsoldCopies, 1);
  // Twice the demand that first brought it does not bring it back: the unsold copy raised its threshold 4×.
  for (let i = 0; i < 4; i++) await pool.publish(mined());
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(seeder.stats.fetched, 1, 'not copied again');
  assert.equal(seeder.seeding().length, 0);
  // It is a price, not a ban: four times the work does.
  for (let i = 0; i < 4; i++) await pool.publish(mined());
  await until(() => seeder.seeding().length === 1);
});
