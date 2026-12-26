/**
 * Max-effort review, round four (MAXREVIEW3.md, finding 32): a swap that the mint carries out after its sender has given
 * up, at everyone who claims, locks or takes in money by one: storage hosts (src/tube/storage.ts), auditors
 * (src/tube/endowment.ts), a creator who pays ahead (src/tube/backup.ts), a service's purse (src/lib/state-db.ts), a
 * payment channel (src/lib/channel-payer.ts), a seeder (src/lib/keysets.ts). Says what should hold: "not signed yet" is
 * not taken for "never", nor "in use" for "spent by someone else". Needs a test mint (PPK_MINT).
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Wallet, serializeProofs, type Proof } from '@cashu/cashu-ts';
import { schnorr } from '@noble/curves/secp256k1.js';
import type { Send } from '../src/lib/channel-receiver.ts';
import { endWith } from '../src/lib/from-disk.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { fundEndowment, grossFor, termsId, type EndowmentTerms } from '../src/lib/endowment.ts';
import { fileWallet } from '../src/lib/file-store.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { fundVouchers, voucherOutputs } from '../src/lib/voucher.ts';
import { BackupAgent } from '../src/tube/backup.ts';
import { startChecker } from '../src/tube/checker.ts';
import { endowBackup, startAuditor } from '../src/tube/endowment.ts';
import { RelayPool } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startStorage } from '../src/tube/storage.ts';
import { offerFor, sha256 } from './lib/cheating-hosts.ts';
import { Cleanup, buyCapacity, host, listen, makeVideo, newSk, noMint, now, seeder, sha, sleep, until } from './reviewret-lib.ts';
import { dirFor, keyServer, openPurse } from './maxreview3-lib.ts';
import { backedUp } from './maxreview6-lib.ts';
import { LOCKED_DB, good, slowMint, type Fate } from './maxreview10-lib.ts';
import { Quota } from './quota-store.ts';

const sum = (ps: { amount: { toNumber(): number } }[]) => ps.reduce((t, p) => t + p.amount.toNumber(), 0);

/** A storage host as the seeders run one, at this mint, that holds one piece. */
async function oneHost(clean: Cleanup, mintUrl: string) {
  const mint = new Wallet(mintUrl, { unit: 'sat' });
  await mint.loadMint();
  const [got, log] = [[] as Proof[], [] as string[]];
  const st = await startStorage({
    dir: await dirFor(clean), unit: 'sat', mintUrl, pricePerGBMonth: 10, periodSec: 1200, graceSec: 1200,
    pay: async () => ({ error: 'no channel payments in this test' }),
    endowment: { wallet: mint, deposit: async (p) => void got.push(...p) }, log: (m) => void log.push(m),
  });
  const server = await listen((req, res) => {
    const send: Send = (status, body, h = {}) => void endWith(res, status, h, body);
    void st.route(req, new URL(req.url ?? '/', 'http://x').pathname, send).then((done) => done || send(404, 'not found'), (e: Error) => send(500, e.message));
  });
  clean.add(server.close);
  const { endowKey } = (await (await fetch(`${server.url}/storage/info`)).json()) as { endowKey: string };
  const bytes = new Uint8Array(randomBytes(500));
  const piece = sha(bytes);
  const { price } = (await (await fetch(`${server.url}/storage/${piece}`, { method: 'PUT', body: bytes })).json()) as { price: number };
  const post = async (what: string, body: unknown) => {
    const r = await fetch(`${server.url}/storage/${piece}/${what}`, { method: 'POST', body: JSON.stringify(body) });
    return { status: r.status, said: await r.text() };
  };
  return { st, mint, got: () => sum(got), log, endowKey, piece, price, post };
}

