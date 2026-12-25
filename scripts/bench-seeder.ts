/**
 * Paid-seeder load test: segments per second, bytes per second and latency of
 * one seeder (src/tube/seeder.ts), paid by channel and by a fresh token per
 * segment, under real HTTP and against the local test mint. The seeder runs in
 * a process of its own, so the load generator's CPU is not counted as its.
 *
 * Usage: tsx scripts/bench-seeder.ts [--viewers 32] [--segments 40] [--tokens 200] [--size small|large] [--skip-channel] [--skip-token]
 *
 * --size: about 0.1 MB per segment (small) or 2 to 3 MB (large: 4 s of 1080p at 5 Mbit/s).
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent } from '../src/lib/packager.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { encodePaymentHeader, type ChannelOffer } from '../src/lib/channel-wire.ts';
import { SpilmanSender, keysetInfoFromWallet } from '../src/lib/spilman/index.ts';
import { RelayPool } from '../src/tube/nostr.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { blobHost } from '../test/lib/blobs.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';

if (process.argv[2] === '--child') {
  const [, , , dir, sha, source] = process.argv;
  const s = await startSeeder({ name: 'bench', dir: dir!, mintUrl: MINT, price: 1, relays: new RelayPool([]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000, nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, ohttp: false });
  await s.seed(sha!, [source!]);
  process.on('message', (m: string) => {
    if (m === 'stats') process.send!({ stats: { ...s.stats }, cpu: process.cpuUsage(), rss: process.memoryUsage().rss, peak: process.resourceUsage().maxRSS * 1024 });
    if (m === 'stop') void s.close().then(() => process.exit(0));
  });
  process.send!({ url: s.url, fetched: s.stats.fetched });
} else await main();

async function main() {
  const { values: a } = parseArgs({
    options: { viewers: { type: 'string', default: '32' }, segments: { type: 'string', default: '40' }, tokens: { type: 'string', default: '200' }, size: { type: 'string', default: 'small' }, 'skip-channel': { type: 'boolean', default: false }, 'skip-token': { type: 'boolean', default: false } },
  });
  const V = Number(a.viewers), K = Number(a.segments), T = Number(a.tokens);
  const out = await mkdtemp(join(process.cwd(), 'out', 'bench-seeder-'));
  try {
    const video = await packageContent({
      generateSeconds: K, segmentSeconds: 1, title: 'bench', pricePerSegment: 1, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: out,
      ...(a.size === 'large' && { generateSource: 'testsrc2=size=1280x720:rate=25,noise=alls=22:allf=t' }),
    });
    const segs = video.signed.manifest.segments;
    const host = await blobHost([video]);
    const child = spawn(process.execPath, ['--import', 'tsx', new URL(import.meta.url).pathname, '--child', join(out, 'seeder'), host.manifestSha(video), host.url], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const ask = <R>(cmd?: string) => new Promise<R>((res) => (child.once('message', (m) => res(m as R)), cmd && child.send(cmd)));
    const { url } = await ask<{ url: string; fetched: number }>();
    type S = { stats: Record<string, number>; cpu: NodeJS.CpuUsage; rss: number; peak: number };
    for (let i = 0; i < 300 && (await ask<S>('stats')).stats.fetched !== 1; i++) await new Promise((r) => setTimeout(r, 100));
    const wallet = await ViewerWallet.open(MINT);
    const segUrl = (i: number) => `${url}/${segs[i % segs.length]!.cipherSha256}`;

    async function run(name: string, jobs: ((lat: number[]) => Promise<void>)[]) {
      const before = await ask<S>('stats');
      const lat: number[] = [];
      const t0 = performance.now();
      await Promise.all(jobs.map((j) => j(lat)));
      const s = (performance.now() - t0) / 1000;
      const after = await ask<S>('stats');
      lat.sort((x, y) => x - y);
      const p = (q: number) => lat[Math.min(lat.length - 1, Math.floor(q * lat.length))]!.toFixed(0);
      const cpu = (after.cpu.user + after.cpu.system - before.cpu.user - before.cpu.system) / 1000;
      const mb = (after.stats.bytesServed! - before.stats.bytesServed!) / 1e6;
      const sold = after.stats.segmentsSold! - before.stats.segmentsSold!;
      console.log(`${name}: ${sold} sold in ${s.toFixed(1)} s = ${(sold / s).toFixed(0)}/s, ${(mb / s).toFixed(0)} MB/s (${(mb / sold).toFixed(2)} MB each); ms p50 ${p(0.5)} p90 ${p(0.9)} p99 ${p(0.99)}; failed ${failed}; seeder CPU ${(cpu / sold).toFixed(2)} ms each (${((cpu / 10) / s).toFixed(0)}% of a core), peak memory ${(after.peak / 2 ** 20).toFixed(0)} MB`);
    }
    let failed = 0;
    const get = async (i: number, headers: Record<string, string>, lat: number[]) => {
      const t = performance.now();
      const r = await fetch(segUrl(i), { headers });
      const n = (await r.arrayBuffer()).byteLength;
      lat.push(performance.now() - t);
      if (r.status !== 200 || n < 1000) if (++failed <= 3) console.log(`  failed: ${r.status} ${r.headers.get('X-Reason')}`);
    };

    if (!a['skip-channel']) {
      const offer = (await (await fetch(`${url}/channel/info`)).json()) as ChannelOffer;
      await wallet.topUp(V * (K + 8));
      const viewers: string[][] = [];
      for (let v = 0; v < V; v++) {
        const s = await SpilmanSender.create({ receiverPubkey: offer.receiver_pubkey, mint: offer.mint, unit: offer.unit, keyset: keysetInfoFromWallet(wallet.wallet, offer.keyset_id), capacity: K, expiry_timestamp: Math.floor(Date.now() / 1000) + 3600 });
        await s.acceptFunding(await wallet.sendToOutputs(s.state.params.funding_token_amount, s.fundingOutputData()));
        const r = await fetch(`${url}/channel/open`, { method: 'POST', body: JSON.stringify(s.openMessage()) });
        if (r.status !== 200) throw new Error(`open: ${r.status} ${await r.text()}`);
        const h: string[] = [];
        for (let i = 1; i <= K; i++) h.push(encodePaymentHeader(await s.pay(i)));
        viewers.push(h);
      }
      await Promise.all(viewers.map((h) => get(0, { 'X-PPK-Channel': h[0]! }, []))); // each channel's first payment is followed by a mint check: untimed
      await run(`channel, ${V} viewers`, viewers.map((h) => async (lat) => {
        for (let i = 1; i < K; i++) await get(i, { 'X-PPK-Channel': h[i]! }, lat);
      }));
    }
    if (!a['skip-token']) {
      failed = 0;
      await wallet.topUp(T * 4);
      const tokens: string[] = [];
      for (let i = 0; i < T; i++) tokens.push((await wallet.pay(1)).token);
      let next = 0;
      await run(`token, ${V} at once`, Array.from({ length: V }, () => async (lat) => {
        for (let i = next++; i < T; i = next++) await get(i, { 'X-Cashu': tokens[i]! }, lat);
      }));
    }
    child.send('stop');
    await new Promise((r) => child.once('exit', r));
    await host.close();
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}
