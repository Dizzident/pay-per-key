import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KIND, RelayPool, parseStorageOffer, pubkeyOf } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { BackupAgent, backupEvent, keysFrom, parseBackup, releasable, restore } from '../src/tube/backup.ts';
import { backupSecret } from '../src/lib/piece-keys.ts';

const MINT = 'http://127.0.0.1:3338';
const newSk = () => bytesToHex(generateSecretKey());
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

test('backups: pieces on paid hosts, checked each period, repaired, restored by their creator', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ppk-backup-'));
  const relay = await startRelay({ name: 'R' });
  const pool = new RelayPool([relay.url]);
  const hosts = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      startSeeder({
        name: `Host ${i}`, dir: join(root, `host-${i}`), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, price: 1,
        relays: new RelayPool([relay.url]), seedOnDemand: false, checkMs: 3_600_000,
        storage: { pricePerGBMonth: 10 + i, periodSec: 1, graceSec: 1 },
      }),
    ),
  );
  t.after(async () => {
    for (const h of hosts) await h.close();
    pool.close();
    await relay.close();
    await rm(root, { recursive: true, force: true });
  });

  // The "video": a manifest and three encrypted segments (random bytes stand in).
  const blobs = [randomBytes(2_000), randomBytes(150_000), randomBytes(150_000), randomBytes(90_001)].map((b) => new Uint8Array(b));
  const creatorSk = newSk();
  const secret = backupSecret(creatorSk);
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(300); // six channels, each funding a day of periods
  const payer = await ChannelPayer.load(wallet);
  const offers = (await pool.query([{ kinds: [KIND.storageOffer] }])).events.map(parseStorageOffer).filter((x) => !!x);
  assert.equal(offers.length, 8, 'every host announced a storage offer');
  const publish = async (d: Parameters<typeof backupEvent>[0]) => void (await pool.publish(backupEvent(d, creatorSk, secret)));


  const agent = await BackupAgent.create({ blobs, manifestSha256: sha(blobs[0]!), title: 'Test video', secret, k: 4, n: 6, offers, mint: MINT, unit: 'sat', payer, publish, samples: 16 });
  const holders = () => hosts.filter((h) => (h.storage?.pieces().length ?? 0) > 0);
  assert.equal(holders().length, 6, 'six pieces on six different hosts');
  assert.deepEqual(
    agent.report.pieces.map((p) => p.host).sort(),
    hosts.slice(0, 6).map((h) => h.url).sort(),
    'the six cheapest hosts',
  );

  // A round of checks: every host proves it holds its piece and is paid for the period.
  assert.equal(await agent.check(true), 0);
  assert.equal(hosts.reduce((t, h) => t + (h.storage?.stats.periodsPaid ?? 0), 0), 6);
  assert.equal(agent.report.spent, 6, 'one unit per host per period (the minimum)');
  assert.equal(hosts.reduce((t, h) => t + h.stats.mintRedemptions, 0), 0, 'paid by channel signatures, no mint call at the hosts');

  // A host silently damages half its piece: caught at the next check, not paid, replaced.
  const cheat = holders()[0]!;
  await cheat.storage!.corrupt(cheat.storage!.pieces()[0]!.sha256, 0.5); // missed by 16 samples 1 time in 65,536: (1 - 0.5)^16
  const paidBefore = cheat.storage!.stats.periodsPaid;
  assert.equal(await agent.check(true), 1, 'the damaged piece is detected');
  assert.equal(cheat.storage!.stats.periodsPaid, paidBefore, 'and that host is not paid for the period');
  assert.equal(await agent.repair(offers, MINT, 'sat'), 1);
  assert.equal(agent.report.pieces.find((p) => p.host === hosts[6]!.url)?.state, 'ok', 'rebuilt from four others onto a spare host');
  assert.equal(hosts[6]!.storage!.pieces()[0]!.sha256, agent.descriptor.pieces.find((p) => p.hosts[0] === hosts[6]!.url)!.sha256, 'byte-identical piece');

  // A host loses everything: reported as missing (404), replaced too.
  const gone = holders().find((h) => h !== cheat && h !== hosts[6])!;
  await gone.storage!.wipe();
  assert.equal(await agent.check(true), 1);
  assert.equal(await agent.repair(offers, MINT, 'sat'), 1);
  assert.ok(agent.report.pieces.some((p) => p.host === hosts[7]!.url && p.state === 'ok'));

  // Two more hosts vanish and no spare host is left: the video survives on the remaining four.
  const ok = agent.report.pieces.filter((p) => p.state === 'ok').map((p) => hosts.find((h) => h.url === p.host)!);
  for (const h of ok.slice(0, 2)) await h.storage!.wipe();
  assert.equal(await agent.check(true), 2);
  assert.equal(await agent.repair(offers, MINT, 'sat'), 0, 'no unused host left to repair onto');

  // The creator, with nothing left but their key, restores it from the record on the relays.
  const ev = (await pool.query([{ kinds: [KIND.backup], authors: [pubkeyOf(creatorSk)] }])).events[0]!;
  assert.ok(!JSON.stringify(ev).includes(sha(blobs[0]!)) && !JSON.stringify(ev).includes('Test video'), 'the relays are not told which video it is');
  assert.equal(parseBackup(ev), undefined, 'nor can anyone else read the record');
  const d = parseBackup(ev, backupSecret(creatorSk))!;
  assert.equal(d.title, 'Test video');
  const back = await restore(d, undefined, keysFrom(d, backupSecret(creatorSk)));
  for (const b of blobs) assert.deepEqual(back.get(sha(b)), b, 'every blob restored byte for byte');
  await assert.rejects(restore(d), /piece keys/, 'the record alone, without the keys, is not enough');
  assert.equal((await restore(releasable(d, secret))).size, blobs.length, 'once the creator releases the piece keys, anyone can');

  // Settling the creator's channels pays the hosts.
  await payer.settle();

  // A host deletes a piece nobody pays for, one period plus grace after upload.
  const orphan = new Uint8Array(randomBytes(10_000));
  const h = hosts[0]!;
  assert.equal((await fetch(`${h.url}/storage/${sha(orphan)}`, { method: 'PUT', body: orphan })).status, 200);
  await new Promise((r) => setTimeout(r, 2_200));
  await h.tick();
  assert.equal((await fetch(`${h.url}/storage/${sha(orphan)}`)).status, 404, 'unpaid piece deleted');
});
