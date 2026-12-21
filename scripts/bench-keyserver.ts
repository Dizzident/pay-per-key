/**
 * Key-server load test: how many keys per second one key server sells over
 * payment channels, and with what latency, under real HTTP and the real
 * channel code. The key server runs in its own process (so the load
 * generator's CPU doesn't count against it); viewers fund real channels at the
 * local test mint, sign all their payments in advance, then buy keys as fast
 * as the server answers.
 *
 * Usage:
 *   tsx scripts/bench-keyserver.ts [--viewers 100] [--keys 120] [--conc 64]
 *     [--state disk|tmpfs|memory] [--prof]
 *
 * --state: where the key server's SQLite state lives (disk = the repo's
 * filesystem; tmpfs = /dev/shm; memory = no durability at all).
 * --prof writes a V8 CPU profile of the key server to the scratch dir.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { encodePaymentHeader, type ChannelOffer } from '../src/lib/channel-wire.ts';
import { SpilmanSender, keysetInfoFromWallet } from '../src/lib/spilman/index.ts';
import { StateDb } from '../src/lib/state-db.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';

// ---------------------------------------------------------------- child: the key server
if (process.argv[2] === '--child') {
  const [, , , outDir, stateFile, sk, closeMargin] = process.argv;
  // Count the key server's requests to the mint, by path.
  const mintCalls = new Map<string, number>();
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input instanceof Request ? input.url : input);
    if (u.startsWith(MINT)) {
      const k = `${init?.method ?? 'GET'} ${new URL(u).pathname.replace(/[0-9a-f-]{16,}/g, ':id')}`;
      mintCalls.set(k, (mintCalls.get(k) ?? 0) + 1);
    }
    return realFetch(input, init);
  }) as typeof fetch;
  const ks = await startKeyServer({
    outDir: outDir!, mintUrl: MINT, stateFile, port: 0, log: () => {},
    channels: { privkey: sk!, minLifetime: 1, ...(closeMargin ? { closeMarginSec: Number(closeMargin), checkMs: 3_600_000 } : {}) },
  });
  process.send!({ url: ks.url });
  process.on('message', async (m: { cmd: string }) => {
    if (m.cmd === 'check') {
      await ks.checkChannelOutputs();
      process.send!({ done: true });
    }
    if (m.cmd === 'closeall') {
      // As at expiry: close every channel (with its pre-close check).
      const r = ks as unknown as { closeExpiringChannels: () => Promise<unknown> };
      await r.closeExpiringChannels();
      process.send!({ done: true });
    }
    if (m.cmd === 'stats') process.send!({ mint: Object.fromEntries(mintCalls), stats: { ...ks.stats }, db: { ...StateDb.counters }, mem: process.memoryUsage().rss, cpu: process.cpuUsage() });
    if (m.cmd === 'stop') {
      await ks.close();
      process.exit(0);
    }
  });
} else {
  await main();
}

async function main() {
  const { values: a } = parseArgs({
    options: {
      viewers: { type: 'string', default: '100' },
      keys: { type: 'string', default: '120' },
      conc: { type: 'string', default: '64' },
      state: { type: 'string', default: 'disk' },
      prof: { type: 'boolean', default: false },
      scratch: { type: 'string', default: tmpdir() },
    },
  });
  const V = Number(a.viewers), K = Number(a.keys), CONC = Number(a.conc);

  const out = await mkdtemp(join(process.cwd(), 'out', 'bench-'));
  const pkg = await packageContent({
    generateSeconds: K, segmentSeconds: 1, title: 'bench', pricePerSegment: 1, unit: 'sat',
    keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: out,
  });
  const nSeg = pkg.signed.manifest.segments.length;
  if (nSeg < K) throw new Error(`only ${nSeg} segments`);
  const stateFile =
    a.state === 'memory' ? ':memory:' : a.state === 'tmpfs' ? join(await mkdtemp('/dev/shm/ppk-bench-'), 'state.db') : join(out, 'private', 'state.db');
  const creator = newSecpKey();

  const startChild = (closeMargin?: number) => {
    const nodeArgs = ['--import', 'tsx', ...(a.prof ? ['--cpu-prof', `--cpu-prof-dir=${a.scratch}`] : []), new URL(import.meta.url).pathname, '--child', out, stateFile, creator.sk, ...(closeMargin ? [String(closeMargin)] : [])];
    const c = spawn(process.execPath, nodeArgs, { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const ask = <T>(cmd?: string) =>
      new Promise<T>((res) => {
        c.once('message', (m) => res(m as T));
        if (cmd) c.send({ cmd });
      });
    return { c, ask };
  };
  const { c: child, ask } = startChild();
  const { url } = await ask<{ url: string }>();
  type Mint = Record<string, number>;
  const mintAt = async () => (await ask<{ mint: Mint }>('stats')).mint;
  const diff = (a: Mint, b: Mint) => Object.fromEntries(Object.keys(b).map((k) => [k, (b[k] ?? 0) - (a[k] ?? 0)]).filter(([, n]) => n));
  const perChannel = (m: Mint) => Object.entries(m).map(([k, n]) => `${k} ${(n / V).toFixed(2)}`).join(', ') || 'none';
  const mintStart = await mintAt();

  // ---------------------------------------------------------------- setup: V channels, all payments signed ahead
  const offer = (await (await fetch(`${url}/channel/info`)).json()) as ChannelOffer;
  const wallet = await ViewerWallet.open(MINT);
  const t0 = performance.now();
  await wallet.topUp(V * (K + 8));
  const viewers: { headers: string[] }[] = [];
  for (let v = 0; v < V; v++) {
    const s = await SpilmanSender.create({
      receiverPubkey: offer.receiver_pubkey, mint: offer.mint, unit: offer.unit, keyset: keysetInfoFromWallet(wallet.wallet, offer.keyset_id),
      capacity: K, expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
    });
    await s.acceptFunding(await wallet.sendToOutputs(s.state.params.funding_token_amount, s.fundingOutputData()));
    const r = await fetch(`${url}/channel/open`, { method: 'POST', body: JSON.stringify(s.openMessage()) });
    if (r.status !== 200) throw new Error(`open: ${r.status} ${await r.text()}`);
    const headers: string[] = [];
    for (let i = 1; i <= K; i++) headers.push(encodePaymentHeader(await s.pay(i)));
    viewers.push({ headers });
  }
  // Each viewer's first payment triggers a mint check (blocked-close detection): do those first, untimed.
  await Promise.all(viewers.map((v, n) => fetch(`${url}/content/${pkg.contentId}/key/0`, { headers: { 'X-PPK-Channel': v.headers[0]! } }).then(async (r) => {
    if (r.status !== 200) throw new Error(`viewer ${n} first key: ${r.status} ${await r.text()}`);
  })));
  console.log(`setup: ${V} channels funded and opened, ${V * K} payments signed (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
  const mintAfterOpen = await mintAt();
  console.log(`  key server -> mint per channel, opening and first key: ${perChannel(diff(mintStart, mintAfterOpen))}`);

  // ---------------------------------------------------------------- the run: keys 1..K-1 per viewer, CONC in flight
  // Like the real payer (ChannelPayer.serial), each viewer has one request in flight at a time:
  // worker w plays viewers w, w+CONC, ... key by key.
  const lat: number[] = [];
  let failed = 0;
  const s0 = await ask<{ cpu: NodeJS.CpuUsage; db: typeof StateDb.counters }>('stats');
  const cpu0 = s0.cpu;
  const start = performance.now();
  async function worker(w: number) {
    for (let i = 1; i < K; i++)
      for (let v = w; v < V; v += CONC) {
        const t = performance.now();
        const r = await fetch(`${url}/content/${pkg.contentId}/key/${i}`, { headers: { 'X-PPK-Channel': viewers[v]!.headers[i]! } });
        const body = await r.arrayBuffer();
        lat.push(performance.now() - t);
        if (r.status !== 200) {
          failed++;
          if (failed <= 5) console.log(`  failed: viewer ${v} key ${i}: ${r.status} ${new TextDecoder().decode(body).slice(0, 200)}`);
        }
      }
  }
  await Promise.all(Array.from({ length: Math.min(CONC, V) }, (_, w) => worker(w)));
  const secs = (performance.now() - start) / 1000;
  const { stats, mem, cpu, db } = await ask<{ stats: Record<string, number>; mem: number; cpu: NodeJS.CpuUsage; db: typeof StateDb.counters }>('stats');
  lat.sort((x, y) => x - y);
  const pct = (p: number) => lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))]!.toFixed(2);
  const cpuMs = (cpu.user - cpu0.user + cpu.system - cpu0.system) / 1000;
  console.log(
    `state=${a.state} viewers=${V} conc=${CONC}: ${lat.length} keys in ${secs.toFixed(2)} s = ${(lat.length / secs).toFixed(0)} keys/s; ` +
      `latency ms p50 ${pct(50)} p90 ${pct(90)} p99 ${pct(99)} max ${pct(100)}; failed ${failed}; ` +
      `server CPU ${(cpuMs / lat.length).toFixed(3)} ms/key (${((cpuMs / 1000 / secs) * 100).toFixed(0)}% of a core); RSS ${(mem / 2 ** 20).toFixed(0)} MB; keysSold ${stats.keysSold}; ` +
      `db commits ${((db.commits - s0.db.commits) / lat.length).toFixed(2)}/key, ${((db.writeMs - s0.db.writeMs) / lat.length).toFixed(3)} ms/key writing`,
  );
  const mintAfterRun = await mintAt();
  console.log(`  key server -> mint per channel, ${K - 1} more keys: ${perChannel(diff(mintAfterOpen, mintAfterRun))}`);
  await ask('check');
  const mintAfterCheck = await mintAt();
  console.log(`  key server -> mint per channel, one periodic blocked-close check (every 60 s while paid): ${perChannel(diff(mintAfterRun, mintAfterCheck))}`);
  child.send({ cmd: 'stop' });
  await new Promise((r) => child.once('exit', r));
  if (a.state !== 'memory') {
    // Restart on the same state with a huge close margin: it closes every channel, as at expiry.
    const second = startChild(10 * 86_400);
    await second.ask();
    await second.ask('closeall');
    const m = (await second.ask<{ mint: Mint }>('stats')).mint;
    console.log(`  key server -> mint per channel, restart and close: ${perChannel(m)}`);
    second.c.send({ cmd: 'stop' });
    await new Promise((r) => second.c.once('exit', r));
  }
  await rm(out, { recursive: true, force: true });
  if (a.state === 'tmpfs') await rm(join(stateFile, '..'), { recursive: true, force: true });
}
