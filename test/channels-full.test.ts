/**
 * No more channels than can be closed before they end: at a mint that limits how often it is asked, the others' payers
 * could take all of it back, and have had their keys for nothing. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelPayer, ChannelRefused } from '../src/lib/channel-payer.ts';
import type { ChannelOffer } from '../src/lib/channel-wire.ts';
import { limitedBy } from '../src/lib/mint-manners.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, noMint, sleep } from './reviewret-lib.ts';
import { clock, shop, viewers } from './maxreview11-lib.ts';

/** Channels of ten minutes: the last two minutes are for closing, so there are 4 + 8 minutes at two a minute. */
const LIFETIME = 600;

describe('a key server at a mint that takes few swaps a minute', { skip: noMint, timeout: 180_000 }, () => {
  it('offers no channel for which it would have no time to close it, and nobody pays for one in vain', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const s = await shop(clean, { fullWithinSec: LIFETIME });
    const key = await s.film(1);
    const info = async () => (await (await fetch(`${s.ks.url}/channel/info`)).json()) as ChannelOffer;
    limitedBy(s.mint.url);
    c.stop();
    c.at += 200_000; // (its rest is over; that it limits us is known for a day)
    assert.ok((await info()).max_lifetime > LIFETIME, 'control: channels are offered');
    await viewers(s, 8, 1, LIFETIME);
    let [e, lost]: [Error | undefined, number] = [undefined, 0];
    for (let i = 0; i < 30 && !e; i++) {
      const w = await ViewerWallet.open(s.mint.url);
      await w.topUp(60);
      const before = w.balance;
      e = await (await ChannelPayer.load(w)).buy(s.ks.url, key(i), 1, { capacity: 8, lifetime: LIFETIME }).then(() => undefined, (x: Error) => x);
      lost = before - w.balance;
    }
    const open = s.ks.stats.channelsOpened;
    t.diagnostic(`${open} channels open; the next viewer: ${e?.message ?? 'opened one more'}`);
    assert.ok(e instanceof ChannelRefused, 'one more is offered: it could not be closed in time');
    assert.equal(lost, 0, 'the viewer is told before it pays for the channel');
    const r = await fetch(key(3));
    assert.equal(r.status, 402, 'control: keys are sold as before');
    // Later they are closed, and there is room again.
    for (let i = 0; i < 30; i++) (c.at += 30_000), await s.ks.closeExpiringChannels();
    assert.equal(s.ks.stats.channelsClosed, open, 'control: each was closed in time');
    await sleep(2100); // (the offer is worked out once in two seconds)
    assert.ok((await info()).max_lifetime > LIFETIME, 'channels are offered again');
  });

  it('refuses one that is opened all the same', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const s = await shop(clean, { fullWithinSec: LIFETIME });
    limitedBy(s.mint.url);
    c.stop();
    c.at += 200_000;
    // (Whoever does not go by the offer: its answer is made to look as if there were room.)
    const real = globalThis.fetch;
    clean.add(() => void (globalThis.fetch = real));
    globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
      const r = await real(...a);
      if (!String(a[0] instanceof Request ? a[0].url : a[0]).includes('/channel/info')) return r;
      return new Response(JSON.stringify({ ...((await r.json()) as object), max_lifetime: 86_400 }), { status: r.status });
    }) as typeof fetch;
    let [opened, no] = [0, ''];
    for (let i = 0; i < 40 && !no; i++) {
      const w = await ViewerWallet.open(s.mint.url);
      await w.topUp(12);
      await (await ChannelPayer.load(w)).pay(s.ks.url, 1, { capacity: 4, lifetime: LIFETIME }).then(() => opened++, (e: Error) => (no = e.message));
    }
    t.diagnostic(`${opened} were opened; then: ${no}`);
    assert.match(no, /no time to close/);
    assert.ok(opened >= 10 && opened <= 24, `${opened} channels`);
  });

  it('goes on offering them at a mint that has not limited it', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const s = await shop(clean, { fullWithinSec: LIFETIME });
    c.stop();
    await viewers(s, 25, 1, LIFETIME);
    assert.equal(s.ks.stats.channelsOpened, 25);
    assert.ok(((await (await fetch(`${s.ks.url}/channel/info`)).json()) as ChannelOffer).max_lifetime > LIFETIME);
  });
});
