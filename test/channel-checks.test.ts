/**
 * The blocked-close checks of ordinary channels, made cheap: many channels'
 * commitments share NUT-09 restore requests (up to the mint's array limit),
 * NUT-07 is asked only about channels with a signed output, and a channel's
 * first payment is checked after its item goes out (batched with other new
 * channels), with later payments waiting for the result.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { encodePaymentHeader, type ChannelOffer } from '../src/lib/channel-wire.ts';
import { SpilmanReceiver, SpilmanSender, keysetInfoFromWallet } from '../src/lib/spilman/index.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/keysets`).then((r) => r.ok, () => false);
const log = process.env.PPK_LOG ? (tag: string) => (m: string) => console.log(`  [${tag}] ${m}`) : () => undefined;
const now = () => Math.floor(Date.now() / 1000);

/** Count this process's requests to the mint, by "METHOD /path"; optionally make restores slow. */
function countMintRequests(o: { restoreDelayMs?: number } = {}) {
  const counts = new Map<string, number>();
  /** When the first restore asked since the last reset got its answer back (performance.now()). */
  let firstAnswer: { at?: number; seen: Promise<number>; got: (t: number) => void };
  const fresh = () => {
    let got!: (t: number) => void;
    const seen = new Promise<number>((r) => (got = r));
    firstAnswer = { seen, got };
  };
  fresh();
  const real = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input instanceof Request ? input.url : input);
    if (u.startsWith(MINT)) {
      const k = `${init?.method ?? (input instanceof Request ? input.method : 'GET')} ${new URL(u).pathname}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
      if (o.restoreDelayMs && k === 'POST /v1/restore') {
        const since = firstAnswer;
        return new Promise((r) => setTimeout(r, o.restoreDelayMs))
          .then(() => real(input, init))
          .then((res) => {
            if (since.at === undefined) since.got((since.at = performance.now()));
            return res;
          });
      }
    }
    return real(input, init);
  }) as typeof fetch;
  return {
    get: (k: string) => counts.get(k) ?? 0,
    /** Resolves with when the first restore asked since the last reset was answered, as the asker got it. */
    firstRestoreAnswer: () => firstAnswer.seen,
    reset: () => {
      counts.clear();
      fresh();
    },
    restore: () => {
      globalThis.fetch = real;
    },
  };
}

describe('batched blocked-close checks (needs a local test mint)', { skip: up ? false : `no mint at ${MINT}` }, () => {
  let out: string;
  let pkg: PackageResult;
  let wallet: ViewerWallet;
  const creator = newSecpKey();
  let ksUrl = '';
  const keyUrl = (i: number) => `${ksUrl}/content/${pkg.contentId}/key/${i}`;

  before(async () => {
    out = await mkdtemp(join(tmpdir(), 'ppk-checks-'));
    pkg = await packageContent({
      generateSeconds: 16, segmentSeconds: 4, title: 'checks', pricePerSegment: 1, unit: 'sat',
      keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: out,
    });
    wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(400);
  });
  after(async () => {
    await rm(out, { recursive: true, force: true });
  });

  /** A funded channel to `offer`'s receiver. */
  async function channel(offer: Pick<ChannelOffer, 'receiver_pubkey' | 'mint' | 'unit' | 'keyset_id'>, capacity = 4) {
    const alice = await SpilmanSender.create({
      receiverPubkey: offer.receiver_pubkey, mint: offer.mint, unit: offer.unit, keyset: keysetInfoFromWallet(wallet.wallet, offer.keyset_id),
      capacity, expiry_timestamp: now() + 3600,
    });
    await alice.acceptFunding(await wallet.sendToOutputs(alice.state.params.funding_token_amount, alice.fundingOutputData()));
    return alice;
  }

  it('checkCommitments: many channels in ceil(outputs / limit) restore requests, NUT-07 only where an output is signed', async () => {
    const w = new Wallet(MINT, { unit: 'sat' });
    await w.loadMint();
    const keyset = keysetInfoFromWallet(w);
    const sk = newSecpKey();
    const charlie = new SpilmanReceiver(sk.sk, { keysets: [keyset], minLifetimeSec: 2, closeMarginSec: 1, outputCheck: {} });
    const offer = { receiver_pubkey: charlie.pubkey, mint: MINT, unit: 'sat', keyset_id: keyset.id };
    const alices = [];
    for (let i = 0; i < 5; i++) {
      const a = await channel(offer, 8);
      charlie.openChannel(a.openMessage());
      // Recorded without the (here, separate) check: this test is about the check itself.
      const rec = charlie.state.channels[a.channelId]!;
      rec.balance = 3 + i;
      rec.signature = (await a.pay(3 + i)).signature;
      alices.push(a);
    }
    // Channel 2 is blocked: its payer had the mint sign one of its own commitment outputs.
    const target = alices[2]!.channel.commitmentOutputs(5).find((o) => o.context === 'sender')!;
    await wallet.sendToOutputs(target.amount, [alices[2]!.channel.outputData(target)]);

    const outputs = alices.reduce((t, a, i) => t + a.channel.commitmentOutputs(3 + i).length, 0);
    const calls = { restore: 0, restored: 0, check: 0, Ys: 0, limit: 4 };
    const restore = w.mint.restore.bind(w.mint);
    const check = w.mint.check.bind(w.mint);
    w.mint.restore = (async (req: Parameters<typeof restore>[0]) => {
      calls.restore++;
      calls.restored += req.outputs.length;
      assert.ok(req.outputs.length <= calls.limit, `at most the per-request limit (${req.outputs.length})`);
      return restore(req);
    }) as typeof restore;
    w.mint.check = (async (req: Parameters<typeof check>[0]) => {
      calls.check++;
      calls.Ys += req.Ys.length;
      return check(req);
    }) as typeof check;

    const res = await charlie.checkCommitments(w, alices.map((a) => ({ channelId: a.channelId })), 4);
    assert.deepEqual(alices.map((a) => res.get(a.channelId)), ['clean', 'clean', 'blocked', 'clean', 'clean']);
    assert.equal(calls.restored, outputs, `every commitment output asked once (${outputs})`);
    assert.equal(calls.restore, Math.ceil(outputs / 4), `${outputs} outputs in ${calls.restore} requests of at most 4`);
    assert.deepEqual([calls.check, calls.Ys], [1, alices[2]!.state.funding.length], 'NUT-07 only for the blocked channel’s funding');
    assert.equal(charlie.state.channels[alices[2]!.channelId]!.status, 'blocked');
    assert.deepEqual(alices.map((a) => charlie.state.channels[a.channelId]!.checked), [3, 4, undefined, 6, 7]);

    // With the default limit (the mint's array limit, less a margin): one request for all of them.
    calls.restore = 0;
    calls.check = 0;
    calls.limit = 1000;
    const again = await charlie.checkCommitments(w, alices.filter((_, i) => i !== 2).map((a) => ({ channelId: a.channelId })));
    assert.equal(calls.restore, 1);
    assert.equal(calls.check, 0);
    assert.ok([...again.values()].every((r) => r === 'clean'));
  });

  it('a key server checks all its paid channels in one restore request, and first payments do not wait for the mint', async (t) => {
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', log: log('ks'), channels: { privkey: creator.sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    // A slow mint (restores take 600 ms) shows whether a first key waits for one.
    const mint = countMintRequests({ restoreDelayMs: 600 });
    t.after(async () => {
      mint.restore();
      await ks.close();
    });
    ksUrl = ks.url;
    const offer = (await (await fetch(`${ks.url}/channel/info`)).json()) as ChannelOffer;
    const N = 6;
    const alices = [];
    for (let i = 0; i < N; i++) {
      const a = await channel(offer);
      assert.equal((await fetch(`${ks.url}/channel/open`, { method: 'POST', body: JSON.stringify(a.openMessage()) })).status, 200);
      alices.push(a);
    }
    mint.reset();
    const headers = await Promise.all(alices.map(async (a) => encodePaymentHeader(await a.pay(1))));
    const served: number[] = [];
    await Promise.all(
      headers.map(async (h) => {
        const r = await fetch(keyUrl(0), { headers: { 'X-PPK-Channel': h } });
        served.push(performance.now());
        assert.equal(r.status, 200);
      }),
    );
    // Whatever the load: every first key is out before the first check's answer is back from the (slow) mint.
    const answered = await Promise.race([mint.firstRestoreAnswer(), new Promise<number>((r) => setTimeout(() => r(NaN), 10_000))]);
    assert.ok(!Number.isNaN(answered), 'the first checks went to the mint');
    assert.ok(
      served.every((t) => t < answered),
      `every first key went out without waiting for the mint's answer to the first check: served ${served.map((t) => Math.round(t - answered)).join(', ')} ms from that answer`,
    );
    // The first checks follow, batched.
    await new Promise((r) => setTimeout(r, 1000));
    const firstChecks = mint.get('POST /v1/restore');
    assert.ok(firstChecks >= 1);
    assert.ok(firstChecks < N, `${N} first checks took ${firstChecks} restore request(s)`);

    // More keys on every channel, then the periodic check: one request for all N.
    for (const a of alices) assert.equal((await fetch(keyUrl(1), { headers: { 'X-PPK-Channel': encodePaymentHeader(await a.pay(2)) } })).status, 200);
    mint.reset();
    await ks.checkChannelOutputs();
    assert.equal(mint.get('POST /v1/restore'), 1, `the periodic check of ${N} channels`);
    assert.equal(mint.get('POST /v1/checkstate'), 0, 'nothing signed: no NUT-07');
    assert.equal(ks.stats.channelsBlocked, 0);
    console.log(`    ${N} channels: first checks in ${firstChecks} restore request(s), the periodic check in 1`);
  });

  it('a channel blocked before its first payment is caught after its first key: nothing after that is sold', async (t) => {
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', log: log('ks'), channels: { privkey: creator.sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    t.after(() => ks.close());
    ksUrl = ks.url;
    const offer = (await (await fetch(`${ks.url}/channel/info`)).json()) as ChannelOffer;
    const alice = await channel(offer);
    assert.equal((await fetch(`${ks.url}/channel/open`, { method: 'POST', body: JSON.stringify(alice.openMessage()) })).status, 200);
    // Blocked from the start: one of the payer's own outputs of the commitment at 1.
    const target = alice.channel.commitmentOutputs(1).find((o) => o.context === 'sender')!;
    await wallet.sendToOutputs(target.amount, [alice.channel.outputData(target)]);

    // Payments 1 and 2 sent at once, as a fast viewer might: the second waits for the first's check.
    const [first, second] = await Promise.all([
      fetch(keyUrl(0), { headers: { 'X-PPK-Channel': encodePaymentHeader(await alice.pay(1)) } }),
      new Promise((r) => setTimeout(r, 2)).then(async () => fetch(keyUrl(1), { headers: { 'X-PPK-Channel': encodePaymentHeader(await alice.pay(2)) } })),
    ]);
    assert.equal(first.status, 200, 'the first key goes out before the check');
    assert.equal(second.status, 400);
    assert.match(await second.text(), /channel blocked/);
    const third = await fetch(keyUrl(2), { headers: { 'X-PPK-Channel': encodePaymentHeader(await alice.pay(3)) } });
    assert.equal(third.status, 400);
    assert.equal(ks.stats.keysSold, 1, 'exposure: one key');
    assert.equal(ks.stats.channelsBlocked, 1);
  });
});
