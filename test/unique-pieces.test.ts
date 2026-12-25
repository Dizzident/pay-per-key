/**
 * Each piece is encrypted under a key of its own (src/lib/piece-keys.ts), so
 * hosts that share, copy or fetch pieces fail their first check. The cheats
 * are those of backup-attacks.test.ts.
 *
 * What this does not do, also shown: stop one operator from holding all the
 * pieces (it must now really store them), or make hosts independent.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { uploadBlob } from '../src/tube/nostr.ts';
import { BackupAgent, keysFrom, restore, type BackupDescriptor } from '../src/tube/backup.ts';
import { maskPiece, padme, pieceKey } from '../src/lib/piece-keys.ts';
import { SybilOperator, mirrorSource, newSk, offerFor, otherHostsSource, realHost, sha256, startForgetfulHost } from './lib/cheating-hosts.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
let root: string;
let relay: Awaited<ReturnType<typeof startRelay>>;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'ppk-unique-'));
  relay = await startRelay({ name: 'R' });
});
after(async () => {
  await relay.close();
  await rm(root, { recursive: true, force: true });
});
let made = 0;
const realHosts = (n: number) => Promise.all(Array.from({ length: n }, () => realHost({ root, name: `host-${made++}`, mint: MINT, relay: relay.url, pricePerGBMonth: 10, periodSec: 3600 })));
const video = (bytes: number) => [2_000, Math.floor(bytes / 3), Math.floor(bytes / 3), Math.ceil(bytes / 3) - 2_000].map((n) => new Uint8Array(randomBytes(n)));
async function backUp(blobs: Uint8Array[], offers: ReturnType<typeof offerFor>[], o: { k: number; n: number }) {
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(400);
  const creatorSecret = randomBytes(32).toString('hex');
  const agent = await BackupAgent.create({ blobs, manifestSha256: sha256(blobs[0]!), title: 'Unique', ...o, offers, secret: creatorSecret, mint: MINT, unit: 'sat', payer: await ChannelPayer.load(wallet) });
  return { creatorSecret, agent, descriptor: agent.descriptor };
}
const same = (got: Map<string, Uint8Array>, blobs: Uint8Array[]) => blobs.every((b) => Buffer.from(got.get(sha256(b)) ?? []).equals(Buffer.from(b)));

test('one operator behind six keys with four pieces’ disk: the two pieces it makes up fail their first check, unpaid', { timeout: 120_000 }, async (t) => {
  const real = await realHosts(6);
  let record!: BackupDescriptor;
  const op = new SybilOperator(real, { keep: 4, record: () => record });
  const urls = await op.start();
  t.after(async () => {
    await op.close();
    for (const h of real) await h.close();
  });
  const { agent, descriptor } = await backUp(video(1_200_000), real.map((h, i) => offerFor(h, urls[i]!, MINT, 0, 3600)), { k: 4, n: 6 });
  record = descriptor;
  assert.equal(await agent.check(true), 2);
  assert.ok(op.rebuilt >= 2, 'control: it did try to make them up from the other four');
  assert.equal(agent.report.pieces.filter((p) => p.periodsPaid === 1).length, 4, 'only pieces really stored are paid for');
});

test('the limit: an operator that really stores all six is paid for all six, and still loses them together', { timeout: 120_000 }, async (t) => {
  const real = await realHosts(6);
  let record!: BackupDescriptor;
  const op = new SybilOperator(real, { keep: 6, record: () => record });
  const urls = await op.start();
  t.after(async () => {
    await op.close();
    for (const h of real) await h.close();
  });
  const { agent, descriptor } = await backUp(video(1_200_000), real.map((h, i) => offerFor(h, urls[i]!, MINT, 0, 3600)), { k: 4, n: 6 });
  record = descriptor;
  assert.equal(await agent.check(true), 0, 'no check can tell it from six operators');
  assert.equal(op.bytesStored, 6 * descriptor.shardSize, 'it had to keep every byte it is paid for');
  op.down = true;
  await assert.rejects(agent.restore(), /only 0 of the 4/);
});

test('three copies are three different files: an operator with one of them fails the other two', { timeout: 120_000 }, async (t) => {
  const real = await realHosts(3);
  let record!: BackupDescriptor;
  const op = new SybilOperator(real, { keep: 1, record: () => record });
  const urls = await op.start();
  t.after(async () => {
    await op.close();
    for (const h of real) await h.close();
  });
  const { agent, descriptor } = await backUp(video(300_000), real.map((h, i) => offerFor(h, urls[i]!, MINT, 10, 3600)), { k: 1, n: 3 });
  record = descriptor;
  assert.equal(new Set(descriptor.pieces.map((p) => p.sha256)).size, 3);
  assert.equal(await agent.check(true), 2);
});

test('hosts that store nothing cannot answer from the public mirror', { timeout: 120_000 }, async (t) => {
  const blobs = video(1_200_000);
  const mirror = await startBlossom({ name: 'Mirror', dir: join(root, 'mirror'), ohttp: false });
  const mirrorSk = newSk();
  for (const b of blobs) await uploadBlob(mirror.url, b, 'video/mp2t', sha256(b), mirrorSk);
  const real = await realHosts(6);
  let record!: BackupDescriptor;
  const read = { bytes: 0, requests: 0 };
  const lazy = await Promise.all(real.map((h) => startForgetfulHost(h, { record: () => record, source: mirrorSource(() => record, mirror.url, read) })));
  t.after(async () => {
    for (const l of lazy) await l.close();
    for (const h of real) await h.close();
    mirror.server.closeAllConnections();
    await mirror.close();
  });
  const { agent, descriptor } = await backUp(blobs, real.map((h, i) => offerFor(h, lazy[i]!.url, MINT, 10, 3600)), { k: 4, n: 6 });
  record = descriptor;
  assert.equal(await agent.check(true), 6);
  assert.ok(read.bytes > 0, 'control: they did read the mirror');
  assert.equal(agent.report.spent, 0);
});

test('hosts that store nothing cannot answer from the other hosts', { timeout: 120_000 }, async (t) => {
  const honest = await realHosts(4);
  const real = await realHosts(2);
  let record!: BackupDescriptor;
  const asked = { chunks: 0 };
  const mine: string[] = [];
  const lazy = await Promise.all(real.map((h) => startForgetfulHost(h, { record: () => record, source: otherHostsSource(() => record, () => mine, asked) })));
  mine.push(...lazy.map((l) => l.url));
  t.after(async () => {
    for (const l of lazy) await l.close();
    for (const h of [...honest, ...real]) await h.close();
  });
  const { agent, descriptor } = await backUp(video(1_200_000), [...honest.map((h) => offerFor(h, h.url, MINT, 10, 3600)), ...real.map((h, i) => offerFor(h, lazy[i]!.url, MINT, 10, 3600))], { k: 4, n: 6 });
  record = descriptor;
  assert.equal(await agent.check(true), 2);
  assert.ok(asked.chunks > 0, 'control: they did ask the others');
  assert.equal(agent.report.pieces.filter((p) => p.periodsPaid === 1).length, 4);
});

test('honest hosts pass; the creator restores with their key, anyone else only once piece keys are released; a repair makes new bytes', { timeout: 120_000 }, async (t) => {
  const hosts = await realHosts(7);
  t.after(async () => {
    for (const h of hosts) await h.close().catch(() => undefined);
  });
  const offers = hosts.map((h) => offerFor(h, h.url, MINT, 10, 3600));
  const blobs = video(1_200_000);
  const { agent, descriptor: d, creatorSecret } = await backUp(blobs, offers.slice(0, 6), { k: 4, n: 6 });
  assert.equal(await agent.check(true), 0);
  assert.ok(agent.report.pieces.every((p) => p.periodsPaid === 1));

  const own = keysFrom(d, creatorSecret);
  assert.ok(same(await restore(d, undefined, own), blobs), 'the creator needs only the record and their secret');
  await assert.rejects(restore(d), /piece keys/, 'the price of it: the record alone no longer restores the video');
  const released = new Map([1, 2, 4, 5].map((i) => [i, own(i)])); // e.g. once the creator is gone
  assert.ok(same(await restore(d, undefined, (i) => released.get(i)), blobs), 'k released piece keys are enough for anyone');

  // The host of piece 3 loses it (which host that is, is chance: they ask the same price). It is made again under a new key: what it kept is of no use to the new host.
  const before = { ...d.pieces[3]!, key: own(3) };
  const holds = (i: number) => hosts.find((h) => h.url === d.pieces[i]!.hosts[0])!;
  await holds(3).storage!.wipe();
  assert.equal(await agent.check(true), 1);
  assert.equal(await agent.repair(offers, MINT, 'sat'), 1);
  assert.notEqual(d.pieces[3]!.sha256, before.sha256);
  assert.notEqual(own(3), before.key);
  await holds(0).close();
  await holds(1).close();
  assert.ok(same(await agent.restore(), blobs), 'and the repaired piece counts');
});

test('piece keys: one per piece, generation and backup; sizes are padded to a few', () => {
  const [a, b] = [randomBytes(32).toString('hex'), randomBytes(16).toString('hex')];
  assert.equal(pieceKey(a, b, 1, 0), pieceKey(a, b, 1, 0));
  assert.equal(new Set([pieceKey(a, b, 1, 0), pieceKey(a, b, 2, 0), pieceKey(a, b, 1, 1), pieceKey(a, '00'.repeat(16), 1, 0), pieceKey(b + b, b, 1, 0)]).size, 5);
  const x = new Uint8Array(randomBytes(100_001));
  const k = pieceKey(a, b, 0, 0);
  assert.notDeepEqual(maskPiece(k, x), x);
  assert.deepEqual(maskPiece(k, maskPiece(k, x)), x);
  for (const n of [0, 1, 2, 3, 9, 1000, 123_457, 375_000_001, 5_000_000_000]) assert.ok(padme(n) >= n && padme(n) <= n * 1.12 + 1, `${n} -> ${padme(n)}`);
  assert.ok(new Set(Array.from({ length: 5000 }, (_, i) => padme(300_000_000 + i * 20_000))).size < 100);
});
