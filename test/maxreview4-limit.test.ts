/**
 * Review of 9e54bbf (MAXREVIEW3.md): what else asks a mint that limits how often it is asked, as Nutshell does unless
 * told otherwise, besides the purse that now leaves it alone (src/lib/channel-receiver.ts, src/lib/mint-manners.ts).
 * Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { MintPurse } from '../src/lib/mint-purse.ts';
import { REST_MS } from '../src/lib/mint-manners.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, noMint, sleep } from './reviewret-lib.ts';
import { front, keyServer, locked, madeUp, nutshellLimit } from './maxreview3-lib.ts';

/**
 * A key server with its usual settings, and three viewers who each paid for three keys through a channel of an hour and
 * went away without closing it. The clock is the test's: `pass(s)` lets that many seconds go by, 30 at a time.
 */
async function threeChannels(t: TestContext, clean: Cleanup) {
  const mint = await front(clean);
  const first = await keyServer(clean, mint.url, 8);
  const film = await locked(first.key.pk, 60, 4, 6 * 3600);
  await first.ks.close(); // (it was only needed for its key; the one below has the test's clock)
  const viewers = await Promise.all([0, 1, 2].map(async () => {
    const w = await ViewerWallet.open(mint.url);
    await w.topUp(30);
    return ChannelPayer.load(w);
  }));
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const k = await keyServer(clean, mint.url, 60, { sk: first.key.sk, channels: {} });
  for (const v of viewers) for (let i = 0; i < 3; i++) assert.equal((await v.buy(k.ks.url, k.keyUrl(i), 1, { capacity: 4, lifetime: 3600 })).res.status, 200);
  const expiry = Math.min(...viewers.flatMap((v) => v.list().map((c) => c.expiry)));
  const pass = async (seconds: number, each: () => Promise<void> = async () => {}) => {
    for (let s = 0; s < seconds; s += 30) {
      await each();
      t.mock.timers.tick(30_000);
      for (let idle = 0; idle < 3; ) (await sleep(8), (idle = mint.open ? 0 : idle + 1));
    }
  };
  const left = () => expiry - Math.floor(Date.now() / 1000);
  nutshellLimit(mint);
  return { mint, k, film, pass, left };
}

describe('a key server with channels, at a mint with Nutshell’s own rate limit', { skip: noMint, timeout: 100_000 }, () => {
  for (const [title, junk] of [['closes them before they expire (control)', 0], ['closes them before they expire, also after one busy minute', 21]] as [string, number][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const { mint, k, film, pass, left } = await threeChannels(t, clean);
      await pass(left() - 330);
      const before = mint.swaps;
      // 21 keys are asked for with money of nobody's, once, five and a half minutes before the channels run out.
      const got = await Promise.all(Array.from({ length: junk }, () => k.buy(7, madeUp(film[0]!.id))));
      assert.ok(!got.includes(200), 'control: made-up money buys nothing');
      if (junk) assert.ok(mint.swaps - before > 20, 'control: the key server asked the mint about them');
      const asked = mint.swaps - before;
      const tries = mint.swaps;
      await pass(left() - 20);
      t.diagnostic(`${junk} made-up tokens (${asked} swaps) once; until the expiry the key server then sent ${mint.swaps - tries} swaps, ${mint.turnedAway} swaps in all were turned away; closed: ${k.ks.stats.channelsClosed} of 3; ${left()} s are left; ${k.log.filter((m) => /closing/.test(m)).at(-1) ?? ''}`);
      assert.equal(k.ks.stats.channelsClosed, 3, 'each try to close, every 30 s, starts the mint’s minute anew: none gets through before the expiry, after which the viewers can take back all they paid');
    });
  it('has its other income also while a channel cannot be closed', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { mint, k, film, pass, left } = await threeChannels(t, clean);
    await pass(left() - 330);
    await Promise.all(Array.from({ length: 21 }, () => k.buy(7, madeUp(film[0]!.id))));
    let i = 0;
    let sold = 0;
    const at: number[] = [];
    // From then on one key every 30 s is paid for with a locked payment, for half an hour.
    await pass(1800, async () => {
      if ((await k.buy(i, film[i]!)) === 200) sold++;
      if (++i % 20 === 0) at.push(k.ks.purse());
    });
    at.push(k.ks.purse());
    t.diagnostic(`${sold} keys sold for 4 sat each in half an hour; in the purse after 10, 20, 30 minutes: ${at.slice(0, 3).join(', ')} sat; swaps turned away: ${mint.turnedAway} of ${mint.swaps}`);
    assert.equal(sold, 60, 'control: locked payments are taken without the mint');
    assert.ok(k.ks.purse() >= 140, 'every refused close makes the whole program leave the mint alone for another 61 s, and the next comes after 30: it is left alone for ever');
  });
});

