/**
 * Mint load of one viewing, per payment mode, through the app's own purchase
 * code (KeySession, ChannelPayer): every request to the mint is counted, by
 * who made it (the viewer or the key server).
 *
 * Usage: tsx scripts/measure-viewing.ts [--segments 64] [--viewings 3]
 *   (PPK_MINT: the mint, default http://127.0.0.1:3338)
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { parseArgs } from 'node:util';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { CHANNEL_SEGMENTS, KeySession } from '../src/web/session.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const { values: a } = parseArgs({ options: { segments: { type: 'string', default: '64' }, viewings: { type: 'string', default: '3' } } });
const N = Number(a.segments);
const V = Number(a.viewings);
const HOUR = 900; // 4-second segments

const viewer = new AsyncLocalStorage<boolean>();
const counts = new Map<string, number>();
const real = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const u = String(input instanceof Request ? input.url : input);
  if (u.startsWith(MINT) && (init?.method ?? 'GET') === 'POST') {
    const k = `${viewer.getStore() ? 'viewer' : 'key server'} ${new URL(u).pathname.split('/').pop()}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return real(input, init);
}) as typeof fetch;

const root = await mkdtemp(join(tmpdir(), 'ppk-viewing-'));
const ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', log: () => {}, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000 } });
const seeder = await startSeeder({ roots: { '/content': join(root, 'public') } });
const v = await packageContent({ generateSeconds: N, segmentSeconds: 1, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'measure' });
const n = v.signed.manifest.segments.length;
const wallet = await ViewerWallet.open(MINT);
await wallet.topUp(Math.max(500, 8 * n * V));

const rows: string[] = [];
for (const mode of ['online', 'channel'] as const) {
  const payer = await ChannelPayer.load(wallet);
  counts.clear();
  await viewer.run(true, async () => {
    for (let i = 0; i < V; i++) {
      const s = new KeySession(v.signed.manifest, `${seeder.url}/content/${v.contentId}/manifest.json`, wallet, { budget: 10 * n, mode, channels: payer, onEvent: () => undefined });
      for (let k = 0; k < n; k++) await s.buyKey(k);
      if (mode === 'channel') await payer.settle(ks.url, { scope: s.scope });
    }
  });
  await new Promise((r) => setTimeout(r, 200)); // the key server's batched checks
  const per = (k: string) => (counts.get(k) ?? 0) / V;
  const swaps = per('viewer swap') + per('key server swap');
  const reads = per('viewer restore') + per('key server restore') + per('viewer checkstate') + per('key server checkstate');
  const perHour = mode === 'online' ? (swaps / n) * HOUR : (swaps / Math.ceil(n / CHANNEL_SEGMENTS)) * Math.ceil(HOUR / CHANNEL_SEGMENTS); // per channel, times the channels of an hour
  rows.push(
    `${mode.padEnd(8)} per viewing of ${n} keys: swaps ${swaps.toFixed(1)} (viewer ${per('viewer swap').toFixed(1)}, key server ${per('key server swap').toFixed(1)}), ` +
      `read-only ${reads.toFixed(1)} (restore ${(per('viewer restore') + per('key server restore')).toFixed(1)}, checkstate ${(per('viewer checkstate') + per('key server checkstate')).toFixed(1)}); ` +
      `an hour of 4-second segments: ~${Math.round(perHour)} swaps`,
  );
}
console.log(rows.join('\n'));
await ks.close();
await seeder.close();
await rm(root, { recursive: true, force: true });
process.exit(0);
