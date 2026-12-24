import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proofFromJSON, proofToJSON } from '../src/lib/spilman/index.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ChannelPayer, type ChannelPayerOptions } from '../src/lib/channel-payer.ts';
import { encodePaymentHeader, requestCode, signCloseRequest, type ChannelOffer } from '../src/lib/channel-wire.ts';
import { AmountRules, SpilmanChannel, SpilmanSender, keysetInfoFromWallet, keysetAmounts } from '../src/lib/spilman/index.ts';
/** Change swept at the close: these tests check the wallet right after a settle (the default sweeps later: review 2026-12-23, item 6). */
const SWEEP_NOW: ChannelPayerOptions = { changeDelaySec: [0, 0] };

describe('channel arithmetic', () => {
  it('splits every balance so both sides are paid and the mint gets exactly its fee', () => {
    const keys: Record<string, string> = {};
    for (let i = 0; i < 20; i++) keys[String(2 ** i)] = '02' + '11'.repeat(32);
    for (const fee of [0, 100, 400, 1000]) {
      const keyset = { id: '00', unit: 'sat', input_fee_ppk: fee, keys };
      const rules = new AmountRules(keysetAmounts(keys), 0, fee);
      for (const capacity of [1, 2, 15, 100, 9000]) {
        const funding = rules.minimumFundingAmount(capacity);
        const params = {
          sender_pubkey: '02' + '22'.repeat(32), receiver_pubkey: '02' + '33'.repeat(32), mint: 'http://m', unit: 'sat', capacity,
          funding_token_amount: funding, keyset_id: '00', input_fee_ppk: fee, maximum_amount_for_one_output: 0, setup_timestamp: 1, expiry_timestamp: 2,
        };
        const ch = new SpilmanChannel(params, new Uint8Array(32), keyset);
        for (const b of [0, 1, Math.floor(capacity / 2), capacity]) {
          const a = ch.allocation(b);
          assert.equal(a.sender + a.receiver + a.stage1Fee, funding, `fee ${fee} cap ${capacity} bal ${b}`);
          assert.ok(a.receiverAfterSweep >= b, 'the receiver nets at least the balance after its sweep');
          assert.ok(a.sender >= 0);
        }
        assert.throws(() => ch.allocation(capacity + 1), /outside the channel/);
      }
    }
  });
});

