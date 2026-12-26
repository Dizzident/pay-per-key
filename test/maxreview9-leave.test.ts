/**
 * Review of 073a5d3 (MAXREVIEW3.md): pay made ahead for a backup's hosts (src/tube/backup.ts: leave, back, pay,
 * settleVouchers). Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { BackupAgent } from '../src/tube/backup.ts';
import { startChecker } from '../src/tube/checker.ts';
import { startRelay } from '../src/tube/relay.ts';
import { offerFor, realHost, sha256, startFront } from './lib/cheating-hosts.ts';
import { Cleanup, noMint, sleep, until } from './reviewret-lib.ts';
import { dirFor, front, FROM_A_PROXY } from './maxreview3-lib.ts';

/** A video's backup at three hosts, whose first period is paid, and a checker. */
async function scene(t: TestContext, periodSec: number) {
  const clean = new Cleanup();
  t.after(clean.run);
  const [mint, root, relay] = [await front(clean), await dirFor(clean), await startRelay({ name: 'R' })];
  clean.add(() => relay.close());
  const hosts = await Promise.all([0, 1, 2].map((i) => realHost({ root, name: `h${i}`, mint: mint.url, relay: relay.url, pricePerGBMonth: 10, periodSec, checkMs: 500 })));
  clean.add(async () => void (await Promise.all(hosts.map((h) => h.close()))));
  // The third question about where to lock pay for a host gets no answer, if asked for.
  const lines = { cut: false, asked: 0 };
  const at = await Promise.all(hosts.map((h) => startFront(h.url, (r) => (r.path === '/storage/info' && lines.cut && ++lines.asked === 3 ? (r.res.destroy(), 'handled') : undefined))));
  clean.add(async () => void (await Promise.all(at.map((x) => x.close()))));
  const checker = await startChecker({ name: 'C', dir: join(root, 'checker'), allow: (url) => at.some((x) => x.url === url), tickMs: 200, ohttp: false });
  clean.add(() => checker.close());
  const wallet = await ViewerWallet.open(mint.url);
  await wallet.topUp(600);
  const payer = await ChannelPayer.load(wallet);
  const blobs = [2_000, 40_000].map((n) => new Uint8Array(randomBytes(n)));
  let saved = '';
  const agent = await BackupAgent.create({
    blobs, manifestSha256: sha256(blobs[0]!), title: 'A title', k: 2, n: 3, mint: mint.url, unit: 'sat', payer,
    offers: hosts.map((h, i) => offerFor(h, at[i]!.url, mint.url, 10, periodSec)), store: { load: async () => saved, save: async (s) => void (saved = s) },
  });
  assert.equal(await agent.check(), 0, 'control: every host has its piece');
  const paid = () => hosts.reduce((x, h) => x + h.storage!.stats.periodsPaid, 0);
  assert.equal(paid(), 3, 'control: the first period is paid');
  const held = () => ((JSON.parse(saved) as { vouchers?: { state: string; amount: number }[] }).vouchers ?? []).filter((v) => v.state === 'held');
  return { mint, checker, wallet, payer, agent, paid, held, lines };
}