describe('the mint carries a swap out after its sender has given up', { skip: noMint, timeout: 170_000 }, () => {
  for (const how of [undefined, 'at work', 'between two questions'] as (Fate | undefined)[])
    it(`a storage host has the pay of a voucher it claims ${how ? `(the mint: ${how})` : '(control: nothing goes wrong)'}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await slowMint(clean);
      const h = await oneHost(clean, mint.url);
      const w = await ViewerWallet.open(mint.url);
      await w.topUp(40);
      const salt = randomBytes(32).toString('hex');
      const [voucher] = await fundVouchers(w, voucherOutputs(h.mint, { piece: h.piece, salt, hostKey: h.endowKey, refundKey: newSecpKey().pk, locktime: now() + 7200, net: h.price, count: 1 }));
      mint.next = how;
      // (A checker hands it in: any answer but a 5xx is the last word to it, src/tube/checker.ts.)
      const said = [await h.post('voucher', { proofs: serializeProofs(voucher!), salt })];
      await mint.go();
      if (said[0]!.status >= 500) said.push(await h.post('voucher', { proofs: serializeProofs(voucher!), salt }));
      t.diagnostic(`a voucher worth ${h.price} to it; it said: ${said.map((x) => `${x.status} ${x.said}`).join(', then ')}; ${h.got()} sat came in; the mint carried out ${mint.done} swap(s) after the line broke`);
      assert.equal(h.got(), h.price, 'the voucher is spent, by the host itself, and what it became is gone');
      assert.equal(h.st.pieces()[0]!.periodsPaid, 1, 'and the piece counts as not paid for');
    });

  for (const how of [undefined, 'at work', 'between two questions'] as (Fate | undefined)[])
    it(`a storage host has the pay of an endowment’s period that is over ${how ? `(the mint: ${how})` : '(control: nothing goes wrong)'}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await slowMint(clean);
      const h = await oneHost(clean, mint.url);
      const w = await ViewerWallet.open(mint.url);
      await w.topUp(40);
      const t0: Omit<EndowmentTerms, 'id'> = { creator: Buffer.from(schnorr.keygen().publicKey).toString('hex'), mint: mint.url, unit: 'sat', auditors: [newSecpKey().pk], threshold: 1, start: now(), periodSec: 3, periods: 1, graceSec: 0 };
      const terms = { ...t0, id: termsId(t0) };
      const slots = await fundEndowment(w, h.mint, terms, [{ period: 0, payee: h.endowKey, role: 'host', piece: 0, sha: h.piece, amount: grossFor(h.price, h.mint.getKeyset().fee, 2) }]);
      assert.equal((await h.post('endow', { terms, slots: slots.map((s) => ({ period: s.period, proofs: serializeProofs(s.proofs) })) })).status, 200, 'control: taken');
      while (now() < terms.start + 5) await sleep(200);
      mint.next = how;
      await h.st.tick();
      await mint.go();
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120_000 }); // (it tries again half a minute later)
      await h.st.tick();
      t.diagnostic(`one period due, worth ${h.price}: ${h.got()} sat came in; claimed ${h.st.stats.endowClaimed}, "moved away by the auditors" ${h.st.stats.endowRedirected}; the mint carried out ${mint.done} swap(s) after the line broke`);
      assert.ok(h.got() >= h.price, 'it claimed the payment itself, and took it for moved by the auditors: what it became is gone');
    });

  for (const how of [undefined, 'at work', 'between two questions'] as (Fate | undefined)[])
    it(`an auditor has its fee ${how ? `(the mint: ${how})` : '(control: nothing goes wrong)'}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await slowMint(clean);
      const b = await backedUp(clean, mint.url, 2, 0);
      const key = newSecpKey();
      const a = await startAuditor({ name: 'A', dir: join(b.root, 'auditor'), mintUrl: mint.url, sk: key.sk, tickMs: 3_600_000, log: () => undefined });
      clean.add(() => a.close());
      const e = await endowBackup({ funder: b.creator, wallet: b.wallet, descriptor: b.agent.descriptor, pieces: b.agent.report.pieces, auditors: [{ pubkey: a.pubkey, url: a.url }], threshold: 1, periods: 1, periodSec: 3, graceSec: 0 });
      while (now() < e.terms.start + 5) await sleep(200);
      mint.which = (secret) => secret.includes(a.pubkey) && /"refund"/.test(secret) && secret.split(a.pubkey).length > 2; // (its own fee: it is among the lock's keys, and the refund key too)
      mint.next = how;
      let got = await a.auditor.claimFees();
      await mint.go();
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120_000 });
      got += await a.auditor.claimFees();
      t.diagnostic(`one fee due: ${got} sat came in; the mint carried out ${mint.done} swap(s) after the line broke`);
      assert.equal(got, 1, 'it claimed the fee itself, and took it for spent by others: what it became is gone');
    });
});

/** A creator with a program’s wallet, whose backup is at three hosts, and a checker. */
async function creatorAway(clean: Cleanup, mintUrl: string) {
  const b = await backedUp(clean, mintUrl, 0, 0);
  const store = await fileWallet(join(b.root, 'wallet.json'));
  clean.add(() => store.close());
  const wallet = await ViewerWallet.open(mintUrl, { store });
  await wallet.topUp(300);
  let saved = '';
  const agent = await BackupAgent.create({
    blobs: [2_000, 30_000].map((n) => new Uint8Array(randomBytes(n))), manifestSha256: sha256(new Uint8Array([2])), title: 'Away', k: 2, n: 3, mint: mintUrl, unit: 'sat', payer: await ChannelPayer.load(wallet),
    offers: b.hosts.slice(0, 3).map((h, i) => offerFor(h, b.urls[i]!, mintUrl, 10 + i, 3600)), store: { load: async () => saved, save: async (s) => void (saved = s) },
  });
  const checker = await startChecker({ name: 'C', dir: join(b.root, 'checker'), allow: () => true, tickMs: 3_600_000, ohttp: false });
  clean.add(() => checker.close());
  const vouchers = () => (JSON.parse(saved) as { vouchers?: { state: string; amount: number }[] }).vouchers ?? [];
  /** Leaves, a month ago: all it locks can be taken back now. */
  const leave = async (t: TestContext) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 30 * 86_400_000 });
    try {
      return await agent.leave({ checkers: [checker.url], periods: 2 }).then(() => undefined, (e: Error) => e.message);
    } finally {
      t.mock.timers.reset();
    }
  };
  return { wallet, agent, vouchers, leave, held: () => sumOf(vouchers().filter((v) => v.state === 'held')) };
}
const sumOf = (vs: { amount: number }[]) => vs.reduce((t, v) => t + v.amount, 0);

describe('the mint carries a swap out after its sender has given up: a creator who paid hosts ahead', { skip: noMint, timeout: 170_000 }, () => {
  for (const [title, how, times] of [['(control: nothing goes wrong)', undefined, 1], ['(the mint: at work, for a while)', 'at work', 2], ['(the mint: between two questions)', 'between two questions', 1]] as [string, Fate | undefined, number][])
    it(`has back what no host claimed ${title}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await slowMint(clean);
      const c = await creatorAway(clean, mint.url);
      const before = c.wallet.balance;
      assert.equal(await c.leave(t), undefined, 'control: it leaves');
      const [locked, spent] = [c.held(), c.agent.report.spent];
      mint.next = how;
      await c.agent.back();
      for (let i = 1; i < times; i++) await c.agent.settleVouchers();
      await mint.go();
      for (let i = 0; i < 2; i++) await c.agent.settleVouchers();
      t.diagnostic(`${locked} sat were locked, and nobody claimed any; ${before - c.wallet.balance} sat are missing in the end (the mint’s fees among them); it counts ${c.agent.report.spent - spent} sat as paid to the hosts; still held ${c.held()}`);
      assert.equal(c.agent.report.spent, spent, 'its own taking back is taken for a host’s claim: the outputs are never asked for again');
      assert.ok(c.wallet.balance >= before - 12, 'all but the fees');
    });

  for (const how of ['at work', 'on its way'] as Fate[])
    it(`has back what it locked for hosts when the answer was lost (the mint: ${how})`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await slowMint(clean);
      const c = await creatorAway(clean, mint.url);
      const before = c.wallet.balance;
      mint.next = how;
      mint.silent = true;
      const said = await c.leave(t);
      await c.agent.back(); // (as the program does at its next run)
      const kept = c.vouchers().length;
      await mint.go();
      await until(async () => (await c.wallet.idle(), !c.wallet.interruptedBalance), 20_000, 500);
      for (let i = 0; i < 2; i++) await c.agent.settleVouchers();
      const left = await good(c.wallet);
      t.diagnostic(`leaving failed: "${said}"; ${kept} payments on record then; in the end the wallet shows ${c.wallet.balance} sat of ${before}, and ${left} of them are good; the mint carried out ${mint.done} swap(s) after its sender had given up`);
      assert.ok(said, 'control: it could not leave');
      assert.equal(mint.done, 1, 'the mint did carry it out');
      assert.equal(c.wallet.balance, left, 'the wallet shows what it has');
      assert.ok(left >= before - 5, 'what was locked is on record nowhere, and so is the change');
    });
});

