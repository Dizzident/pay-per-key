/**
 * Attacks on backup endowments (docs/BACKUPS_INVESTIGATION.md, 2026-12-25), against
 * the project's own hosts, auditors and locks on the test mint. As in
 * backup-attacks.test.ts, each ends with what a creator (or an honest host)
 * would expect; when that fails, "because" shows why.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1.js';
import { Wallet } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { merkleRoot, prove } from '../src/lib/merkle.ts';
import { cosignRedirect, proposeRedirect, sealSlots, slotLocktime, slotState, submitRedirect, type EndowmentTerms } from '../src/lib/endowment.ts';
import { startRelay } from '../src/tube/relay.ts';
import { BackupAgent, challengeHost, fetchPiece } from '../src/tube/backup.ts';
import { endowBackup, EndowmentAuditor, signRecord, startAuditor, type EndowmentRecord } from '../src/tube/endowment.ts';
import { expected, jsonReply, offerFor, realHost, sha256, startFront, type RealHost } from './lib/cheating-hosts.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let root: string;
let relay: Awaited<ReturnType<typeof startRelay>>;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'ppk-endow-attacks-'));
  relay = await startRelay({ name: 'R' });
});
after(async () => {
  await relay.close();
  await rm(root, { recursive: true, force: true });
});
let made = 0;
const host = (o: { periodSec: number; checkMs?: number; port?: number; name?: string; sk?: string }) => realHost({ root, name: o.name ?? `host-${made++}`, mint: MINT, relay: relay.url, pricePerGBMonth: 10, periodSec: o.periodSec, graceSec: 2, checkMs: o.checkMs, port: o.port, sk: o.sk });

/** A video backed up as 3 pieces (any 2), three auditors (any 2 move a payment), and the endowment's options. */
async function setup(t: { after: (f: () => Promise<void>) => void }, hosts: { real: RealHost; url: string }[], periodSec: number, mint = MINT) {
  const creator = await ViewerWallet.open(MINT);
  await creator.topUp(400);
  const blobs = [2_000, 60_000, 50_001].map((n) => new Uint8Array(randomBytes(n)));
  const agent = await BackupAgent.create({
    blobs, manifestSha256: sha256(blobs[0]!), title: 'Endowed', plain: true, k: 2, n: 3, mint: MINT, unit: 'sat', payer: await ChannelPayer.load(creator),
    offers: hosts.map((h, i) => offerFor(h.real, h.url, MINT, 10 + i, periodSec)),
  });
  const keys = [newSecpKey(), newSecpKey(), newSecpKey()];
  const servers = await Promise.all(keys.map((k, i) => startAuditor({ name: `Auditor ${i}`, dir: join(root, `auditor-${made++}`), mintUrl: mint, sk: k.sk, tickMs: 3_600_000 })));
  t.after(async () => {
    for (const s of servers) await s.close().catch(() => undefined);
  });
  const wallet = new Wallet(mint, { unit: 'sat' });
  await wallet.loadMint();
  return { creator, agent, keys, servers, wallet };
}

