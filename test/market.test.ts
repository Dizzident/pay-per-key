import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { HostLedger, curvePrice, effectivePrice, failureChance, hostFailure, loadPrice } from '../src/lib/market.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KIND, RelayPool, parseStorageOffer } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { BackupAgent, pieceBytesFor, requestBids } from '../src/tube/backup.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';

test('market arithmetic: supply curves, demand pricing, reliability', () => {
  const c = { floor: 10, ceiling: 40 };
  assert.equal(curvePrice(c, 0), 10);
  assert.equal(curvePrice(c, 1), 40);
  assert.equal(curvePrice(c, 0.5), 17.5, 'quadratic by default: stays near the floor while there is room');
  assert.ok(curvePrice(c, 0.9) > curvePrice(c, 0.8), 'rises with utilisation');
  assert.equal(curvePrice(c, 3), 40, 'clamped');

  assert.equal(loadPrice(1, 5, 0.4), 1, 'the floor while there is capacity');
  assert.equal(loadPrice(1, 5, 2.6), 3, 'in proportion to demand over capacity');
  assert.equal(loadPrice(1, 5, 50), 5, 'up to the ceiling');

  assert.equal(failureChance([]), 0.01, 'an unknown host: the prior');
  const clean = failureChance([{ checks: 200, failures: 0, firstSeen: 0, lastSeen: 0 }]);
  assert.ok(clean < 0.005, `200 clean checks: ${clean}`);
  assert.ok(failureChance([{ checks: 10, failures: 3, firstSeen: 0, lastSeen: 0 }]) > 0.1, 'failures count');

  // A buyer that has seen 1 failure in 20 checks across its hosts assumes the
  // same of a stranger: a proven host at 10 then beats a stranger at 8, not one at 6.
  const ledger = HostLedger.from(null);
  for (let i = 0; i < 200; i++) ledger.record('proven', true);
  for (let i = 0; i < 100; i++) ledger.record('flaky', i % 6 !== 0);
  assert.ok(Math.abs(ledger.pooled()! - 17 / 300) < 1e-9, 'pooled failure rate');
  const none = new Map();
  const proven = effectivePrice(10, hostFailure('proven', ledger, none));
  assert.ok(effectivePrice(8, hostFailure('stranger', ledger, none)) > proven, 'an unknown host must be clearly cheaper to win');
  assert.ok(effectivePrice(6, hostFailure('stranger', ledger, none)) < proven);
  assert.ok(hostFailure('flaky', ledger, none) > hostFailure('stranger', ledger, none), 'a host seen failing scores worse than a stranger');
  // Attestations count only when the buyer passes them in (from attesters it trusts).
  const vouched = new Map([['stranger', [{ checks: 500, failures: 0, firstSeen: 0, lastSeen: 0 }]]]);
  assert.ok(effectivePrice(9, hostFailure('stranger', ledger, vouched)) < proven, 'a host vouched for by a trusted attester competes on price');
  assert.deepEqual(HostLedger.from(JSON.stringify(ledger)).get('proven')?.checks, 200, 'the ledger round-trips');
});

