/** Which channels are closed first where there is no time for all (MAXREVIEW3.md, finding 36). Needs a test mint (PPK_MINT). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OutputData, getDecodedToken } from '@cashu/cashu-ts';
import { signCloseRequest } from '../src/lib/channel-wire.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { limitedBy } from '../src/lib/mint-manners.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { signTowerUpload, startWatchtower, towerAccount } from '../src/tube/watchtower.ts';
import { front } from './maxreview3-lib.ts';
import { Cleanup, noMint } from './reviewret-lib.ts';
import { LIFETIME, clock, oneAddress, pass, shop, viewers } from './maxreview11-lib.ts';
import { channels, hold, oneOfEach } from './maxreview12-lib.ts';

const END = LIFETIME * 1000;
describe('a payer cannot use up the swaps of a mint that takes 20 a minute, and keep the channels of others open', { skip: noMint, timeout: 120_000 }, () => {
  it('with channels whose closes the mint refuses again and again', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const s = await shop(clean);
    c.stop();
    await viewers(s, 15);
    const dear = await channels(s, 22, 4);
    // One Lightning payment that its payee neither takes nor refuses: an output of each close is spoken for.
    const end = await hold(dear.w, oneOfEach(dear.all).map(({ a, o }) => a.channel.blindedMessage(o)));
    clean.add(async () => void (await end()));
    oneAddress(s.mint);
    c.at = END - 200_000;
    await pass(c, END, [s]);
    const refused = s.log.filter((l) => /^error: closing/.test(l));
    t.diagnostic(`15 channels of 1 sat, 22 of 4 whose closes are held up; closed: ${s.ks.stats.channelsClosed}; refused ${refused.length} times: ${refused[0]}`);
    assert.ok(refused.some((l) => /pending/i.test(l)), 'control: the mint takes none of these closes');
    assert.equal(s.ks.stats.channelsBlocked, 0, 'control: and nothing it says of their outputs shows why');
    assert.equal(s.ks.stats.channelsClosed, 15, 'the same closes are sent first in every minute, and use it up: the others’ payers get all their money back');
  });

  it('by one swap of its own, as soon as it sees that the closing has begun', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const s = await shop(clean);
    c.stop();
    await viewers(s, 15);
    const dear = await channels(s, 22, 4);
    oneAddress(s.mint);
    let seen = false;
    // (Which anyone can ask the key server: GET /channel/<id>.)
    s.mint.after = async (path) => {
      if (path !== '/v1/swap' || seen) return undefined;
      seen = true;
      const open = oneOfEach(dear.all).slice(1);
      await dear.w.sendToOutputs(open.reduce((n, { o }) => n + o.amount, 0), open.map(({ a, o }) => a.channel.outputData(o)));
      return undefined;
    };
    c.at = END - 200_000;
    await pass(c, END, [s]);
    const cheap = s.log.filter((l) => /^closed channel .*: 1 sat/.test(l)).length;
    const refused = s.log.filter((l) => /^error: closing/.test(l)).length;
    t.diagnostic(`15 channels of 1 sat, 22 of 4, blocked after the check; closed: ${s.ks.stats.channelsClosed}, of these cheap ${cheap}; said to be blocked: ${s.ks.stats.channelsBlocked}; closes refused: ${refused}`);
    assert.ok(seen && s.ks.stats.channelsClosed < 37, 'control: some were blocked');
    assert.equal(cheap, 15);
    assert.ok(s.ks.stats.channelsBlocked >= 20, 'nothing says why the money for these never comes');
    assert.equal(refused, 1, 'its one swap costs the key server one for each of its channels');
  });

  it('with channels signed for much, of which it takes nearly all back as they are closed', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const s = await shop(clean);
    c.stop();
    await viewers(s, 12, 4);
    const ahead = await channels(s, 22, 1, 8);
    // It asks for its change while the mint is left alone for a minute.
    limitedBy(s.mint.url);
    for (const a of ahead.all) {
      const body = JSON.stringify({ sig: signCloseRequest(a.channelId, a.state.sender_secret_key), final: a.signBalance(1) });
      assert.ok(!(await fetch(`${s.ks.url}/channel/${a.channelId}/close`, { method: 'POST', body })).ok, 'control: not closed now');
    }
    oneAddress(s.mint);
    // The key server is back 50 seconds before the end: time for one minute's closes.
    c.at = END - 50_000;
    await pass(c, END, [s]);
    const [bought, little] = [4, 1].map((n) => s.log.filter((l) => new RegExp(`^closed channel .*: ${n} sat`).test(l)).length);
    t.diagnostic(`12 channels with 4 of 4 sat used, 22 with 1 of 8; closed: ${bought} and ${little}`);
    assert.ok(bought! + little! <= 20, 'control: there is no time for all');
    assert.equal(bought, 12, 'closed for 1 sat each, before others that would have brought 4');
  });

  it('with cheap ones that end just before its dear ones, while the key server is down and a watchtower closes for it', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = clock(clean);
    const mint = await front(clean);
    const dir = await mkdtemp(join(tmpdir(), 'ppk-maxreview12-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    const w = await ViewerWallet.open(mint.url);
    await w.topUp(700);
    /** A close, as far as the tower is concerned: a swap. */
    const close = async (sat: number) => {
      const inputs = getDecodedToken((await w.pay(sat)).token, w.wallet.keyChain.getAllKeysetIds()).proofs;
      return { inputs, outputs: [OutputData.createSingleRandomData(sat, w.wallet.keysetId).blindedMessage] };
    };
    const all = [];
    for (let i = 0; i < 52; i++) all.push({ sat: i < 50 ? 1 : 64, swap: await close(i < 50 ? 1 : 64) });
    c.stop();
    const tower = await startWatchtower({ name: 'T', dir, mintUrl: mint.url, fee: 0, checkMs: 3_600_000 });
    clean.add(() => tower.close());
    const now = Math.floor(Date.now() / 1000);
    const sk = newSecpKey().sk;
    const at = (i: number) => `${tower.url}/tower/${towerAccount(sk)}/${i.toString(16).padStart(64, '0')}`;
    for (const [i, { sat, swap }] of all.entries()) {
      const body = JSON.stringify(signTowerUpload(sk, at(i).slice(-64), { balance: sat, closeBy: now + (sat > 1 ? 5 : 0), swap: { inputs: swap.inputs.map((p) => ({ ...p, amount: Number(p.amount) })), outputs: swap.outputs.map((o) => ({ ...o, amount: Number(o.amount) })) } }));
      assert.equal((await fetch(at(i), { method: 'POST', body })).status, 200);
    }
    oneAddress(mint);
    // From two minutes before the end, as a key server asks for by default.
    await pass(c, 120_000, [{ mint, ks: { closeExpiringChannels: () => tower.tick() } }]);
    const dear = await Promise.all([50, 51].map(async (i) => ((await (await fetch(at(i))).json()) as { status: string }).status));
    t.diagnostic(`50 closes at 1 sat, 2 at 64 that are due 5 s later; done: ${tower.stats.submitted}; the dear ones: ${dear.join(', ')}`);
    assert.ok(tower.stats.submitted < 52, 'control: there is no time for all');
    assert.deepEqual(dear, ['submitted', 'submitted'], 'the cheap ones are closed first');
  });
});