describe('two of these programs at one address, at a mint with Nutshell’s own rate limit', { skip: noMint, timeout: 100_000 }, () => {
  it('both have income for longer than ten minutes', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const first = await keyServer(clean, mint.url, 60);
    const film = await locked(first.key.pk, 60, 4, 6 * 3600);
    await first.ks.close(); // (it was only needed for its key; the one below has the test’s clock)
    const ask = nutshellLimit(mint);
    const later = globalThis.setTimeout; // the real one
    const flushLocked = MintPurse.prototype.flushLocked;
    let running = 0;
    t.after(() => void (MintPurse.prototype.flushLocked = flushLocked));
    MintPurse.prototype.flushLocked = async function (this: MintPurse, ...a: Parameters<typeof flushLocked>) {
      running++;
      return flushLocked.apply(this, a).finally(() => running--);
    };
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: Date.now() });
    const k = await keyServer(clean, mint.url, 60, { sk: first.key.sk });
    // The other one (a seeder, a release agent, a second key server) does as this one: whatever waits goes to the mint in
    // one swap every 65 s; after a refusal it leaves the mint alone for REST_MS, and then asks at once. It started 30 s later.
    const start = Date.now();
    const other = { next: start + 95_000, swaps: 0, last: 0 };
    const at: string[] = [];
    let sold = 0;
    /** Real time for what is under way (some of it waits for a few milliseconds of the test’s clock). */
    const settle = async (busy: () => boolean) => {
      for (let idle = 0; idle < 2; ) (t.mock.timers.tick(2), await new Promise((r) => (busy() ? later(r, 1) : setImmediate(r))), (idle = busy() ? 0 : idle + 1));
    };
    for (let s = 1; s <= 1800; s++) {
      if (s % 30 === 0) {
        let answer = 0;
        void k.buy(s / 30 - 1, film[s / 30 - 1]!).then((r) => (answer = r));
        await settle(() => !answer);
        if (answer === 200) sold++;
      }
      t.mock.timers.tick(1000);
      if (Date.now() >= other.next) {
        const through = ask();
        if (through) (other.swaps++, (other.last = Math.round((Date.now() - start) / 60_000)));
        other.next = Date.now() + (through ? 65_000 : REST_MS + 50);
      }
      await settle(() => !!mint.open || !!running);
      if (s % 600 === 0) at.push(`${k.ks.purse()} sat`);
    }
    t.diagnostic(`${sold} keys sold for 4 sat each in half an hour; in the key server’s purse after 10, 20, 30 minutes: ${at.join(', ')}; the other program’s last swap that went through: in minute ${other.last}, its ${other.swaps}th; turned away by the mint: ${mint.turnedAway} of the key server’s ${mint.swaps} swaps`);
    assert.equal(sold, 60, 'control: locked payments are taken without the mint');
    t.mock.timers.reset(); // (what follows, closing, needs the real clock)
    assert.ok(k.ks.purse() >= 140, 'each leaves the mint alone for 61 s after its own refusal, and asks within the minute that the other’s refusal has started: neither ever gets through again');
    assert.ok(other.last >= 25, 'nor does the other');
  });
});
