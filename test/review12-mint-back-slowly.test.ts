/**
 * A mint that was away and comes back, slowly at first (as one may whose clients all come back at once): its keysets take
 * longer than the time between two looks at it. Says what should hold: the key server takes it up once. Needs a test mint
 * (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { putVideo } from './maxreview-lib.ts';
import { Cleanup, makeVideo, noMint, sleep, until } from './reviewret-lib.ts';
import { ownMint } from './review12-lib.ts';

describe('a mint that comes back slowly', { skip: noMint, timeout: 120_000 }, () => {
  for (const [title, which] of [['the first of two', 0], ['the second of two', 1]] as [string, number][])
    it(`${title}: it is taken up once, and all that is paid there is kept`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mints = [await ownMint(clean, 1), await ownMint(clean, 2)];
      const m = mints[which]!;
      const out = await mkdtemp(join(tmpdir(), 'ppk-review12-'));
      clean.add(() => rm(out, { recursive: true, force: true }));
      const v = makeVideo({ segments: 16, bytes: 16, price: 16 });
      await putVideo(out, v);
      const sk = newSecpKey().sk;
      const start = async () => {
        const ks = await startKeyServer({ outDir: out, mintUrl: mints[0]!.url, mints: [mints[1]!.url], stateFile: join(out, 'ks.db'), channels: { privkey: sk, sweepDelaySec: [0, 0] }, mintGoneMs: 1500, awayCheckMs: 200 });
        clean.add(() => ks.close().catch(() => undefined));
        return ks;
      };
      let ks = await start();
      await ks.close();
      const w = await ViewerWallet.open(m.url);
      await w.topUp(400);
      const payer = await ChannelPayer.load(w);
      const back = m.instead;
      m.instead = () => [502, 'Bad gateway'];
      ks = await start(); // (the mint is away; if it is the first, the key server starts after "a day")
      // It is back, and its keysets take a second at first: a few looks go by meanwhile.
      m.slowKeysMs = 1000;
      m.instead = back;
      assert.ok(await until(async () => (await fetch(`${ks.url}/channel/info?mint=${encodeURIComponent(m.url)}`)).status === 200), 'control: its money is taken again');
      await sleep(2500);
      m.slowKeysMs = 0;
      const key = (i: number) => `${ks.url}/content/${v.manifest.contentId}/key/${i}`;
      const byToken = async (i: number) => (await fetch(key(i), { headers: { 'X-Cashu': (await w.pay(16)).token } })).status;
      assert.equal(await byToken(0), 200);
      assert.equal((await payer.buy(ks.url, key(1), 16, { capacity: 64, lifetime: 3600 })).res.status, 200);
      await payer.settle(ks.url);
      await until(() => ks.pendingSweeps().length === 0, 5000);
      assert.equal(await byToken(2), 200);
      const { earned, channelsClosed } = ks.stats;
      await ks.close();
      ks = await start();
      const kept = ks.balances()[m.url]!.balance;
      t.diagnostic(`${channelsClosed} channel closed, ${earned} earned in all; in the purse after a restart: ${kept}`);
      assert.equal(kept, earned, 'there are two purses for one mint, and each writes away what the other took in');
    });
});