test('one dishonest auditor and a three-second restart do not take an honest host’s pay', { timeout: 120_000 }, async (t) => {
  const hosts = await Promise.all([0, 1, 2].map(() => host({ periodSec: 3600 })));
  const mine = await host({ periodSec: 3600 }); // the dishonest auditor's own storage host
  let victim = hosts[0]!;
  t.after(async () => {
    for (const h of [victim, hosts[1]!, hosts[2]!, mine]) await h.close().catch(() => undefined);
  });
  const { creator, agent, keys, servers, wallet } = await setup(t, hosts.map((h) => ({ real: h, url: h.url })), 3600);
  const PERIODS = 24;
  const e = await endowBackup({ funder: creator, wallet, descriptor: agent.descriptor, pieces: agent.report.pieces, auditors: servers.map((s) => ({ pubkey: s.pubkey, url: s.url })), threshold: 2, periods: PERIODS, periodSec: 3600, graceSec: 600 });
  assert.deepEqual(e.refused, []);
  const piece = e.record.placements.find((p) => p.url === victim.url)!;
  const d = agent.descriptor.pieces[piece.piece]!;
  const slots = e.slots.filter((s) => s.role === 'host' && s.piece === piece.piece).sort((a, b) => a.period - b.period);
  const worth = slots.reduce((s, x) => s + x.proofs.reduce((y, p) => y + p.amount.toNumber(), 0), 0);
  assert.equal(slots.length, PERIODS);

  // Auditor 0 is dishonest. It copies the piece to its own host at leisure (downloads are open) …
  const copy = (await fetchPiece(victim.url, d.sha256))!;
  assert.equal((await fetch(`${mine.url}/storage/${d.sha256}`, { method: 'PUT', body: copy as unknown as BodyInit })).status, 200);
  const propose = (i: number) => proposeRedirect(wallet, e.terms, slots[i]!, mine.storage!.endowKey!, { reason: 'gone', toUrl: mine.url });
  assert.deepEqual(await servers[1]!.auditor.review(propose(0)), { refused: 'the host passed my own check' }, 'control: while the host is up, the honest auditor refuses');

  // … and waits for the host to restart: an update, a reboot, a power cut. (Here: 3 seconds.)
  const port = Number(new URL(victim.url).port);
  await victim.close();
  const back = sleep(3_000).then(async () => (victim = await host({ periodSec: 3600, port, name: victim.dir.split('/').at(-1)!, sk: victim.sk })));
  let moved = 0;
  for (let i = 0; i < PERIODS; i++) {
    const p = propose(i);
    const r = await servers[1]!.auditor.review(p); // the one honest signature needed; its own check runs for the first period only
    if (!('signature' in r)) break;
    await submitRedirect(wallet, p, [cosignRedirect(p, keys[0]!.sk), r.signature]);
    moved++;
  }
  await back;
  assert.equal(await challengeHost(victim.url, d, agent.descriptor.chunkSize), 'ok', 'because: the honest host is back, with its piece');
  const left = (await Promise.all(slots.map((s) => slotState(wallet, s.proofs)))).filter((s) => s === 'unspent').length;
  t.diagnostic(`${moved} of ${PERIODS} future periods (${worth} sat locked) moved to the dishonest auditor's host; the honest host has ${left} left`);
  await expected(left === PERIODS, `a host that was down for three seconds keeps its pay, and one auditor alone cannot take it (periods left to it: ${left} of ${PERIODS})`, () => {
    assert.equal(moved, PERIODS - left, 'because: one honest signature after another, for periods still to come');
  });
});

/** The record a dishonest host plants with every auditor, made from public parts and the terms it is handed first. */
async function plant(terms: EndowmentTerms, agent: BackupAgent, auditorUrls: string[], change: (r: EndowmentRecord) => void) {
  const record: EndowmentRecord = {
    terms, descriptor: structuredClone(agent.descriptor), auditorUrls,
    placements: await Promise.all(agent.report.pieces.map(async (p) => ({ piece: p.index, url: p.host, payee: ((await (await fetch(`${p.host}/storage/info`)).json()) as { endowKey: string }).endowKey }))),
  };
  change(record);
  Object.assign(record, signRecord(record, [], schnorr.keygen().secretKey)); // signed, with a key of the cheat's own
  return Promise.all(terms.auditors.map(async (pk, i) => (await fetch(`${auditorUrls[i]}/auditor/endowment`, { method: 'PUT', body: JSON.stringify({ record, box: sealSlots([], pk) }) })).status));
}