test('storage market: bids, prices that follow utilisation, reputation, moving to cheaper hosts', async (t) => {
  const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
  if (!up) return t.skip(`no mint at ${MINT}`);
  const root = await mkdtemp(join(tmpdir(), 'ppk-market-'));
  const relay = await startRelay({ name: 'R' });
  const pool = new RelayPool([relay.url]);
  // Prices are scaled up and periods are a month, so that 1 MB pieces cost
  // more than the 1-unit minimum per period and price differences show.
  const MB = 1_000_000;
  const host = (i: number, floor: number) =>
    startSeeder({
      name: `Host ${i}`, dir: join(root, `h${i}`), nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, mintUrl: MINT, price: 1,
      relays: new RelayPool([relay.url]), seedOnDemand: false, checkMs: 200,
      storage: { pricePerGBMonth: floor, ceilingPerGBMonth: floor * 3, capacityBytes: 4 * MB, maxBytes: 2 * MB, periodSec: 2_592_000 },
    });
  const hosts = await Promise.all([8000, 9000, 10_000, 11_000, 12_000, 13_000, 14_000].map((f, i) => host(i, f)));
  t.after(async () => {
    for (const h of hosts) await h.close();
    pool.close();
    await relay.close();
    await rm(root, { recursive: true, force: true });
  });

  const blobs = [randomBytes(2_000), randomBytes(1_500_000), randomBytes(1_500_000), randomBytes(998_000)].map((b) => new Uint8Array(b));
  const total = blobs.reduce((s, b) => s + b.length, 0);
  const pieceBytes = pieceBytesFor(total, 4);
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(2000);
  const payer = await ChannelPayer.load(wallet);
  const ledger = HostLedger.from(null);

  // ---- 1. Ask for bids: every host that has room quotes its price with the piece stored.
  const bids = await requestBids(pool, { pieces: 6, pieceBytes, mint: MINT, unit: 'sat' }, 1500);
  assert.equal(bids.length, 7, 'every host bid');
  const quoteOf = (i: number) => bids.find((b) => b.url === hosts[i]!.url)!.pricePerGBMonth;
  const u = pieceBytes / (4 * MB);
  assert.equal(quoteOf(0), Math.round((8000 + 16_000 * u ** 2) * 10) / 10, 'quoted on its supply curve, as it would be with the piece');
  // With the piece, the three cheapest would ask 9,000, 10,125 and 11,250: only the first is within 10,000.
  assert.equal((await requestBids(pool, { pieces: 6, pieceBytes, mint: MINT, unit: 'sat', maxPricePerGBMonth: 10_000 }, 1000)).length, 1, 'hosts above the buyer’s limit stay silent');

  const agent = await BackupAgent.create({
    blobs, manifestSha256: createHash('sha256').update(blobs[0]!).digest('hex'), title: 'Market test', k: 4, n: 6, offers: bids, mint: MINT, unit: 'sat', payer,
    ledger: { hosts: ledger }, samples: 8,
  });
  const used = agent.report.pieces.map((p) => p.host);
  assert.deepEqual(used.sort(), hosts.slice(0, 6).map((h) => h.url).sort(), 'the six best quotes (all unknown, so cheapest first)');
  assert.equal(await agent.check(), 0, 'the first period: paid at once (what nobody has paid for does not count as sold)');
  const info = await (await fetch(`${hosts[0]!.url}/storage/info`)).json() as { pricePerGBMonth: number; utilisation: number };
  assert.ok(info.utilisation > 0.2 && info.pricePerGBMonth > 8000, `a host that took a piece asks more now (${info.pricePerGBMonth} at ${(info.utilisation * 100).toFixed(0)}% full)`);
  await new Promise((r) => setTimeout(r, 800)); // the next tick re-announces
  const offer0 = (await pool.query([{ kinds: [KIND.storageOffer], authors: [hosts[0]!.pubkey] }])).events.map(parseStorageOffer)[0];
  assert.equal(offer0?.pricePerGBMonth, info.pricePerGBMonth, 'and says so on the relays');

  // ---- 2. Checks build a record of each host.
  for (let i = 0; i < 2; i++) await agent.check(true);
  assert.equal(ledger.get(hosts[0]!.pubkey)?.checks, 3);
  assert.equal(ledger.get(hosts[0]!.pubkey)?.failures, 0);

  // ---- 3. A newcomer a little cheaper than the dearest host is not worth moving to (unproven) …
  const near = await host(7, 12_000);
  hosts.push(near);
  const nearBids = await requestBids(pool, { pieces: 1, pieceBytes, mint: MINT, unit: 'sat' }, 1000);
  assert.equal(await agent.rebalance(nearBids, MINT, 'sat'), 0, 'an unknown host must be clearly cheaper');
  // … one at a third of the price is.
  const cheap = await host(8, 3000);
  hosts.push(cheap);
  const cheapBids = await requestBids(pool, { pieces: 1, pieceBytes, mint: MINT, unit: 'sat' }, 1000);
  const dearest = hosts[5]!.url;
  assert.equal(await agent.rebalance(cheapBids, MINT, 'sat', { maxMoves: 1 }), 1);
  const now = agent.report.pieces.map((p) => p.host);
  assert.ok(now.includes(cheap.url) && !now.includes(dearest), 'the dearest piece moved to the cheap newcomer');
  assert.equal(cheap.storage!.pieces().length, 1);
  assert.equal(await agent.check(true), 0, 'and every piece still checks out');
  await payer.settle();
});
