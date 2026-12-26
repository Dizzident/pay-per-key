/**
 * The creator's own copy, checkers, and pay made ahead (docs/BACKUPS.md).
 * Needs the test mint on :3338.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Wallet, serializeProofs } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { claimSlot } from '../src/lib/endowment.ts';
import { fundVouchers, voucherOutputs } from '../src/lib/voucher.ts';
import { startRelay } from '../src/tube/relay.ts';
import { BackupAgent, type AgentOptions } from '../src/tube/backup.ts';
import { startChecker } from '../src/tube/checker.ts';
import { offerFor, realHost, sha256, startFront, type RealHost } from './lib/cheating-hosts.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let root: string;
let relay: Awaited<ReturnType<typeof startRelay>>;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'ppk-checker-'));
  relay = await startRelay({ name: 'R' });
});
after(async () => {
  await relay.close();
  await rm(root, { recursive: true, force: true });
});
let made = 0;
const realHosts = (n: number, periodSec = 3600, checkMs?: number) => Promise.all(Array.from({ length: n }, () => realHost({ root, name: `host-${made++}`, mint: MINT, relay: relay.url, pricePerGBMonth: 10, periodSec, checkMs })));
const offersOf = (hosts: RealHost[], periodSec = 3600, urls = hosts.map((h) => h.url)) => hosts.map((h, i) => offerFor(h, urls[i]!, MINT, 10, periodSec));
const video = () => [2_000, 200_000, 150_001].map((n) => new Uint8Array(randomBytes(n)));
const memory = () => {
  const m = { bytes: null as Uint8Array | null, load: async () => m.bytes, save: async (b: Uint8Array) => void (m.bytes = b.slice()) };
  return m;
};
async function backUp(offers: ReturnType<typeof offerFor>[], o: { k: number; n: number } & Partial<AgentOptions>) {
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(400);
  const blobs = video();
  const agent = await BackupAgent.create({ blobs, manifestSha256: sha256(blobs[0]!), title: 'A title', offers, mint: MINT, unit: 'sat', payer: await ChannelPayer.load(wallet), ...o });
  return { agent, wallet, blobs };
}
const same = (got: Map<string, Uint8Array>, blobs: Uint8Array[]) => blobs.every((b) => Buffer.from(got.get(sha256(b)) ?? []).equals(Buffer.from(b)));

test('every host goes at once: the video comes back from the creator’s own copy, and a damaged own copy from the hosts', { timeout: 60_000 }, async (t) => {
  const hosts = await realHosts(6);
  t.after(async () => {
    for (const h of hosts) await h.close();
  });
  const own = memory();
  const { agent, blobs } = await backUp(offersOf(hosts.slice(0, 3)), { k: 2, n: 3, own });
  own.bytes![5_000]! ^= 1;
  assert.equal(await agent.checkOwn(), true);
  assert.equal(Buffer.compare(Buffer.from(own.bytes!), Buffer.concat(blobs)), 0, 'the damage is found and made good');
  for (const h of hosts.slice(0, 3)) await h.storage!.wipe();
  assert.equal(await agent.check(true), 3);
  await assert.rejects(agent.restore(), /only 0/, 'control: the hosts have nothing left');
  assert.equal(await agent.repair(offersOf(hosts), MINT, 'sat'), 3, 'all three pieces are placed again');
  assert.ok(same(await agent.restore(), blobs), 'and restore the video from the new hosts');
});

test('when this device is offline, hosts are not held to blame for it', { timeout: 60_000 }, async (t) => {
  const hosts = await realHosts(3);
  let down = false;
  const fronts = await Promise.all(hosts.map((h) => startFront(h.url, (r) => (down ? (r.res.destroy(), 'handled') : undefined))));
  t.after(async () => {
    for (const x of [...fronts, ...hosts]) await x.close();
  });
  let online = false;
  const { agent } = await backUp(offersOf(hosts, 3600, fronts.map((f) => f.url)), { k: 2, n: 3, silentLimitMs: 0, online: async () => online });
  down = true;
  assert.equal(await agent.check(true), 0, 'nobody answers us, the mint included: our fault');
  assert.equal(agent.report.failedChecks, 0);
  online = true;
  assert.equal(await agent.check(true), 3, 'control: with the mint answering, it is the hosts');
});

test('a host that was silent for days is given nothing for a month, one that lost its piece never again', { timeout: 60_000 }, async (t) => {
  const hosts = await realHosts(3);
  let down = false;
  const fronts = await Promise.all(hosts.map((h) => startFront(h.url, (r) => (down ? (r.res.destroy(), 'handled') : undefined))));
  t.after(async () => {
    for (const x of [...fronts, ...hosts]) await x.close();
  });
  const { agent } = await backUp(offersOf(hosts, 3600, fronts.map((f) => f.url)), { k: 2, n: 3, silentLimitMs: 0, online: async () => true });
  await hosts[0]!.storage!.wipe();
  assert.equal(await agent.check(true), 1);
  down = true;
  assert.equal(await agent.check(true), 2);
  const free = () => agent.candidates(offersOf(hosts), MINT, 'sat', 1000).length;
  assert.equal(free(), 0, 'control: none of the three now');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * 86_400_000 });
  assert.equal(free(), 2, 'the two that were only away');
});

test('a ceiling on the monthly cost: dearer hosts are not used', { timeout: 60_000 }, async (t) => {
  const hosts = await realHosts(3);
  t.after(async () => {
    for (const h of hosts) await h.close();
  });
  // The least a period can cost is 1 sat: 720 a month each, with periods of an hour.
  await assert.rejects(backUp(offersOf(hosts), { k: 2, n: 3, maxMonthly: 2_000 }), /found 0/);
  await backUp(offersOf(hosts), { k: 2, n: 3, maxMonthly: 2_200 });
});

test('left to two checkers: hosts are checked and paid while the creator is away, a cheat is not, and what is left comes back', { timeout: 120_000 }, async (t) => {
  const PERIOD = 4;
  const hosts = await realHosts(3, PERIOD, 500);
  const allow = (url: string) => hosts.some((h) => h.url === url);
  const checkers = await Promise.all([0, 1].map((i) => startChecker({ name: `C${i}`, dir: join(root, `checker-${i}`), allow, tickMs: 300 })));
  t.after(async () => {
    for (const x of [...checkers, ...hosts]) await x.close().catch(() => undefined);
  });
  let saved = '';
  const { agent, wallet, blobs } = await backUp(offersOf(hosts, PERIOD), { k: 2, n: 3, store: { load: async () => saved, save: async (s) => void (saved = s) } });
  const secret = (JSON.parse(saved) as { secret: string }).secret;
  const before = wallet.balance;
  assert.equal(await agent.check(), 0, 'the first period: paid at once');
  const { locked } = await agent.leave({ checkers: checkers.map((c) => c.url), periods: 5 });
  assert.ok(before - wallet.balance >= locked && locked >= 3 * 5, `${locked} sat locked`);
  await assert.rejects(agent.leave({ checkers: [checkers[0]!.url], periods: 1 }), /already left/);

  // What a checker holds says nothing of the video, its creator, or the keys.
  const held = await readFile(join(root, 'checker-0', 'jobs.json'), 'utf8');
  for (const x of ['A title', secret, sha256(blobs[0]!), agent.keyOf(0)!]) assert.ok(!held.includes(x));

  // One checker goes, and one host throws half its piece away.
  await checkers[0]!.close();
  await sleep(1.5 * PERIOD * 1000);
  const cheat = hosts[0]!;
  const paidWhenCaught = cheat.storage!.stats.periodsPaid;
  assert.ok(paidWhenCaught >= 1, 'control: it was paid while it was honest');
  await cheat.storage!.corrupt(cheat.storage!.pieces()[0]!.sha256, 0.5);
  await sleep(2.5 * PERIOD * 1000);
  // (Unpaid for a period and a grace of one, its hosts would have deleted the pieces by now.)
  for (const h of hosts.slice(1)) assert.ok(h.storage!.pieces().length === 1 && h.storage!.stats.periodsPaid >= 3, `an honest host was paid ${h.storage!.stats.periodsPaid} periods`);
  assert.ok(cheat.storage!.stats.periodsPaid <= paidWhenCaught, 'the cheat got nothing more');

  const reports = await agent.back();
  assert.equal(reports[0]!.report, undefined, 'the checker that went is missed, and that is all');
  const seen = reports[1]!.report!.pieces.find((p) => p.url === cheat.url)!;
  assert.ok(seen.failures.some((f) => f.result === 'failed'), 'the other one saw it');
  assert.equal(checkers[1]!.jobs(), 0, 'and keeps nothing');
  const paidAhead = agent.report.pieces.map((p) => p.periodsPaid);
  assert.deepEqual(paidAhead, agent.report.pieces.map((p) => hosts.find((h) => h.url === p.host)!.storage!.stats.periodsPaid), 'the agent knows what was paid');

  assert.equal(await agent.check(), 1, 'the creator looks for themselves, and finds the cheat');
  const purse = wallet.balance;
  await agent.check(true);
  agent.report.pieces.forEach((p, i) => assert.equal(p.periodsPaid, paidAhead[i]! + (p.state === 'ok' ? 1 : 0)));
  assert.equal(wallet.balance, purse, 'paid with what was made ahead, not from the wallet again');
});

test('a voucher: only its host can spend it, once, for a period; the creator has it back after its locktime', { timeout: 60_000 }, async (t) => {
  const [h, other] = await realHosts(2);
  t.after(async () => {
    for (const x of [h!, other!]) await x.close();
  });
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(100);
  const w = new Wallet(MINT, { unit: 'sat' });
  await w.loadMint();
  const piece = new Uint8Array(randomBytes(50_000));
  const sha = sha256(piece);
  for (const x of [h!, other!]) await fetch(`${x.url}/storage/${sha}`, { method: 'PUT', body: piece });
  const hand = async (to: RealHost, proofs: Parameters<typeof serializeProofs>[0]) => {
    const r = await fetch(`${to.url}/storage/${sha}/voucher`, { method: 'POST', body: JSON.stringify({ proofs: serializeProofs(proofs), salt }) });
    return { status: r.status, text: await r.text() };
  };
  const salt = randomBytes(32).toString('hex');
  const refund = newSecpKey();
  const now = Math.floor(Date.now() / 1000);
  const make = async (locktime: number, count = 1) => fundVouchers(wallet, voucherOutputs(w, { piece: sha, salt, hostKey: h!.storage!.endowKey!, refundKey: refund.pk, locktime, net: 1, count }));

  const [a, b] = await make(now + 3600, 2);
  assert.match((await hand(other!, a!)).text, /not locked to this host/);
  await assert.rejects(claimSlot(w, a!, newSecpKey().sk), 'a checker cannot spend it');
  await assert.rejects(claimSlot(w, a!, refund.sk), 'nor can the creator take it back early');
  const twice = await Promise.all([hand(h!, a!), hand(h!, a!)]);
  assert.deepEqual(twice.map((r) => r.status), [200, 200], 'two checkers with the same one, at once');
  assert.equal((await hand(h!, a!)).status, 200);
  assert.equal(h!.storage!.stats.periodsPaid, 1, 'one period, however often it is handed in');
  assert.equal((await hand(h!, b!)).status, 200);
  assert.equal(h!.storage!.stats.periodsPaid, 2, 'another is another period');

  const [late] = await make(now + 3);
  assert.match((await hand(h!, late!)).text, /take it back/, 'one the creator could soon take back is refused');
  await sleep(5_000);
  assert.ok((await claimSlot(w, late!, refund.sk)).length > 0, 'and the creator does');
});

test('a checker asks no address it does not know, and tells nobody else what it saw', { timeout: 30_000 }, async (t) => {
  const c = await startChecker({ name: 'C', dir: join(root, 'checker-x'), allow: (u) => u === 'http://known.test', maxJobs: 1 });
  t.after(() => c.close());
  const job = (url: string, token = randomBytes(32).toString('hex'), more = {}) => ({ token, until: Date.now() / 1000 + 1000, pieces: [{ url, sha256: '1'.repeat(64), root: '2'.repeat(64), size: 5000, chunkSize: 4096, everySec: 3600, pay: [] }], ...more });
  const put = (j: unknown) => fetch(`${c.url}/checker/job`, { method: 'PUT', body: JSON.stringify(j) }).then((r) => r.status);
  assert.equal(await put(job('http://127.0.0.1:22')), 400);
  assert.equal(await put(job('http://known.test', 'short')), 400);
  assert.equal(await put(job('http://known.test', undefined, { pieces: [] })), 400);
  assert.equal(await put('no job'), 400);
  const mine = job('http://known.test');
  assert.equal(await put(mine), 200);
  assert.equal(await put(mine), 200, 'the same again: its answer was lost');
  assert.equal(await put(job('http://known.test')), 503, 'full');
  const get = (token: string, method = 'GET') => fetch(`${c.url}/checker/job`, { method, headers: { Authorization: `Bearer ${token}` } }).then((r) => r.status);
  assert.equal(await get('f'.repeat(64)), 404);
  assert.equal(await get(mine.token), 200);
  assert.equal(await get(mine.token, 'DELETE'), 200);
  assert.equal(await get(mine.token), 404);
});
