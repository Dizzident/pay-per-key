/**
 * Review of 9e54bbf (MAXREVIEW3.md): a key server that was away while a channel ran out, and whose viewer has taken the
 * money back (src/lib/channel-receiver.ts, closeExpiring). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { getEncodedToken } from '@cashu/cashu-ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, makeVideo, noMint, sleep } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';
import { dirFor, front, locked, nutshellLimit } from './maxreview3-lib.ts';

describe('a key server that comes back after one channel ran out and its viewer took the money back', { skip: noMint, timeout: 90_000 }, () => {
  it('does not ask the mint for it for ever, and has its other income', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const out = await dirFor(clean);
    const v = makeVideo({ segments: 120, bytes: 16 });
    await putVideo(out, v);
    const key = newSecpKey();
    const log: string[] = [];
    const start = (short: { minLifetime?: number; closeMarginSec?: number; checkMs?: number }) => startKeyServer({ outDir: out, mintUrl: mint.url, stateFile: join(out, 'ks.db'), log: (m) => void log.push(m), locked: { privkey: key.sk }, channels: { privkey: key.sk, ...short } });
    let ks = await start({ minLifetime: 1, closeMarginSec: 2, checkMs: 3_600_000 }); // (a channel of 8 s, not to wait for an hour)
    const keyUrl = (i: number) => `${ks.url}/content/${v.manifest.contentId}/key/${i}`;
    const w = await ViewerWallet.open(mint.url);
    await w.topUp(60);
    const payer = await ChannelPayer.load(w);
    for (let i = 0; i < 2; i++) assert.equal((await payer.buy(ks.url, keyUrl(119 - i), 1, { capacity: 4, lifetime: 8, margin: 1 })).res.status, 200);
    const film = await locked(key.pk, 120, 4, 6 * 3600);
    const [ch] = payer.list();
    // A power cut: nothing is closed. When it is over, the channel has run out, and its viewer has the money back.
    ks.server.closeAllConnections();
    await new Promise((r) => ks.server.close(r));
    while (Date.now() < ch!.expiry * 1000 + 1500) await sleep(100);
    const before = w.balance;
    await payer.settle();
    assert.ok(w.balance > before, 'control: the viewer took it back');
    nutshellLimit(mint);
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    const early = mint.swaps;
    ks = await start({}); // with its usual settings
    clean.add(() => ks.close());
    const at: number[] = [];
    let sold = 0;
    // An hour, a key every 30 s for a locked payment.
    for (let i = 0; i < 118; i++) {
      const r = await fetch(keyUrl(i), { headers: { 'X-Cashu': getEncodedToken({ mint: mint.url, unit: 'sat', proofs: [film[i]!] }) } });
      if ((await r.arrayBuffer(), r.status) === 200) sold++;
      t.mock.timers.tick(30_000);
      for (let idle = 0; idle < 3; ) (await sleep(8), (idle = mint.open ? 0 : idle + 1));
      if (i % 20 === 19) at.push(ks.purse());
    }
    const tries = log.filter((m) => /closing/.test(m)).length;
    t.diagnostic(`${sold} keys sold for 4 sat each in 59 minutes; in the purse after every ten: ${at.join(', ')} sat; ${tries} tries to close the channel ("${log.filter((m) => /closing/.test(m)).at(-1)}"); swaps sent ${mint.swaps - early}, turned away ${mint.turnedAway}`);
    assert.equal(sold, 118, 'control: locked payments are taken without the mint');
    assert.ok(tries < 40, 'nothing is left to close, and it is tried every 30 s for good, also after each restart');
    assert.ok(ks.purse() >= 330, 'at a mint that limits (Nutshell does unless told otherwise) that alone uses the limit up and keeps it so: no income any more');
  });
});
