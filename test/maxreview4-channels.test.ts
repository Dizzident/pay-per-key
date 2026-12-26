/**
 * Review of 9e54bbf (MAXREVIEW3.md): a watchtower, and a mint that has a bad moment or limits how often it is asked
 * (src/tube/watchtower.ts). Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { getEncodedToken } from '@cashu/cashu-ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { signTowerUpload, startWatchtower, towerAccount } from '../src/tube/watchtower.ts';
import { Cleanup, makeVideo, noMint, sleep } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';
import { limitedBy } from '../src/lib/mint-manners.ts';
import { FROM_A_PROXY, dirFor, front, madeUp, nutshellLimit, type Answer } from './maxreview3-lib.ts';

/**
 * Two keys were bought through a channel of 18 s. The tower has its close, to be sent 11 s before the end (standing for
 * two minutes before the end of an hour). The key server is gone for good: that is what the tower is there for.
 */
async function watched(clean: Cleanup, fee: number) {
  const mint = await front(clean);
  const out = await dirFor(clean);
  const v = makeVideo({ segments: 4, bytes: 16 });
  await putVideo(out, v);
  const log: string[] = [];
  const tower = await startWatchtower({ name: 'T', dir: join(out, 'tower'), mintUrl: mint.url, fee, checkMs: 300, log: (m) => void log.push(m) });
  clean.add(() => tower.close());
  const accountSk = newSecpKey().sk;
  const ks = await startKeyServer({
    outDir: out, mintUrl: mint.url, stateFile: join(out, 'ks.db'), log: () => undefined,
    channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, closeMarginSec: 2, watchtower: { url: tower.url, accountSk, everyMs: 3_600_000, leadSec: 11 } },
  });
  clean.add(() => ks.close().catch(() => undefined));
  const keyUrl = (i: number) => `${ks.url}/content/${v.manifest.contentId}/key/${i}`;
  const w = await ViewerWallet.open(mint.url);
  await w.topUp(80);
  // (The key server pays the tower's fee from what it has earned: a key bought with a plain token.)
  assert.equal((await fetch(keyUrl(3), { headers: { 'X-Cashu': (await w.pay(4)).token } })).status, 200);
  const payer = await ChannelPayer.load(w);
  const held = w.balance;
  for (let i = 0; i < 2; i++) assert.equal((await payer.buy(ks.url, keyUrl(i), 1, { capacity: 4, lifetime: 18, margin: 1 })).res.status, 200);
  await ks.uploadToTower();
  const [ch] = payer.list();
  const status = async () => ((await fetch(`${tower.url}/tower/${towerAccount(accountSk)}/${ch!.channelId}`).then((r) => r.json())) as { status: string }).status;
  assert.equal(await status(), 'waiting', 'control: the tower watches the channel');
  ks.server.closeAllConnections();
  await new Promise((r) => ks.server.close(r));
  const over = performance.now() + ch!.expiry * 1000 + 1500 - Date.now(); // (by a clock that no test moves)
  /** The end: did the tower close the channel by then? If not, the viewer asks for its money back. */
  const end = async () => {
    for (; performance.now() < over && (await status()) !== 'submitted'; await sleep(100));
    const closed = (await status()) === 'submitted';
    mint.instead = undefined;
    if (!closed) await payer.settle();
    return { closed, said: `the tower: ${await status()} (${log.at(-1)?.replace(/[0-9a-f]{64}/g, '…')}); the viewer held ${held} sat before it bought two keys, and holds ${w.balance} after ${closed ? 'the close' : 'the channel ran out'}` };
  };
  return { mint, tower, ch: ch!, end };
}

describe('a channel whose close a watchtower holds, while the key server is down', { skip: noMint, timeout: 150_000 }, () => {
  for (const [what, answer] of [
    ['its limit (429)', [429, '{"detail":"Rate limit exceeded."}']],
    ['a proxy’s "not now" (503)', [503, FROM_A_PROXY]],
    ['a busy database (Nutshell: 400 and code 0)', [400, '{"detail":"failed to acquire database locks","code":0}']],
  ] as [string, Answer][])
    it(`is closed in time also when the mint’s first answer is ${what}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const s = await watched(clean, 0);
      // The first time that the tower hands in the close, the mint has a bad moment. A minute later it is well (as long
      // as a mint that limits is best left alone; the tower has two before the end: here its clock goes on by one).
      const real = Date.now;
      clean.add(() => void (Date.now = real));
      let tries = 0;
      s.mint.instead = (path) => {
        if (path !== '/v1/swap' || tries++) return undefined;
        setTimeout(() => (Date.now = () => real() + 62_000), 300);
        return answer;
      };
      const r = await s.end();
      t.diagnostic(`the mint answered ${answer[0]} once, ${tries} tries; ${r.said}`);
      assert.ok(r.closed, 'one answer that is no yes, and the tower gives up for good, with a minute left: after the end the viewer takes back all of it, also what it paid');
    });

  it('is closed in time also when a stranger hands the tower fee tokens of nobody’s shortly before', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await watched(clean, 1);
    nutshellLimit(s.mint); // (as Nutshell does unless told otherwise)
    const { keysets } = (await (await fetch(`${s.mint.url}/v1/keysets`)).json()) as { keysets: { id: string; unit: string; active: boolean }[] };
    const id = keysets.find((k) => k.unit === 'sat' && k.active)!.id;
    // They did so twice before: the mint has refused the tower two times running, and it rests for up to three minutes.
    const real = Date.now;
    clean.add(() => void (Date.now = real));
    Date.now = () => real() - 500_000;
    limitedBy(s.mint.url);
    Date.now = () => real() - 300_000;
    limitedBy(s.mint.url);
    Date.now = real;
    const sk = newSecpKey().sk;
    const got = await Promise.all(Array.from({ length: 21 }, () => {
      const channel = randomBytes(32).toString('hex');
      const body = JSON.stringify(signTowerUpload(sk, channel, { balance: 1, closeBy: Math.floor(Date.now() / 1000) + 3600, swap: { inputs: [{ id: '00', amount: 1, secret: 'x', C: '02' }], outputs: [{ id: '00', amount: 1, B_: '02' }] } }));
      return fetch(`${s.tower.url}/tower/${towerAccount(sk)}/${channel}`, { method: 'POST', headers: { 'X-Cashu': getEncodedToken({ mint: s.mint.url, unit: 'sat', proofs: [madeUp(id)] }) }, body }).then((r) => r.status);
    }));
    assert.ok(s.mint.turnedAway > 0, 'control: they have used up what the mint allows');
    // The tower has two minutes before the end: its clock goes on by one.
    setTimeout(() => (Date.now = () => real() + 62_000), 300);
    const r = await s.end();
    t.diagnostic(`21 made-up fee tokens, answered ${[...new Set(got)].join(', ')}; swaps turned away by the mint: ${s.mint.turnedAway}; ${r.said}`);
    assert.ok(!got.includes(200), 'control: none is taken');
    assert.ok(r.closed, 'anyone, the channel’s payer too, can use up the tower’s 20 swaps a minute just before the close, for nothing');
  });
});