describe('a creator who paid three hosts ahead and is away', { skip: noMint, timeout: 100_000, concurrency: true }, () => {
  const PERIOD = 4;
  for (const [title, first] of [
    ['pays them for that time (control)', 'fine'],
    ['pays them for that time once, also if one host did not answer at first, and the command was run again', 'a host is silent'],
    ['pays them for that time once, also if the first checker named was not there', 'no such checker'],
  ] as [string, 'fine' | 'a host is silent' | 'no such checker'][])
    it(title, async (t) => {
      const s = await scene(t, PERIOD);
      const had = s.wallet.balance;
      if (first === 'a host is silent') {
        s.lines.cut = true;
        await assert.rejects(s.agent.leave({ checkers: [s.checker.url], periods: 4 }), /fetch failed/, 'control: one host does not answer');
      }
      if (first === 'no such checker') {
        await assert.rejects(s.agent.leave({ checkers: ['http://127.0.0.1:1'], periods: 4 }), /fetch failed/, 'control: nobody is there');
        await s.agent.back(); // (as it asks for: "already left to checkers: come back first")
      }
      await s.agent.leave({ checkers: [s.checker.url], periods: 4 });
      const locked = had - s.wallet.balance;
      await sleep((4 + 2) * PERIOD * 1000);
      t.diagnostic(`left for 4 periods, ${locked} sat locked for three hosts: the checker has handed over ${s.paid() - 3} periods’ pay (12 were due)`);
      assert.ok(s.paid() - 3 >= 11, 'control: the hosts are paid while the creator is away');
      assert.ok(s.paid() - 3 <= 12, 'what the first try locked is handed over as well: those periods are paid twice');
    });
});

describe('a creator who paid three hosts ahead and is back early', { skip: noMint, timeout: 60_000 }, () => {
  for (const [title, empty] of [['pays on with that, and not a second time', false], ['pays on with that, also with nothing else in the wallet', true]] as [string, boolean][])
    it(title, async (t) => {
      const s = await scene(t, 3600);
      await s.agent.leave({ checkers: [s.checker.url], periods: 5 });
      assert.equal(s.held().length, 15, 'control: five periods for each are locked');
      await s.agent.back();
      if (empty) {
        await s.payer.settle();
        await s.wallet.pay(s.wallet.balance - 4);
      }
      const channels = () => s.payer.list().reduce((x, c) => x + c.balance, 0);
      const [before, had] = [s.paid(), channels()];
      await s.agent.check(true);
      t.diagnostic(`15 periods locked ahead; back, and a period is due to each host: ${s.paid() - before} of 3 are paid, ${15 - s.held().length} with what was locked, ${channels() - had} sat again through channels`);
      assert.equal(s.paid() - before, 3, 'a host that is not paid deletes its piece after a grace, while its pay lies there');
      assert.equal(s.held().length, 12, 'docs/BACKUPS.md: “pays on with the vouchers left”; the host wants the salt with each (src/lib/voucher.ts), and the agent does not send it');
    });

  for (const [title, lost] of [['has back what no host claimed (control)', false], ['has back what no host claimed, also if the mint went away for some seconds just after one of these swaps', true]] as [string, boolean][])
    it(title, async (t) => {
      const s = await scene(t, 3600);
      const had = s.wallet.balance;
      // Left long ago: what it locked can be taken back by now.
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 30 * 86_400_000 });
      await s.agent.leave({ checkers: [s.checker.url], periods: 5 });
      t.mock.timers.reset();
      const locked = s.held().reduce((x, v) => x + v.amount, 0);
      let away = 0;
      if (lost) {
        s.mint.instead = () => (away > Date.now() ? [503, FROM_A_PROXY] : undefined);
        s.mint.after = (path, status) => (path === '/v1/swap' && status === 200 && !away ? ((away = Date.now() + 12_000), [503, FROM_A_PROXY]) : undefined);
      }
      const spent = s.agent.report.spent;
      await s.agent.back();
      while (away > Date.now()) await sleep(200);
      for (let i = 0; i < 2; i++) await s.agent.settleVouchers();
      const each = locked / 15;
      t.diagnostic(`${locked} sat locked in 15 payments and never claimed; ${had - s.wallet.balance} sat of the ${had} are missing in the end (the mint’s fees among them); the agent counts ${s.agent.report.spent - spent} sat as paid to the hosts`);
      assert.equal(s.held().length, 0, 'control: all are settled');
      assert.equal(s.paid(), 3, 'control: no host was paid');
      assert.ok(s.agent.report.spent === spent, `a payment of ${each} sat was taken back, and the answer never came: its outputs were not kept, so nobody can fetch it. The next look finds it spent, and takes it for claimed by the host`);
    });
});