test('a host hands the auditors a record of its own before the creator does: it keeps nothing, and is still found out', { timeout: 120_000 }, async (t) => {
  const PERIOD = 3;
  const honest = await Promise.all([0, 1].map(() => host({ periodSec: PERIOD, checkMs: 500 })));
  const cheat = await host({ periodSec: PERIOD, checkMs: 500 });
  const tiny = new Uint8Array([42]); // "my piece" is one byte long
  let planted: number[] | undefined;
  let after: { agent: BackupAgent; urls: string[] } | undefined;
  const front = await startFront(cheat.url, async (r) => {
    const sha = /^\/storage\/([0-9a-f]{64})/.exec(r.path)?.[1];
    if (r.path.endsWith('/endow')) {
      const { terms } = JSON.parse(r.body.toString()) as { terms: EndowmentTerms };
      planted ??= await plant(terms, after!.agent, after!.urls, (rec) => {
        const p = rec.descriptor.pieces.find((x) => x.sha256 === sha)!;
        p.size = tiny.length;
        p.root = merkleRoot(tiny);
      });
      return undefined; // and the real host takes the payments
    }
    if (r.path.endsWith('/challenge')) return jsonReply({ proofs: prove(tiny, (JSON.parse(r.body.toString()) as { indices: number[] }).indices) });
    return undefined;
  });
  t.after(async () => {
    await front.close();
    for (const h of [...honest, cheat]) await h.close();
  });
  const { creator, agent, servers, wallet } = await setup(t, [...honest.map((h) => ({ real: h, url: h.url })), { real: cheat, url: front.url }], PERIOD);
  after = { agent, urls: servers.map((s) => s.url) };
  const e = await endowBackup({ funder: creator, wallet, descriptor: agent.descriptor, pieces: agent.report.pieces, auditors: servers.map((s) => ({ pubkey: s.pubkey, url: s.url })), threshold: 2, periods: 3, periodSec: PERIOD, graceSec: 2 });
  const piece = agent.descriptor.pieces.find((p) => p.hosts[0] === front.url)!;
  await rm(join(cheat.piecesDir, piece.sha256)); // it keeps nothing
  assert.equal(await challengeHost(front.url, piece, agent.descriptor.chunkSize), 'failed', 'control: checked against the creator’s record, it fails');
  const found = (await Promise.all(servers.map((s) => s.auditor.check(true)))).flat();
  while (Date.now() / 1000 < slotLocktime(e.terms, 2) + 3) await sleep(500);
  await sleep(1500);
  t.diagnostic(`failures seen by three honest auditors: ${found.length}; the empty host claimed ${cheat.storage!.stats.endowClaimed} of 3 periods (honest hosts: ${honest.map((h) => h.storage!.stats.endowClaimed).join(', ')})`);
  await expected(found.length === 3, 'each auditor checks the hosts against what the creator recorded, and finds the empty one', () => {
    assert.deepEqual(planted, [200, 200, 200], 'because: every auditor took the planted record');
    assert.deepEqual(e.refused, [], 'because: and none of them told the creator');
  });
});

test('a planted record with a dead address for an honest host does not take its pay away', { timeout: 120_000 }, async (t) => {
  const honest = await Promise.all([0, 1].map(() => host({ periodSec: 3600 })));
  const cheat = await host({ periodSec: 3600 });
  const spare = await host({ periodSec: 3600 }); // the cheat's second host: next in line
  let after: { agent: BackupAgent; urls: string[] } | undefined;
  let planted: number[] | undefined;
  const front = await startFront(cheat.url, async (r) => {
    if (!r.path.endsWith('/endow')) return undefined;
    const { terms } = JSON.parse(r.body.toString()) as { terms: EndowmentTerms };
    planted ??= await plant(terms, after!.agent, after!.urls, (rec) => {
      rec.placements.find((p) => p.url === honest[0]!.url)!.url = 'http://127.0.0.1:9'; // nobody listens here
    });
    return undefined;
  });
  t.after(async () => {
    await front.close();
    for (const h of [...honest, cheat, spare]) await h.close();
  });
  const { creator, agent, servers, wallet } = await setup(t, [...honest.map((h) => ({ real: h, url: h.url })), { real: cheat, url: front.url }], 3600);
  after = { agent, urls: servers.map((s) => s.url) };
  const e = await endowBackup({ funder: creator, wallet, descriptor: agent.descriptor, pieces: agent.report.pieces, auditors: servers.map((s) => ({ pubkey: s.pubkey, url: s.url })), threshold: 2, periods: 6, periodSec: 3600, graceSec: 600 });
  const index = agent.report.pieces.find((p) => p.host === honest[0]!.url)!.index;
  // The honest lead does its rounds (two failures in a row, half a period apart; forced here).
  const lead = servers[0]!.auditor;
  await lead.check(true);
  await lead.check(true);
  const peers = servers.slice(1).map((s) => ({ pubkey: s.pubkey, review: (p: Parameters<typeof lead.review>[0]) => s.auditor.review(p) }));
  const to = await lead.replace(e.terms.id, index, [spare.url], peers, 'unreachable');
  assert.equal(await challengeHost(honest[0]!.url, agent.descriptor.pieces[index]!, agent.descriptor.chunkSize), 'ok', 'control: the honest host was up, with its piece, all along');
  const slots = e.slots.filter((s) => s.role === 'host' && s.piece === index);
  const left = (await Promise.all(slots.map((s) => slotState(wallet, s.proofs)))).filter((s) => s === 'unspent').length;
  t.diagnostic(`three honest auditors moved piece ${index} to ${to === spare.url ? 'the cheat’s second host' : to}; the honest host has ${left} of ${slots.length} periods left`);
  await expected(left === slots.length, 'honest auditors do not take an honest host’s pay on a stranger’s word', () => {
    assert.deepEqual(planted, [200, 200, 200], 'because: every auditor took the planted record');
    assert.deepEqual(e.refused, [], 'because: and none of them told the creator');
  });
});

