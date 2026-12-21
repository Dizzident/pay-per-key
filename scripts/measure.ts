/**
 * Measure cost, mint load and latency of buying every key of a 60 s clip
 * (15 x 4 s segments at 1 sat) against one or more mints, in two modes:
 *   online - a fresh bearer token per segment, redeemed at the mint immediately (baseline)
 *   locked - proofs prepaid (P2PK-locked to the creator) in one swap, accepted offline, batch-redeemed
 *
 * Usage: tsx scripts/measure.ts http://127.0.0.1:3338 [http://127.0.0.1:3339 ...]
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

const mints = process.argv.slice(2);
if (!mints.length) mints.push('http://127.0.0.1:3338');
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;
const SEGMENTS = 15;

for (const mint of mints) {
  const fee = (await (await fetch(`${mint}/v1/keysets`)).json()) as { keysets: { input_fee_ppk: number }[] };
  for (const mode of ['online', 'locked'] as const) {
    const out = await mkdtemp(join(tmpdir(), 'ppk-measure-'));
    const ks = await startKeyServer({
      outDir: out,
      mintUrl: mint,
      locked: mode === 'locked' ? { privkey: newSecpKey().sk, batchSize: 1000 } : undefined,
      log: (m) => m.startsWith('error') && console.log(m),
    });
    const pkg = await packageContent({
      generateSeconds: SEGMENTS * 4, segmentSeconds: 4, title: 'measure', pricePerSegment: 1, unit: 'sat',
      keyServer: ks.url, mints: [mint], creator: generateCreatorKeys(), outDir: out,
    });
    const seeder = await startSeeder({ roots: { '/content': join(out, 'public') } });
    const wallet = await ViewerWallet.open(mint);
    await wallet.topUp(100);
    const startBalance = wallet.balance;
    let viewerMintCalls = 0;

    let prepaid;
    if (mode === 'locked') {
      // Learn the creator's lock key from the first 402, then prepay the whole clip in one swap.
      const pr = decodePaymentRequest((await fetch(`${ks.url}/content/${pkg.contentId}/key/0`)).headers.get('X-Cashu')!);
      prepaid = await prepayLocked(wallet, { creatorPubkey: pr.nut10!.data, count: SEGMENTS, price: 1, lockSeconds: 3600 });
      viewerMintCalls += 1;
    }
    const r = await play({ manifestUrl: `${seeder.url}/content/${pkg.contentId}/manifest.json`, wallet, budget: 100, prepaid });
    if (mode === 'online') viewerMintCalls += r.played;
    await ks.close(); // flushes the locked batch
    const viewerCost = startBalance - wallet.balance;
    const totals = r.timings.map((t) => t.totalMs);
    console.log(JSON.stringify({
      mint, inputFeePpk: fee.keysets[0]?.input_fee_ppk, mode, stopped: r.stopped, segments: r.played,
      viewerCost, costPerKey: +(viewerCost / r.played).toFixed(2), creatorNet: ks.stats.earned,
      mintFees: viewerCost - ks.stats.earned,
      mintSwaps: { viewer: viewerMintCalls, creator: ks.stats.mintRedemptions },
      latencyMs: { p50: +pct(totals, 50).toFixed(0), p90: +pct(totals, 90).toFixed(0) },
    }));
    await seeder.close();
    await rm(out, { recursive: true, force: true });
  }
}