describe('the mint carries a swap out after its sender has given up: takers of payments, and channels', { skip: noMint, timeout: 170_000 }, () => {
  for (const [title, how, meanwhile] of [['(control: nothing goes wrong)', undefined], ['(the mint: at work)', 'at work'], ['(the mint: at work, and its database locked for the second try)', 'at work', LOCKED_DB]] as [string, Fate | undefined, typeof LOCKED_DB | undefined][])
    it(`a service has the payment it took in ${title}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await slowMint(clean);
      const { purse, log } = await openPurse(clean, mint.url);
      const w = await ViewerWallet.open(mint.url);
      await w.topUp(80);
      const { token } = await w.pay(50);
      if (meanwhile) mint.meanwhile = meanwhile;
      mint.next = how;
      const said = await purse.redeem(token).then((n) => `took ${n}`, (e: Error) => e.message);
      await mint.go();
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120_000 });
      await purse.recoverLost();
      t.diagnostic(`50 sat paid: "${said}"; ${purse.balance} sat in the purse in the end; the mint carried out ${mint.done} swap(s) after the line broke; ${log.at(-1) ?? ''}`);
      assert.equal(purse.balance, 50, 'the mint made it, and nobody asks for it');
    });

  for (const how of [undefined, 'at work', 'on its way'] as (Fate | undefined)[])
    it(`what a viewer locks in a payment channel is known to its device ${how ? `(the mint: ${how})` : '(control: nothing goes wrong)'}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await slowMint(clean);
      const k = await keyServer(clean, mint.url, 4, { channels: {} });
      const w = await ViewerWallet.open(mint.url, { store: new Quota().store() });
      await w.topUp(64);
      const payer = await ChannelPayer.load(w, new Quota().store());
      mint.next = how;
      mint.silent = true;
      const said = await payer.buy(k.ks.url, k.keyUrl(0), 1, { capacity: 20, lifetime: 900 }).then((r) => `paid (${r.res.status})`, (e: Error) => e.message);
      await payer.settle().catch(() => undefined); // (as at the end of a viewing)
      await mint.go();
      await w.takeBackInterrupted(); // ("Take it back")
      await payer.settle().catch(() => undefined);
      const [here, there] = [await good(w), payer.lockedRemaining];
      t.diagnostic(`64 sat, a channel of 20: "${said}"; in the end the wallet shows ${w.balance} sat, of which ${here} are good, and ${there} are in channels its device knows of; the mint carried out ${mint.done} swap(s) after its sender had given up`);
      assert.ok(here + there >= 64 - 6, 'the mint has locked it, and the device has forgotten the channel');
    });

  for (const how of [undefined, 'at work'] as (Fate | undefined)[])
    it(`a seeder gives what it was paid for ahead ${how ? `(the mint: ${how})` : '(control: nothing goes wrong)'}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await slowMint(clean);
      const relay = await startRelay({ name: 'R' });
      clean.add(() => relay.close());
      const pool = new RelayPool([relay.url]);
      clean.add(() => pool.close());
      const video = makeVideo();
      const free = await host([video]);
      clean.add(() => free.close());
      const s = await seeder(await dirFor(clean), pool, { mintUrl: mint.url });
      clean.add(() => s.close());
      const w = await ViewerWallet.open(mint.url);
      await w.topUp(40);
      const creator = newSk();
      const paid = await w.pay(20);
      const purse = { pay: async () => paid } as unknown as ViewerWallet;
      mint.next = how;
      const first = await buyCapacity(s.url, creator, video, purse, { segments: 20, sources: [free.url] });
      await mint.go();
      // (An agent sends the same order again when it is told to, and takes any other refusal for the last word: src/tube/retainer.ts.)
      let last = first;
      for (let i = 0; i < 3 && last.status === 503; i++) (await sleep(300), (last = await buyCapacity(s.url, creator, video, purse, { ...first.order })));
      t.diagnostic(`20 segments for 20 sat: ${first.status} ${first.body.error ?? 'a receipt'}${last === first ? '' : `, then ${last.status} ${last.body.error ?? 'a receipt'}`}; the mint carried out ${mint.done} swap(s) after the line broke`);
      assert.equal(last.status, 200, 'it has the money, and says that it was refused');
    });
});