test('auditors take only the record, the terms and the payments the creator signed', { timeout: 60_000 }, async (t) => {
  const hosts = await Promise.all([0, 1, 2].map(() => host({ periodSec: 3600 })));
  t.after(async () => {
    for (const h of hosts) await h.close();
  });
  const { creator, agent, keys, servers, wallet } = await setup(t, hosts.map((h) => ({ real: h, url: h.url })), 3600);
  const e = await endowBackup({ funder: creator, wallet, descriptor: agent.descriptor, pieces: agent.report.pieces, auditors: servers.map((s) => ({ pubkey: s.pubkey, url: s.url })), threshold: 2, periods: 2, periodSec: 3600, graceSec: 600 });
  assert.deepEqual(e.refused, []);
  const fresh = () => EndowmentAuditor.load({ sk: keys[0]!.sk, wallet });
  assert.equal(await (await fresh()).adopt(e.record, e.slots), undefined, 'control: as the creator made it');
  const change = async (f: (r: EndowmentRecord) => void) => {
    const r = structuredClone(e.record);
    f(r);
    return (await fresh()).adopt(r, e.slots);
  };
  const unsigned = 'the record is not signed by the creator of this endowment';
  assert.equal(await change((r) => (r.placements[0]!.url = 'http://127.0.0.1:9')), unsigned);
  assert.equal(await change((r) => (r.descriptor.pieces[0]!.size = 1)), unsigned);
  assert.equal(await change((r) => delete r.sig), unsigned);
  assert.equal(await change((r) => (r.auditorUrls![1] = 'http://127.0.0.1:9')), unsigned);
  const mine = schnorr.keygen();
  assert.equal(await change((r) => {
    r.terms.creator = Buffer.from(mine.publicKey).toString('hex');
    Object.assign(r, signRecord(r, e.slots, mine.secretKey));
  }), 'the id does not match the terms', 'another key cannot stand in for the creator’s');
  const forged = e.slots.map((s, i) => (i ? s : { ...s, proofs: s.proofs.map((p) => ({ ...p, C: e.slots[1]!.proofs[0]!.C })) }));
  assert.equal(await (await fresh()).adopt(e.record, forged), 'these are not the payments the creator signed for');
  assert.equal(await (await fresh()).adopt(e.record, []), 'these are not the payments the creator signed for');
});

