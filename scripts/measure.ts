/**
 * Measure cost, mint load and latency of buying every key of a 60 s clip
 * (15 x 4 s segments, 1 sat each unless given) against one or more mints, in three modes:
 *   online  - a fresh bearer token per segment, redeemed at the mint immediately (baseline)
 *   locked  - proofs prepaid (P2PK-locked to the creator) in one swap, accepted offline, batch-redeemed
 *   channel - a payment channel: one swap to open, a signature per key, one swap to close
 *
 * Usage: tsx scripts/measure.ts http://127.0.0.1:3338 [http://127.0.0.1:3340@msat:10 ...]
 * (`mint@unit:price` prices each segment in that unit.)
 * (The mints need MINT_RATE_LIMIT=FALSE for the online mode, see docs/FINDINGS.md.)
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePaymentRequest } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { play } from '../src/lib/player.ts';
import { newSecpKey, prepayLocked } from '../src/lib/locked.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';

const mints = process.argv.slice(2);
if (!mints.length) mints.push('http://127.0.0.1:3338');
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;
const SEGMENTS = 15;

for (const arg of mints) {
  const [mint, spec] = arg.split('@') as [string, string | undefined];
  const [unit, priceStr] = (spec ?? 'sat:1').split(':') as [string, string];
  const price = Number(priceStr);
  const budget = SEGMENTS * price * 4;
  const fee = (await (await fetch(`${mint}/v1/keysets`)).json()) as { keysets: { unit: string; input_fee_ppk: number }[] };
  for (const mode of ['online', 'locked', 'channel'] as const) {
    // Locked batches hand over one proof per segment, so the price must be a single denomination.
    if (mode === 'locked' && (price & (price - 1)) !== 0) {
      console.log(JSON.stringify({ mint, unit, price, mode, skipped: 'price is not a power of two, so one proof cannot pay one segment' }));
      continue;
    }
    const out = await mkdtemp(join(tmpdir(), 'ppk-measure-'));
    const ks = await startKeyServer({
      outDir: out,
      mintUrl: mint,
      unit,
      locked: mode === 'locked' ? { privkey: newSecpKey().sk, batchSize: 1000 } : undefined,
      channels: mode === 'channel' ? { privkey: newSecpKey().sk } : undefined,
      log: (m) => m.startsWith('error') && console.log(m),
    });
    const pkg = await packageContent({
      generateSeconds: SEGMENTS * 4, segmentSeconds: 4, title: 'measure', pricePerSegment: price, unit,
      keyServer: ks.url, mints: [mint], creator: generateCreatorKeys(), outDir: out,
    });
    const seeder = await startSeeder({ roots: { '/content': join(out, 'public') } });
    const wallet = await ViewerWallet.open(mint, { unit });
    await wallet.topUp(budget);
    const startBalance = wallet.balance;
    let viewerMintCalls = 0;

    let prepaid;
    if (mode === 'locked') {
      // Learn the creator's lock key from the first 402, then prepay the whole clip in one swap.
      const pr = decodePaymentRequest((await fetch(`${ks.url}/content/${pkg.contentId}/key/0`)).headers.get('X-Cashu')!);
      prepaid = await prepayLocked(wallet, { creatorPubkey: pr.nut10!.data, count: SEGMENTS, price, lockSeconds: 3600 });
      viewerMintCalls += 1;
    }
    const payer = mode === 'channel' ? await ChannelPayer.load(wallet) : undefined;
    const channels = payer ? { payer, capacity: SEGMENTS * price, lifetime: 3600 } : undefined;
    const r = await play({ manifestUrl: `${seeder.url}/content/${pkg.contentId}/manifest.json`, wallet, budget, prepaid, channels });
    if (mode === 'online') viewerMintCalls += r.played;
    if (payer) {
      // Close at the creator (close + its sweep) and sweep our change back.
      const settled = await payer.settle();
      viewerMintCalls += 1 + (settled.returned > 0 ? 1 : 0);
    }
    await ks.close(); // flushes the locked batch
    const viewerCost = startBalance - wallet.balance;
    const totals = r.timings.map((t) => t.totalMs);
    console.log(JSON.stringify({
      mint, unit, price, inputFeePpk: fee.keysets.find((k) => k.unit === unit)?.input_fee_ppk, mode, stopped: r.stopped, segments: r.played,
      viewerCost, costPerKey: +(viewerCost / r.played).toFixed(2), creatorNet: ks.stats.earned,
      mintFees: viewerCost - ks.stats.earned,
      mintSwaps: { viewer: viewerMintCalls, creator: ks.stats.mintRedemptions },
      latencyMs: { p50: +pct(totals, 50).toFixed(0), p90: +pct(totals, 90).toFixed(0) },
    }));
    await seeder.close();
    await rm(out, { recursive: true, force: true });
  }
}
