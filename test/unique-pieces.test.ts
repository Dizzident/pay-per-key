/**
 * The remedy docs/BACKUPS_INVESTIGATION.md recommends first against hosts that
 * share, copy or fetch pieces: each piece encrypted once more under a key of
 * its own (test/lib/unique-pieces.ts, a prototype). The cheats are the ones
 * from backup-attacks.test.ts, unchanged, and so are the agent, its checks and
 * its payments: there they pass every check, here they fail the first.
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
import { restore } from '../src/tube/backup.ts';
import { SybilOperator, mirrorSource, newSk, offerFor, otherHostsSource, realHost, sha256, startForgetfulHost } from './lib/cheating-hosts.ts';
import { createUnique, pieceKey, repairUnique, restoreUnique, type UniqueDescriptor } from './lib/unique-pieces.ts';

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
  const creatorSecret = new Uint8Array(randomBytes(32));
  return { creatorSecret, ...(await createUnique({ blobs, manifestSha256: sha256(blobs[0]!), title: 'Unique', ...o, offers, creatorSecret, payer: await ChannelPayer.load(wallet) })) };
}
const same = (got: Map<string, Uint8Array>, blobs: Uint8Array[]) => blobs.every((b) => Buffer.from(got.get(sha256(b)) ?? []).equals(Buffer.from(b)));

test('one operator behind six keys with four pieces’ disk: the two pieces it makes up fail their first check, unpaid', { timeout: 120_000 }, async (t) => {
  const real = await realHosts(6);
  let record!: UniqueDescriptor;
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
  let record!: UniqueDescriptor;
  const op = new SybilOperator(real, { keep: 6, record: () => record });
  const urls = await op.start();
  t.after(async () => {
    await op.close();
    for (const h of real) await h.close();
  });
  const { agent, descriptor, creatorSecret } = await backUp(video(1_200_000), real.map((h, i) => offerFor(h, urls[i]!, MINT, 0, 3600)), { k: 4, n: 6 });
  record = descriptor;
  assert.equal(await agent.check(true), 0, 'no check can tell it from six operators');
  assert.equal(op.bytesStored, 6 * descriptor.shardSize, 'it had to keep every byte it is paid for');
  op.down = true;
  await assert.rejects(restoreUnique(descriptor, (i, g) => pieceKey(creatorSecret, descriptor.manifestSha256, i, g)), /only 0 of the 4/);
});

test('three copies are three different files: an operator with one of them fails the other two', { timeout: 120_000 }, async (t) => {
  const real = await realHosts(3);
  let record!: UniqueDescriptor;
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
  let record!: UniqueDescriptor;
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
  let record!: UniqueDescriptor;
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

  const own = (i: number, g: number) => pieceKey(creatorSecret, d.manifestSha256, i, g);
  assert.ok(same(await restoreUnique(d, own), blobs), 'the creator needs only the record and their secret');
  await assert.rejects(restore(d), /does not match its hash/, 'the price of it: the record alone no longer restores the video');
  const released = new Map([1, 2, 4, 5].map((i) => [i, own(i, 0)])); // e.g. by k-of-n release agents (docs/KEY_RELEASE.md), once the creator is gone
  assert.ok(same(await restoreUnique(d, (i) => released.get(i)), blobs), 'k released piece keys are enough for anyone');

  // Host 3 goes. Its piece is made again under a new key: what it kept is of no use to the new host.
  const before = d.pieces[3]!.sha256;
  await hosts[3]!.close();
  await repairUnique(d, creatorSecret, 3, offers[6]!);
  assert.notEqual(d.pieces[3]!.sha256, before);
  await hosts[0]!.close();
  await hosts[1]!.close();
  assert.ok(same(await restoreUnique(d, own), blobs), 'and the repaired piece counts');
});