for (const [MINT, unit, price] of [
  [process.env.PPK_MINT ?? 'http://127.0.0.1:3338', 'sat', 1],
  [process.env.PPK_MSAT_MINT ?? 'http://127.0.0.1:3340', 'msat', 10],
] as const) {
  const up = await fetch(`${MINT}/v1/keysets`).then(
    async (r) => r.ok && ((await r.json()) as { keysets: { unit: string }[] }).keysets.some((k) => k.unit === unit),
    () => false,
  );
  describe(`payment channels, ${unit} (needs a local test mint)`, { skip: up ? false : `no ${unit} mint at ${MINT}` }, () => {
    let out: string;
    let pkg: PackageResult;
    let keys: string[];
    let ks: Awaited<ReturnType<typeof startKeyServer>>;
    let wallet: ViewerWallet;
    const creator = newSecpKey();
    const keyUrl = (i: number, server = ks.url) => `${server}/content/${pkg.contentId}/key/${i}`;
    const buy = (i: number, header: string, server = ks.url) => fetch(keyUrl(i, server), { headers: { 'X-PPK-Channel': header } });
    const hex = async (r: Response) => Buffer.from(await r.arrayBuffer()).toString('hex');
    // Swept at the close (sweepDelaySec [0, 0]): this file checks the protocol's swaps and balances as they happen. The
    // key server's default, sweeping later, is checked in test/channel-decisions.test.ts ("amounts (a)").
    const startKs = (channels: Parameters<typeof startKeyServer>[0]['channels'] = {}) =>
      startKeyServer({ outDir: out, mintUrl: MINT, unit, stateFile: ':memory:', channels: { privkey: creator.sk, minLifetime: 1, checkMs: 3_600_000, sweepDelaySec: [0, 0], ...channels } });

    /** A channel opened by hand (no ChannelPayer): defined from the offer and funded, not yet announced. */
    const fundedChannel = async (server: string, capacity: number, lifetime = 3600) => {
      const offer = (await (await fetch(`${server}/channel/info`)).json()) as ChannelOffer;
      const sender = await SpilmanSender.create({
        receiverPubkey: offer.receiver_pubkey, mint: offer.mint, unit: offer.unit, keyset: keysetInfoFromWallet(wallet.wallet, offer.keyset_id),
        capacity, expiry_timestamp: Math.floor(Date.now() / 1000) + lifetime,
      });
      await sender.acceptFunding(await wallet.sendToOutputs(sender.state.params.funding_token_amount, sender.fundingOutputData()));
      return sender;
    };
    const postOpen = (server: string, body: unknown) => fetch(`${server}/channel/open`, { method: 'POST', body: JSON.stringify(body) });
    const header = async (s: SpilmanSender, balance: number, path?: string) =>
      encodePaymentHeader({ ...(await s.pay(balance)), ...(path && { code: requestCode(s.channel.channelSecret, s.channelId, path, balance) }) });

    before(async () => {
      out = await mkdtemp(join(tmpdir(), 'ppk-channel-'));
      ks = await startKs();
      pkg = await packageContent({
        generateSeconds: 12, segmentSeconds: 4, title: 'channel', pricePerSegment: price, unit,
        keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: out,
      });
      keys = (JSON.parse(await readFile(join(out, 'private', pkg.contentId, 'keys.json'), 'utf8')) as { keys: string[] }).keys;
      wallet = await ViewerWallet.open(MINT, { unit });
      await wallet.topUp(unit === 'sat' ? 200 : 20_000);
    });
    after(async () => {
      await ks.close();
      await rm(out, { recursive: true, force: true });
    });

    it('advertises channels, sells keys for signatures with no mint call, and settles in two swaps', async () => {
      const r402 = await fetch(keyUrl(0));
      assert.equal(r402.status, 402);
      assert.equal(r402.headers.get('X-PPK-Channels'), '/channel/info');
      const offer = (await (await fetch(`${ks.url}/channel/info`)).json()) as ChannelOffer;
      assert.equal(offer.receiver_pubkey, creator.pk);

      const payer = await ChannelPayer.load(wallet, undefined, SWEEP_NOW);
      const before = wallet.balance;
      const mintOps = ks.stats.mintRedemptions;
      const capacity = 3 * price;
      for (let i = 0; i < 3; i++) {
        const { header, opened } = await payer.pay(ks.url, price, { capacity, lifetime: 3600 });
        assert.equal(Boolean(opened), i === 0, 'only the first key opens a channel');
        const res = await buy(i, header);
        assert.equal(res.status, 200);
        assert.equal(await hex(res), keys[i]);
      }
      assert.equal(ks.stats.channelPayments, 3);
      assert.equal(ks.stats.mintRedemptions, mintOps, 'the key server made no mint call while selling');

      const settled = await payer.settle(ks.url);
      assert.equal(settled.closed, 1);
      assert.equal(ks.stats.channelsClosed, 1);
      assert.equal(ks.stats.mintRedemptions, mintOps + 2, 'two mint swaps for any number of keys: the close, then the creator sweeping its outputs');
      const cost = before - wallet.balance;
      assert.ok(cost >= 3 * price, 'the viewer paid at least the price');
      // Fees are a whole unit per swap whatever the number of keys: open, close, two sweeps.
      assert.ok(cost - 3 * price <= 4, `fees ${cost - 3 * price} ${unit}`);
    });

    it('rejects bad signatures, underpayment, overdraft and unknown channels, and serves a re-request free', async () => {
      const c = await fundedChannel(ks.url, 2 * price);
      const open = c.openMessage();
      assert.equal((await postOpen(ks.url, open)).status, 200);
      assert.equal((await postOpen(ks.url, open)).status, 200, 'announcing the same channel twice is harmless');
      const other = await postOpen(ks.url, { ...open, params: { ...open.params, setup_timestamp: open.params.setup_timestamp - 1 } });
      assert.equal(other.status, 400, 'one funding cannot back two channels');
      assert.match(await other.text(), /bad_funding/);

      const good = await c.pay(price);
      const bad = encodePaymentHeader({ ...good, signature: good.signature.slice(0, -2) + (good.signature.endsWith('00') ? '11' : '00') });
      assert.equal((await buy(0, bad)).status, 400, 'tampered signature');
      assert.equal((await buy(0, encodePaymentHeader(c.signBalance(price - 1)))).status, 400, 'balance below the price');
      assert.match(await (await buy(0, encodePaymentHeader({ ...good, channel_id: 'ab'.repeat(32) }))).text(), /unknown channel/);
      assert.match(await (await buy(0, `${c.channelId}.${price}.${good.signature}`)).text(), /malformed/);

      assert.equal((await buy(0, encodePaymentHeader(good))).status, 200);
      assert.equal((await buy(0, encodePaymentHeader(good))).status, 200, 'the same key again costs nothing more');
      assert.equal((await buy(1, encodePaymentHeader(good))).status, 400, 'a second key needs a higher balance');
      assert.equal((await buy(1, await header(c, 2 * price))).status, 200);
      assert.throws(() => c.signBalance(2 * price + 1), /outside the channel/);
      assert.match(await (await buy(2, encodePaymentHeader({ ...good, balance: 2 * price + 1 }))).text(), /above capacity/);
      const state = (await (await fetch(`${ks.url}/channel/${c.channelId}`)).json()) as { consumed: number };
      assert.equal(state.consumed, 2 * price);
    });

    it('refuses funding the sender could spend alone, or that expires too soon', async () => {
      const c = await fundedChannel(ks.url, price);
      const open = c.openMessage();
      const post = (params: unknown, funding: unknown = open.funding) => postOpen(ks.url, { params, funding });
      // Same proofs, but claimed under different terms: other terms make another channel, with other locks.
      assert.match(await (await post({ ...open.params, expiry_timestamp: open.params.expiry_timestamp + 10 })).text(), /bad_funding/);
      assert.match(await (await post({ ...open.params, capacity: open.params.capacity * 4 })).text(), /bad_params/);
      assert.match(await (await post({ ...open.params, receiver_pubkey: newSecpKey().pk })).text(), /another receiver/);
      // A proof locked to the sender alone, dressed up as funding.
      const lone = await wallet.lockOut(open.params.funding_token_amount, { pubkey: open.params.sender_pubkey });
      assert.match(await (await post(open.params, lone.map(proofToJSON))).text(), /bad_funding/);
      // Forged mint signature.
      const forged = open.funding.map((p) => ({ ...p, C: p.C.slice(0, -2) + (p.C.endsWith('00') ? '11' : '00') }));
      assert.equal((await post(open.params, forged)).status, 400);
      const strict = await startKs({ minLifetime: 7200 });
      const short = await postOpen(strict.url, open);
      assert.match(await short.text(), /expiry too soon/);
      await strict.close();
    });

    it('pays before each key is served: the viewer cannot back out once it has the keys', async (t) => {
      const own = await startKs();
      t.after(() => own.close());
      const c = await fundedChannel(own.url, 4 * price);
      assert.equal((await postOpen(own.url, c.openMessage())).status, 200);
      // No key without a signed balance that already covers it.
      assert.equal((await fetch(keyUrl(0, own.url))).status, 402);
      for (let i = 0; i < 2; i++) assert.equal((await buy(i, await header(c, (i + 1) * price), own.url)).status, 200);

      // The viewer now has two keys and tries to get its money back.
      const funding = c.openMessage().funding;
      await assert.rejects(c.reclaim(wallet.wallet, Number.MAX_SAFE_INTEGER), 'the refund key does nothing before expiry (the mint checks the locktime)');
      const ch = c.channel;
      const own0 = ch.commitmentOutputs(0).map((o) => ch.blindedMessage(o, ch.params.keyset_id));
      const alone = funding.map((p, i) => ({ ...proofFromJSON(p), witness: i === 0 ? JSON.stringify({ signatures: [c.signBalance(0).signature] }) : undefined }));
      await assert.rejects(wallet.wallet.mint.swap({ inputs: alone, outputs: own0 }), 'the viewer cannot close at balance 0 alone');
      const closeReq = await fetch(`${own.url}/channel/${c.channelId}/close`, { method: 'POST', body: JSON.stringify({ sig: 'ab'.repeat(64) }) });
      assert.equal(closeReq.status, 401, 'nobody else can ask the creator to close');

      // Whenever it likes, the creator cashes what it was signed.
      await own.closeExpiringChannels();
      assert.equal(own.stats.channelsClosed, 0, 'nothing forces the creator to close early');
      const early = await fetch(`${own.url}/channel/${c.channelId}/close`, {
        method: 'POST',
        body: JSON.stringify({ sig: signCloseRequest(c.channelId, c.state.sender_secret_key), final: c.signBalance(0) }),
      });
      assert.equal(early.status, 200);
      assert.equal(((await early.json()) as { balance: number }).balance, 2 * price, 'a viewer cannot settle for less than the keys it bought');
      assert.ok(own.stats.earned >= 2 * price - 1, `the creator was paid (${own.stats.earned} ${unit})`);
    });

    it('can prepay several keys with one signature, bound to each request, and settle for what it used', async (t) => {
      const own = await startKs();
      t.after(() => own.close());
      const payer = await ChannelPayer.load(wallet, undefined, SWEEP_NOW);
      const want = { capacity: 8 * price, lifetime: 3600, ahead: 2 * price };
      for (let i = 0; i < 3; i++) assert.equal((await payer.buy(own.url, keyUrl(i, own.url), price, want)).res.status, 200);
      assert.equal(own.stats.channelPayments, 3);
      assert.equal(own.stats.channelSignatures, 2, 'three keys, two signatures: each prepaid two keys');
      assert.deepEqual(payer.list().map((c) => [c.balance, c.used]), [[4 * price, 3 * price]]);

      // Someone who copies a header cannot spend the viewer's credit on another key.
      const { header } = await payer.pay(own.url, price, want, new URL(keyUrl(1, own.url)).pathname);
      assert.match(await (await buy(2, header, own.url)).text(), /request code/, 'the code is for another key');
      const { code: _, ...bare } = JSON.parse(header) as { code: string };
      assert.match(await (await buy(2, JSON.stringify(bare), own.url)).text(), /request code/, 'and the credit needs a code');

      // Leaving early: settle for what was used, not what was signed.
      const before = wallet.balance;
      await payer.settle(own.url);
      assert.equal(own.stats.channelsClosed, 1);
      const earnedFor = own.stats.earned;
      assert.ok(earnedFor <= 4 * price && earnedFor >= 3 * price - 1, `the creator was paid for the keys used (${earnedFor} ${unit}), not all the credit`);
      assert.ok(wallet.balance > before);
    });

    it('lets the viewer recover its change from the mint after the creator closes and disappears', async () => {
      const own = await startKs({ closeMarginSec: 10 ** 9 });
      const payer = await ChannelPayer.load(wallet, undefined, SWEEP_NOW);
      for (let i = 0; i < 2; i++) assert.equal((await buy(i, (await payer.pay(own.url, price, { capacity: 8 * price, lifetime: 3600 })).header, own.url)).status, 200);
      await own.closeExpiringChannels(); // closes everything: the margin covers any expiry
      assert.equal(own.stats.channelsClosed, 1);
      assert.equal(own.stats.earned >= 2 * price - 1, true);
      await own.close();
      const before = wallet.balance;
      const settled = await payer.settle(own.url); // the key server is gone: NUT-09 restore
      assert.equal(settled.closed, 1);
      assert.ok(wallet.balance > before, 'change came back without the creator');
    });

    it('carries on through a new channel if the creator closes one mid-use, and collects the old change', async (t) => {
      const own = await startKs({ closeMarginSec: 10 ** 9 });
      t.after(() => own.close());
      const payer = await ChannelPayer.load(wallet, undefined, SWEEP_NOW);
      const want = { capacity: 8 * price, lifetime: 3600 };
      const a0 = wallet.balance;
      const first = await payer.buy(own.url, keyUrl(0, own.url), price, want);
      const openCost = a0 - wallet.balance; // funding and the swap's fee (the key is paid by signature)
      assert.equal(first.res.status, 200);
      assert.ok(first.opened);
      await own.closeExpiringChannels(); // the creator collects its earnings early
      const b0 = wallet.balance;
      const second = await payer.buy(own.url, keyUrl(1, own.url), price, want);
      assert.equal(second.res.status, 200, 'the purchase went through a new channel');
      assert.equal(await hex(second.res), keys[1]);
      assert.ok(second.opened, 'a new channel was opened');
      assert.equal(own.stats.channelsOpened, 2);
      // The old channel's change is collected as the purchase that found it closed goes through (review R6; it was
      // left as 'closed-remote' for the settle before): only the new channel is open.
      assert.deepEqual(payer.list().filter((c) => c.state === 'open').map((c) => c.balance), [price]);
      const before = wallet.balance;
      const settled = await payer.settle(own.url);
      assert.ok(settled.closed >= 1);
      assert.ok(wallet.balance > before, "the new channel's change came back");
      assert.deepEqual(payer.list(), [], 'both channels settled and forgotten');
      // From before that purchase to now, less the new channel's opening (the same size as the first): both channels'
      // change, about 7 keys' worth each less a sweep's fee; with the old change lost, only the new one's.
      const back = wallet.balance - b0 + openCost;
      assert.ok(back >= 9 * price, `both channels' change came back: ${back} ${unit} since the second purchase, less its channel's opening`);
    });

    it('lets the viewer take everything back after expiry if the creator never closes', async () => {
      const lazy = await startKs({ closeMarginSec: 0 });
      const payer = await ChannelPayer.load(wallet, undefined, SWEEP_NOW);
      const before = wallet.balance;
      assert.equal((await buy(0, (await payer.pay(lazy.url, price, { capacity: 2 * price, lifetime: 2 })).header, lazy.url)).status, 200);
      await lazy.close();
      await new Promise((r) => setTimeout(r, 3500));
      const settled = await payer.settle(lazy.url);
      assert.equal(settled.closed, 1);
      const lost = before - wallet.balance;
      assert.ok(lost <= 3, `the viewer lost only fees (${lost} ${unit}): the creator was paid nothing for closing too late`);
    });
  });
}
