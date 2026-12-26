import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Wallet } from '@cashu/cashu-ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { openSlots, proposeRedirect, sealSlots, slotLocktime } from '../src/lib/endowment.ts';
import { KIND, RelayPool, parseStorageOffer } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { BackupAgent } from '../src/tube/backup.ts';
import { endowBackup, startAuditor } from '../src/tube/endowment.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const newSk = () => bytesToHex(generateSecretKey());
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('endowed backup: hosts paid with the creator gone; auditors catch a cheat and move its pay to a new host', async (t) => {
  if (!(await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false))) return t.skip(`no mint at ${MINT}`);
  const root = await mkdtemp(join(tmpdir(), 'ppk-endow-'));
  const relay = await startRelay({ name: 'R' });
  const pool = new RelayPool([relay.url]);
  const PERIOD = 6; // (3 was too short on a busy computer)
  const hosts = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      startSeeder({
        name: `Host ${i}`, dir: join(root, `host-${i}`), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, price: 1,
        relays: new RelayPool([relay.url]), seedOnDemand: false, checkMs: 500,
        storage: { pricePerGBMonth: 10 + i, periodSec: PERIOD, graceSec: 2 },
      }),
    ),
  );
  t.after(async () => {
    for (const h of hosts) await h.close();
    pool.close();
    await relay.close();
    await rm(root, { recursive: true, force: true });
  });

  // The creator backs a video up as 3 pieces (any 2 rebuild it) on the three cheapest hosts.
  const blobs = [randomBytes(2_000), randomBytes(60_000), randomBytes(50_001)].map((b) => new Uint8Array(b));
  const creator = await ViewerWallet.open(MINT);
  await creator.topUp(200);
  const offers = (await pool.query([{ kinds: [KIND.storageOffer] }])).events.map(parseStorageOffer).filter((x) => !!x);
  const agent = await BackupAgent.create({ blobs, manifestSha256: sha(blobs[0]!), title: 'Endowed', plain: true, k: 2, n: 3, offers, mint: MINT, unit: 'sat', payer: await ChannelPayer.load(creator) });
  const holders = agent.report.pieces.map((p) => hosts.find((h) => h.url === p.host)!);
  const spares = hosts.filter((h) => !holders.includes(h));
  assert.equal(spares.length, 2);

  // Three hired auditors, each its own service, any two of whom can move a payment.
  const wallet = new Wallet(MINT, { unit: 'sat' });
  await wallet.loadMint();
  const servers = await Promise.all(
    [0, 1, 2].map((i) => startAuditor({ name: `Auditor ${i}`, dir: join(root, `auditor-${i}`), mintUrl: MINT, sk: newSecpKey().sk, tickMs: 3_600_000, log: process.env.DEBUG_ENDOW ? console.log : undefined })),
  );
  t.after(async () => {
    for (const s of servers) await s.close().catch(() => undefined);
  });
  const auditors = servers.map((s) => s.auditor);

  // The creator funds three periods at once and hands everything out: each
  // host its own payments, each auditor the record and every payment, sealed to it.
  const before = creator.balance;
  const e = await endowBackup({
    funder: creator, wallet, descriptor: agent.descriptor, pieces: agent.report.pieces,
    auditors: servers.map((s) => ({ pubkey: s.pubkey, url: s.url })), threshold: 2, periods: 3, periodSec: PERIOD, graceSec: 2,
  });
  assert.deepEqual(e.refused, [], 'every host and auditor took its part');
  assert.equal(e.slots.length, 3 * (3 + 3), 'a payment per host and per auditor, per period');
  const paid = before - creator.balance;
  assert.ok(paid > e.budget.locked && paid <= e.budget.locked + 3, `the creator pays what is locked (${e.budget.locked}) plus the input fee of one funding swap (paid ${paid})`);
  for (const a of auditors) assert.equal(a.slots(e.terms.id).length, e.slots.length, 'each auditor holds a copy of every payment');
  const box = sealSlots(e.slots.slice(0, 1), servers[0]!.pubkey);
  assert.throws(() => openSlots(box, newSecpKey().sk), 'copies are sealed to one auditor');
  // The creator is gone from here on: nothing below uses its keys or wallet.

  // A host silently damages its piece.
  const cheat = holders[1]!;
  const cheatPiece = agent.report.pieces.find((p) => p.host === cheat.url)!.index;
  await cheat.storage!.corrupt(cheat.storage!.pieces()[0]!.sha256, 0.5);

  // An auditor that is not convinced does not sign: a proposal to move an honest host's pay is refused.
  const honest = holders[0]!;
  const honestPiece = agent.report.pieces.find((p) => p.host === honest.url)!.index;
  const honestSlot = auditors[0]!.slots(e.terms.id).find((s) => s.piece === honestPiece && s.period === 2)!;
  // (The rogue does everything else right: the spare host really holds a copy, and the key is really its own.)
  const copy = new Uint8Array(await (await fetch(`${honest.url}/storage/${agent.descriptor.pieces[honestPiece]!.sha256}`)).arrayBuffer());
  assert.equal((await fetch(`${spares[1]!.url}/storage/${agent.descriptor.pieces[honestPiece]!.sha256}`, { method: 'PUT', body: copy })).status, 200);
  const rogue = proposeRedirect(wallet, e.terms, honestSlot, spares[1]!.storage!.endowKey!, { reason: 'trust me', toUrl: spares[1]!.url });
  assert.deepEqual(await auditors[1]!.review(rogue), { refused: 'the host passed my own check' });

  // Auditor 2 vanishes. The lead (0) checks, finds the cheat, rebuilds its
  // piece onto a spare host and, with auditor 1's signature (asked over HTTP), moves its pay.
  await servers[2]!.close();
  const failed = await auditors[0]!.tick({ lead: true, candidates: async () => spares.map((h) => h.url) });
  assert.deepEqual(failed.map((f) => [f.piece, f.result]), [[cheatPiece, 'failed']]);
  const now = auditors[0]!.endowments[0]!.placements.find((p) => p.piece === cheatPiece)!;
  const replacement = hosts.find((h) => h.url === now.url)!;
  assert.ok(spares.includes(replacement), 'the piece is on a spare host now');
  await auditors[1]!.sync(); // (its own round begins with this)
  assert.equal(auditors[1]!.endowments[0]!.placements.find((p) => p.piece === cheatPiece)!.url, replacement.url, 'and auditor 1, which checked for itself, agrees');
  assert.equal(replacement.storage!.pieces()[0]!.sha256, agent.descriptor.pieces[cheatPiece]!.sha256, 'byte-identical piece');

  // Wait out every period. Hosts claim on their own, as each locktime passes.
  while (Date.now() / 1000 < slotLocktime(e.terms, 2) + 3) await sleep(500);
  await sleep(1500);
  for (const h of holders.filter((x) => x !== cheat)) assert.equal(h.storage!.stats.endowClaimed, 3, `${h.url}: three periods paid, by nobody but itself`);
  assert.equal(cheat.storage!.stats.endowClaimed, 0, 'the cheat was caught in period 0 and paid nothing');
  assert.equal(cheat.storage!.stats.endowRedirected, 3, 'its three periods were moved away');
  assert.equal(replacement.storage!.stats.endowClaimed, 3, 'the replacement claims them');
  for (const h of hosts) assert.ok(h.storage!.stats.earned >= h.storage!.stats.endowClaimed, 'at least the price, net of fees');

  // Auditors' fees: each claims its own, the one that vanished too (whenever it comes back).
  for (const a of auditors) {
    await a.sync();
    assert.equal(await a.claimFees(), 3, 'one sat a period, net');
  }
});