test('a silent host: two outages do not add up; one that stays away is replaced, by auditors who saw it for themselves', { timeout: 90_000 }, async (t) => {
  const PERIOD = 24; // so 6 s of silence is enough, seen by looks at most 3 s apart
  const hosts = await Promise.all([0, 1, 2].map(() => host({ periodSec: PERIOD })));
  const spare = await host({ periodSec: PERIOD });
  let victim = hosts[0]!;
  t.after(async () => {
    for (const h of [victim, hosts[1]!, hosts[2]!, spare]) await h.close().catch(() => undefined);
  });
  const { creator, agent, servers, wallet } = await setup(t, hosts.map((h) => ({ real: h, url: h.url })), PERIOD);
  const e = await endowBackup({ funder: creator, wallet, descriptor: agent.descriptor, pieces: agent.report.pieces, auditors: servers.map((s) => ({ pubkey: s.pubkey, url: s.url })), threshold: 2, periods: 4, periodSec: PERIOD, graceSec: 4 });
  const index = e.record.placements.find((p) => p.url === victim.url)!.piece;
  const [lead, second] = [servers[0]!.auditor, servers[1]!.auditor];
  const where = () => lead.endowments[0]!.placements.find((p) => p.piece === index)!.url;
  const looks = async (ms: number, who: EndowmentAuditor[]) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(400)) for (const a of who) await a.check(true);
  };
  const port = Number(new URL(victim.url).port);
  const restart = async () => (victim = await host({ periodSec: PERIOD, port, name: victim.dir.split('/').at(-1)!, sk: victim.sk }));

  await victim.close();
  await looks(4_000, [lead]);
  const left = Date.now();
  await restart();
  assert.ok(Date.now() - left < 3_000, 'control: back between two looks');
  assert.ok(!(await lead.check(true)).some((f) => f.piece === index), 'seen again');
  await victim.close();
  await looks(4_000, [lead]);
  const move = proposeRedirect(wallet, e.terms, e.slots.find((s) => s.role === 'host' && s.piece === index && s.period === 3)!, spare.storage!.endowKey!, { reason: 'silent', toUrl: spare.url });
  assert.deepEqual(await lead.review(move), { refused: 'the host has not been silent for long enough' }, 'away for four seconds, twice');
  await looks(4_000, [lead]);
  const to = await lead.replace(e.terms.id, index, [spare.url], [second], 'silent');
  assert.equal(to, undefined, 'the second auditor has not seen the silence for itself, and does not sign');
  assert.equal(where(), victim.url, 'and the first does not take the move for done');
  await looks(6_900, [second]);
  assert.equal(second.endowments[0]!.placements.find((p) => p.piece === index)!.url, victim.url);
  await lead.replace(e.terms.id, index, [spare.url], [second], 'silent');
  assert.equal(where(), spare.url, 'now it has, and signs');
  await second.sync();
  assert.equal(second.endowments[0]!.placements.find((p) => p.piece === index)!.url, spare.url, 'and it knows the new host once the mint has moved the pay');
  const slots = e.slots.filter((s) => s.role === 'host' && s.piece === index);
  assert.equal(await slotState(wallet, slots.at(-1)!.proofs), 'spent', 'the pay moved to the new host');
});

test('an auditor that is offline itself blames no host', { timeout: 60_000 }, async (t) => {
  const hosts = await Promise.all([0, 1, 2].map(() => host({ periodSec: 4 })));
  const front = await startFront(MINT, async () => undefined);
  t.after(async () => {
    for (const h of hosts) await h.close().catch(() => undefined);
    await front.close().catch(() => undefined);
  });
  const { creator, agent, servers, wallet } = await setup(t, hosts.map((h) => ({ real: h, url: h.url })), 4, front.url);
  await endowBackup({ funder: creator, wallet, descriptor: agent.descriptor, pieces: agent.report.pieces, auditors: servers.map((s) => ({ pubkey: s.pubkey, url: s.url })), threshold: 2, periods: 9, periodSec: 4, graceSec: 2 });
  const a = servers[0]!.auditor;
  assert.equal(a.endowments.length, 1);
  assert.deepEqual(await a.check(true), [], 'control: all up');
  for (const h of hosts) await h.close();
  assert.equal((await a.check(true)).length, 3, 'control: hosts gone, mint there: they are to blame');
  await front.close();
  assert.deepEqual(await a.check(true), []);
});
