/**
 * Review of 47e5479 (MAXREVIEW3.md): what was built for a mint that changes its keyset (src/tube/watchtower.ts,
 * inKeysetNow), and what still knows only the keysets of its own start (src/lib/endowment.ts: proposeRedirect,
 * checkRedirect, acceptSlots; src/tube/endowment.ts: replace). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Wallet } from '@cashu/cashu-ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { BackupAgent } from '../src/tube/backup.ts';
import { endowBackup, startAuditor } from '../src/tube/endowment.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startWatchtower } from '../src/tube/watchtower.ts';
import { offerFor, realHost, sha256, startFront } from './lib/cheating-hosts.ts';
import { Cleanup, noMint, sleep } from './reviewret-lib.ts';
import { FROM_A_PROXY, dirFor, keyServer } from './maxreview3-lib.ts';
import { rotatingMint } from './maxreview6-lib.ts';

describe('a watchtower that holds the close of a channel, at a mint that has changed its keyset', { skip: noMint, timeout: 90_000 }, () => {
  for (const [title, fails] of [['closes it (control)', 0], ['closes it also when the mint’s list of keysets cannot be read at the first try', 1]] as [string, number][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await rotatingMint();
      clean.add(mint.close);
      const log: string[] = [];
      const tower = await startWatchtower({ name: 'T', dir: join(await dirFor(clean), 'tower'), mintUrl: mint.url, fee: 0, checkMs: 300, log: (m) => void log.push(m) });
      clean.add(() => tower.close());
      const k = await keyServer(clean, mint.url, 8, { channels: { minLifetime: 1, closeMarginSec: 2, checkMs: 3_600_000, watchtower: { url: tower.url, accountSk: newSecpKey().sk, everyMs: 3_600_000, leadSec: 8 } } });
      const w = await ViewerWallet.open(mint.url);
      await w.topUp(60);
      const start = w.balance;
      const payer = await ChannelPayer.load(w);
      for (let i = 0; i < 3; i++) assert.equal((await payer.buy(k.ks.url, k.keyUrl(i), 4, { capacity: 16, lifetime: 16, margin: 1 })).res.status, 200);
      await k.ks.uploadToTower();
      const { expiry } = payer.list()[0]!;
      k.ks.server.closeAllConnections();
      await new Promise((r) => k.ks.server.close(r));
      mint.rotated = true;
      // (The mint has just been started again with its new keyset.)
      let left = fails;
      mint.instead = (path) => (path === '/v1/keysets' && left-- > 0 ? [503, FROM_A_PROXY] : undefined);
      while (Date.now() < expiry * 1000 + 1500) await sleep(200);
      mint.instead = undefined;
      for (let i = 0; i < 2; i++) await payer.settle().catch(() => undefined);
      t.diagnostic(`closed by the tower: ${tower.stats.submitted}, given up: ${tower.stats.failed}; the viewer had ${start} sat, bought for 12, and has ${w.balance}; ${log.filter((m) => /mint/.test(m)).at(-1)?.replace(/[0-9a-f]{40,}/g, '…') ?? ''}`);
      assert.equal(tower.stats.submitted, 1, 'if it cannot read the new keyset at that moment, it takes “keyset is inactive” for the mint’s last word on this close, and gives it up for good');
    });
});

describe('three auditors of an endowed backup, one of whose hosts has lost its piece', { skip: noMint, timeout: 120_000 }, () => {
  for (const [title, rotates, restart, silent, breaks] of [
    ['move the piece and its payments to another host (control)', false, false, false],
    ['move the piece and its payments to another host, also when the mint has changed its keyset since they were started', true, false, false],
    ['move them to another host that runs since before that change (the auditors were started again)', true, true, false],
    ['move them to another host that does not answer just when the payments are handed to it', false, false, true],
    ['move the rest of them a round later, when the mint is away after the first', false, false, false, true],
  ] as [string, boolean, boolean, boolean, boolean?][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await rotatingMint();
      clean.add(mint.close);
      const root = await dirFor(clean);
      const relay = await startRelay({ name: 'R' });
      clean.add(() => relay.close());
      const hosts = await Promise.all([0, 1, 2, 3].map((i) => realHost({ root, name: `host-${i}`, mint: mint.url, relay: relay.url, pricePerGBMonth: 10, periodSec: 3600 })));
      clean.add(async () => void (await Promise.all(hosts.map((h) => h.close().catch(() => undefined)))));
      const spare = hosts[3]!;
      let uploads = 0;
      let [handed, away] = [0, silent];
      const toSpare = await startFront(spare.url, (r) => {
        if (r.method === 'PUT') uploads++;
        if (!r.path.endsWith('/endow') || (handed++, !away)) return undefined;
        away = false;
        return { status: 503, body: 'starting' };
      });
      clean.add(toSpare.close);
      const creator = await ViewerWallet.open(mint.url);
      await creator.topUp(300);
      const agent = await BackupAgent.create({
        blobs: [2_000, 60_000].map((n) => new Uint8Array(randomBytes(n))), manifestSha256: sha256(new Uint8Array([1])), title: 'Endowed', plain: true, k: 2, n: 3, mint: mint.url, unit: 'sat', payer: await ChannelPayer.load(creator),
        offers: hosts.slice(0, 3).map((h, i) => offerFor(h, h.url, mint.url, 10 + i, 3600)),
      });
      const keys = [newSecpKey(), newSecpKey(), newSecpKey()];
      const log: string[] = [];
      const start = (i: number, port?: number) => startAuditor({ name: `Auditor ${i}`, dir: join(root, `auditor-${i}`), mintUrl: mint.url, sk: keys[i]!.sk, tickMs: 3_600_000, ...(port && { port }), log: (m) => void log.push(m) });
      const auditors = await Promise.all(keys.map((_, i) => start(i)));
      clean.add(async () => void (await Promise.all(auditors.map((a) => a.close().catch(() => undefined)))));
      const wallet = new Wallet(mint.url, { unit: 'sat' });
      await wallet.loadMint();
      const e = await endowBackup({ funder: creator, wallet, descriptor: agent.descriptor, pieces: agent.report.pieces, auditors: auditors.map((a) => ({ pubkey: a.pubkey, url: a.url })), threshold: 2, periods: 2, periodSec: 3600, graceSec: 600 });
      assert.deepEqual(e.refused, [], 'control: all hosts and auditors have taken it');
      const lost = e.record.placements.find((p) => p.url === hosts[0]!.url)!.piece;
      const sha = agent.descriptor.pieces[lost]!.sha256;
      mint.rotated = rotates;
      if (restart) for (const [i, a] of auditors.entries()) (await a.close(), (auditors[i] = await start(i, Number(new URL(a.url).port))));
      await rm(join(hosts[0]!.piecesDir, sha));
      const lead = auditors[0]!.auditor;
      let moves = 0;
      if (breaks) mint.instead = (path) => (path === '/v1/swap' && ++moves >= 2 ? [503, 'busy'] : undefined);
      const round = () => lead.tick({ lead: true, candidates: async () => [toSpare.url] });
      for (let i = 0; i < 4; i++) (await round(), (mint.instead = undefined));
      const at = lead.endowments[0]!.placements.find((p) => p.piece === lost)!.url;
      const there = (await fetch(`${spare.url}/storage/${sha}/status`).then((r) => (r.ok ? r.json() : {}))) as { paidUntil?: number };
      t.diagnostic(`after four rounds the auditors have the piece at ${at === toSpare.url ? 'the new host' : 'the one that lost it'}; uploads of the rebuilt piece: ${uploads}; payments handed over: ${handed} times; the new host is paid until ${there.paidUntil ? new Date(there.paidUntil * 1000).toISOString() : '(nothing)'}; refused by the mint for the old keyset: ${mint.refused}; ${log.filter((m) => /repair|refused|did not take/.test(m)).at(-1) ?? ''}`);
      assert.equal(at, toSpare.url, 'the outputs of a move are of the keyset the auditor knows from its start, and nothing makes it look again but its own next fee (a period away; never, if it is unpaid)');
      assert.ok(there.paidUntil, 'the payments are handed over once, and refused if their keyset is newer than the host’s start: they are locked to a host that does not know of them, and that drops the piece as unpaid');
      assert.ok(there.paidUntil >= e.record.terms.start + 2 * 3600 - 1, 'both periods are the new host’s: what was left behind would go to the host that lost the piece');
    });
});
