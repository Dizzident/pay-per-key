/** What opening a channel can cost the other side (MAXREVIEW3.md, finding 35). Needs a test mint (PPK_MINT). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelPayer, ChannelRefused } from '../src/lib/channel-payer.ts';
import type { ChannelOffer } from '../src/lib/channel-wire.ts';
import { SpilmanChannel, SpilmanSender, keysetInfoFromWallet } from '../src/lib/spilman/index.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, MINT, listen, noMint } from './reviewret-lib.ts';
import { shop } from './maxreview11-lib.ts';

describe('opening a channel', { skip: noMint, timeout: 120_000 }, () => {
  it('a stranger without any money cannot keep a key server busy with channels of many small proofs', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await shop(clean);
    const w = await ViewerWallet.open(MINT);
    const offer = (await (await fetch(`${s.ks.url}/channel/info`)).json()) as ChannelOffer;
    const made = (capacity: number, limit: number) =>
      SpilmanSender.create({ receiverPubkey: offer.receiver_pubkey, mint: offer.mint, unit: 'sat', keyset: keysetInfoFromWallet(w.wallet), capacity, maximum_amount_for_one_output: limit, setup_timestamp: offer.now!, expiry_timestamp: offer.now! + 3600 });
    /** What the key server derives for one request: each of these takes it a third of a millisecond. */
    const output = t.mock.method(SpilmanChannel.prototype, 'output');
    const ask = async (a: SpilmanSender) => {
      const funding = a.channel.fundingOutputs().map(() => ({}));
      output.mock.resetCalls();
      const body = JSON.stringify({ params: a.state.params, funding });
      const r = await fetch(`${s.ks.url}/channel/open`, { method: 'POST', body });
      assert.equal(r.status, 400, 'control: no channel');
      return { outputs: output.mock.callCount(), bytes: body.length, proofs: funding.length };
    };
    const usual = await ask(await made(700, 0));
    const small = await ask(await made(700, 1));
    t.diagnostic(`700 sat, made up: ${JSON.stringify(usual)}; the same in proofs of 1 sat: ${JSON.stringify(small)}`);
    assert.ok(small.proofs > 800 && small.bytes < 4000, 'control: that many proofs, in a small request');
    assert.ok(small.outputs <= 25, 'it works them all out before it looks at the first, on the one thread that sells its keys: three such requests a second stop it');
  });

  it('asking again to open a channel that is open costs the key server no second check of its funding', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await shop(clean);
    const w = await ViewerWallet.open(MINT);
    await w.topUp(400);
    const offer = (await (await fetch(`${s.ks.url}/channel/info`)).json()) as ChannelOffer;
    const a = await SpilmanSender.create({ receiverPubkey: offer.receiver_pubkey, mint: offer.mint, unit: 'sat', keyset: keysetInfoFromWallet(w.wallet), capacity: 250, setup_timestamp: offer.now!, expiry_timestamp: offer.now! + 3600 });
    await a.acceptFunding(await w.sendToOutputs(a.state.params.funding_token_amount, a.fundingOutputData()));
    const checks = t.mock.method(SpilmanChannel.prototype, 'verifyFunding');
    const open = async (funding = a.openMessage().funding) => (await fetch(`${s.ks.url}/channel/open`, { method: 'POST', body: JSON.stringify({ params: a.state.params, funding }) })).status;
    const got = [await open(), await open(), await open()];
    const n = checks.mock.callCount();
    t.diagnostic(`${a.state.funding.length} proofs; asked three times: ${got.join(', ')}; checked ${n} times`);
    assert.deepEqual(got, [200, 200, 200], 'control: a payer whose answer was lost asks again');
    assert.equal(n, 1, 'each proof takes some 7 ms to check, and a request can be sent again without end');
    const [first, ...others] = a.openMessage().funding;
    assert.equal(await open([{ ...first!, C: others[0]!.C }, ...others]), 409, 'control: with other funding it is refused, as before');
    assert.equal(await open([first!, ...others.map(() => first!)]), 409);
  });

  it('a wallet does not let a key server make it pay the mint for hundreds of small proofs', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await shop(clean);
    const key = await s.film(1);
    const greedy = await listen(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const r = await fetch(s.ks.url + req.url, { method: req.method, headers: { ...(req.headers['x-ppk-channel'] && { 'X-PPK-Channel': String(req.headers['x-ppk-channel']) }) }, ...(chunks.length && { body: Buffer.concat(chunks).toString() }) });
      const text = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(req.url!.startsWith('/channel/info') ? JSON.stringify({ ...JSON.parse(text.toString()), maximum_amount_for_one_output: 1 }) : text);
    });
    clean.add(greedy.close);
    const w = await ViewerWallet.open(s.mint.url);
    await w.topUp(300);
    const payer = await ChannelPayer.load(w);
    const e = await payer.buy(greedy.url, key(0).replace(s.ks.url, greedy.url), 1, { capacity: 100, lifetime: 3600 }).then(() => undefined, (x: Error) => x);
    const c = payer.list()[0];
    t.diagnostic(`a channel of 100 sat at a key server that wants proofs of 1 sat: ${e?.message ?? `opened, for ${300 - w.balance} sat`}`);
    assert.equal(c, undefined, 'a tenth of each proof is the mint’s fee, here twice: more than twenty of 100 sat, for nothing');
    assert.ok(e instanceof ChannelRefused, 'control: it pays per key then');
    assert.equal(w.balance, 300);
  });
});
