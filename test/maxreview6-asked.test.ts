/**
 * Review of dac8852 (MAXREVIEW3.md): channels whose payer asked for the close while the mint was left alone
 * (src/lib/channel-receiver.ts, closeExpiring and doClose; src/lib/mint-manners.ts, keepFor and mayAskMint). Says what
 * should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, noMint, sleep } from './reviewret-lib.ts';
import { front, keyServer, madeUp, nutshellLimit } from './maxreview3-lib.ts';

const viewer = async (mintUrl: string, sat: number) => {
  const w = await ViewerWallet.open(mintUrl);
  await w.topUp(sat);
  return { w, payer: await ChannelPayer.load(w) };
};
/** The test's clock goes on by 30 s at a time; after each, real time for what that set off. */
const pass = async (t: TestContext, mint: { open: number }, seconds: number) => {
  for (let s = 0; s < seconds; s += 30) {
    t.mock.timers.tick(30_000);
    for (let idle = 0; idle < 3; ) (await sleep(8), (idle = mint.open ? 0 : idle + 1));
  }
};

describe('a key server with two channels, at a mint with Nutshell’s own rate limit', { skip: noMint, timeout: 90_000 }, () => {
  for (const [title, asks] of [['closes both before they end (control)', false], ['closes both before they end, also the one whose viewer asked for it in a busy minute', true]] as [string, boolean][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const two = await Promise.all([viewer(mint.url, 60), viewer(mint.url, 60)]);
      const start = two[0]!.w.balance;
      // (The test's clock is an hour behind, so that the hour of these channels ends for the mint, too, in 14 s.)
      const real = () => performance.timeOrigin + performance.now();
      t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: real() - 3_600_000 + 14_000 });
      const k = await keyServer(clean, mint.url, 8, { channels: {} });
      nutshellLimit(mint);
      for (const { payer } of two) for (let i = 0; i < 6; i++) assert.equal((await payer.buy(k.ks.url, k.keyUrl(i), 4, { capacity: 32, lifetime: 3600 })).res.status, 200);
      // Somebody hands in 21 tokens of nobody's: the mint has enough of this key server for a minute.
      const id = two[0]!.w.wallet.getKeyset().id;
      await Promise.all(Array.from({ length: 21 }, () => k.buy(7, madeUp(id))));
      assert.ok(mint.turnedAway > 0, 'control: the limit is reached');
      // One viewer (perhaps the same person) asks for its change right now, once.
      if (asks) await two[0]!.payer.settle();
      assert.equal(k.ks.stats.channelsClosed, 0, 'control: nothing is closed yet');
      const end = Math.min(...two.map(({ payer }) => payer.list()[0]!.expiry));
      await pass(t, mint, end - Date.now() / 1000 - 40);
      const closed = k.ks.stats.channelsClosed;
      const left = Math.round(end - Date.now() / 1000);
      const said = k.log.filter((m) => /closing/.test(m)).at(-1) ?? 'no error in the log';
      // The end has come. The viewer asks for what is left.
      while (real() < end * 1000 + 1500) await sleep(100);
      t.mock.timers.tick(left * 1000 + 1500);
      await two[0]!.payer.settle();
      t.diagnostic(`closed ${left} s before the end: ${closed} of 2; the first viewer had ${start} sat, bought six keys for 24 sat, and has ${two[0]!.w.balance} sat after the end; ${said}`);
      assert.equal(closed, 2, 'closeExpiring keeps the mint for what cannot wait, and then takes this very close for a single request that can: it is put off at every look, until the viewer can take back all of it, with the keys in hand');
    });
});
