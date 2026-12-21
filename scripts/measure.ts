/**
 * Measure cost and latency of buying every key of a 60 s clip (15 x 4 s segments)
 * against one or more mints. Usage: tsx scripts/measure.ts http://127.0.0.1:3338 [http://127.0.0.1:3339 ...]
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { play } from '../src/lib/player.ts';

const mints = process.argv.slice(2);
if (!mints.length) mints.push('http://127.0.0.1:3338');
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!;

for (const mint of mints) {
  const out = await mkdtemp(join(tmpdir(), 'ppk-measure-'));
  const fee = (await (await fetch(`${mint}/v1/keysets`)).json()) as { keysets: { input_fee_ppk: number }[] };
  const ks = await startKeyServer({ outDir: out, mintUrl: mint, log: (m) => m.startsWith('error') && console.log(m) });
  const pkg = await packageContent({
    generateSeconds: 60, segmentSeconds: 4, title: 'measure', pricePerSegment: 1, unit: 'sat',
    keyServer: ks.url, mints: [mint], creator: generateCreatorKeys(), outDir: out,
  });
  const seeder = await startSeeder({ roots: { '/content': join(out, 'public') } });
  const wallet = await ViewerWallet.open(mint);
  await wallet.topUp(100);
  const r = await play({ manifestUrl: `${seeder.url}/content/${pkg.contentId}/manifest.json`, wallet, budget: 100 });
  const totals = r.timings.map((t) => t.totalMs);
  console.log(JSON.stringify({
    stopped: r.stopped, mint, inputFeePpk: fee.keysets[0]?.input_fee_ppk, segments: r.played, paidCreator: r.spent,
    viewerCost: r.cost, creatorNet: ks.stats.earned, mintFees: r.cost - ks.stats.earned,
    costPerKey: +(r.cost / r.played).toFixed(2),
    latencyMs: { p50: +pct(totals, 50).toFixed(0), p90: +pct(totals, 90).toFixed(0), max: +Math.max(...totals).toFixed(0) },
  }));
  await seeder.close();
  await ks.close();
  await rm(out, { recursive: true, force: true });
}
