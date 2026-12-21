/**
 * How long NIP-13 proof of work takes, to choose difficulties (docs/TUBE.md, "Spam").
 *
 *   npx tsx scripts/pow-bench.ts [--browser /usr/bin/brave] [--seconds 3]
 *
 * Measures hashes per second for a typical comment and a "wanted" note: in
 * Node with nostr-tools' minePow and with src/lib/pow.ts, and (with
 * --browser) in a headless browser on one thread and on every core through
 * Web Workers, against a static test page built here (not the demo). Then
 * prints the expected time per event and the cost of a million events at each
 * difficulty. With --browser it also runs the app's own client
 * (src/web/tube/pow-client.ts, its worker and its main-thread fallback) on a
 * comment at the shipped difficulty, timing each and the longest stall of the
 * page's event loop while it mines.
 */
import { parseArgs } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir, cpus } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { generateSecretKey, getPublicKey, verifyEvent, finalizeEvent } from 'nostr-tools/pure';
import { minePow, getPow } from 'nostr-tools/nip13';
import { Miner } from '../src/lib/pow.ts';
import { bytesToHex } from '../src/lib/iso.ts';
import { KIND, POW } from '../src/tube/nostr.ts';

const { values: a } = parseArgs({ options: { browser: { type: 'string' }, seconds: { type: 'string', default: '3' } } });
const SECONDS = Number(a.seconds);
const sk = generateSecretKey();
const pubkey = getPublicKey(sk);
const comment = { pubkey, created_at: Math.floor(Date.now() / 1000), kind: 1111, content: 'Great video, thanks for making it. The part about the harbour at 2:10 was my favourite.', tags: [['A', `34235:${pubkey}:abc`, ''], ['K', '34235'], ['P', pubkey], ['a', `34235:${pubkey}:abc`, ''], ['e', 'f'.repeat(64), ''], ['k', '34235'], ['p', pubkey]] };
const want = { pubkey, created_at: comment.created_at, kind: 20065, content: '', tags: [['x', 'a'.repeat(64)], ['r', 'http://127.0.0.1:7101'], ['r', 'http://127.0.0.1:7102'], ['expiration', String(comment.created_at + 120)]] };

function rateOurs(ev: typeof comment) {
  const m = new Miner(ev, 256); // never succeeds: pure hashing rate
  const end = performance.now() + SECONDS * 1000;
  let n = 0;
  while (performance.now() < end) {
    m.run(4096);
    n += 4096;
  }
  return n / SECONDS;
}
function rateNostrTools(ev: typeof comment) {
  // minePow has no budget: time many runs at difficulty 12 and divide tries by time.
  let tries = 0;
  const t = performance.now();
  while (performance.now() - t < SECONDS * 1000) {
    const e = minePow({ ...ev, tags: ev.tags.map((x) => [...x]) }, 12, { keepCreatedAt: true });
    tries += Number(e.tags.at(-1)![1]);
  }
  return tries / ((performance.now() - t) / 1000);
}

// Correctness against the standard: a mined event verifies and has the work.
{
  const m = new Miner(comment, 12).run(1e7)!;
  const signed = finalizeEvent({ kind: m.kind, created_at: m.created_at, tags: m.tags, content: m.content }, sk);
  if (signed.id !== m.id || !verifyEvent(signed) || getPow(signed.id) < 12) throw new Error('miner output does not match NIP-01/NIP-13');
}

const rows: { where: string; event: string; rate: number }[] = [];
const clientRows: { how: string; rate: number; median: number; p90: number; worst: number }[] = [];
const POW_COMMENT = Number(process.env.CLIENT_BITS) || POW[KIND.comment]!;
const CLIENT_RUNS = 20;
for (const [name, ev] of [['comment', comment], ['wanted note', want]] as const) {
  rows.push({ where: 'Node, nostr-tools minePow', event: name, rate: rateNostrTools(ev) });
  rows.push({ where: 'Node, src/lib/pow.ts, 1 thread', event: name, rate: rateOurs(ev) });
}

if (a.browser) {
  const { chromium } = await import('playwright-core');
  const dir = await mkdtemp(join(tmpdir(), 'ppk-pow-bench-'));
  const root = fileURLToPath(new URL('../', import.meta.url));
  await writeFile(join(dir, 'bench.ts'), `
import { Miner } from '${root}src/lib/pow.ts';
const SECONDS = ${SECONDS};
const rate = (ev: any) => { const m = new Miner(ev, 256); const end = performance.now() + SECONDS * 1000; let n = 0; while (performance.now() < end) { m.run(4096); n += 4096; } return n / SECONDS; };
if (typeof window === 'undefined') {
  onmessage = (e: MessageEvent) => postMessage(rate(e.data));
} else {
  (window as any).single = (ev: any) => rate(ev);
  (window as any).multi = async (ev: any, n: number) => {
    const ws = Array.from({ length: n }, () => new Worker('./bench.js', { type: 'module' }));
    const rs = await Promise.all(ws.map((w) => new Promise<number>((r) => { w.onmessage = (e) => r(e.data); w.postMessage(ev); })));
    ws.forEach((w) => w.terminate());
    return rs.reduce((t, x) => t + x, 0);
  };
  (window as any).cores = navigator.hardwareConcurrency;
}
`);
  await build({ entryPoints: [join(dir, 'bench.ts')], bundle: true, format: 'esm', platform: 'browser', outfile: join(dir, 'bench.js'), logLevel: 'warning' });
  // The app's client, as tube/app.js loads it: pow-client.ts with pow-worker.js beside it.
  await writeFile(join(dir, 'client.ts'), `
import { mine } from '${root}src/web/tube/pow-client.ts';
(window as any).runClient = async (ev: any, d: number, n: number, noWorkers: boolean) => {
  if (noWorkers) (window as any).Worker = undefined;
  const out = [];
  for (let i = 0; i < n; i++) {
    let last = performance.now(), worst = 0, threads = 1;
    const tick = setInterval(() => { const t = performance.now(); worst = Math.max(worst, t - last); last = t; }, 4);
    const t0 = performance.now();
    const m = await mine({ ...ev, content: ev.content + i }, d, (p) => (threads = p.threads));
    const ms = performance.now() - t0;
    clearInterval(tick);
    worst = Math.max(worst, performance.now() - last);
    out.push({ ms, worst, threads, tries: m.tries });
  }
  return out;
};
`);
  await build({ entryPoints: [join(dir, 'client.ts')], bundle: true, format: 'esm', platform: 'browser', outfile: join(dir, 'client.js'), logLevel: 'warning' });
  await build({ entryPoints: [`${root}src/web/tube/pow-worker.ts`], bundle: true, format: 'esm', platform: 'browser', outfile: join(dir, 'pow-worker.js'), logLevel: 'warning' });
  await writeFile(join(dir, 'index.html'), '<!doctype html><script type="module" src="./bench.js"></script><script type="module" src="./client.js"></script>');
  const server = createServer(async (req, res) => {
    const f = req.url === '/' ? 'index.html' : req.url!.slice(1);
    res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
    res.end(await readFile(join(dir, f)).catch(() => ''));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ executablePath: a.browser, headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
  await page.waitForFunction(() => typeof (window as any).single === 'function');
  const cores = await page.evaluate(() => (window as any).cores as number);
  for (const [name, ev] of [['comment', comment], ['wanted note', want]] as const) {
    rows.push({ where: 'browser, 1 thread', event: name, rate: await page.evaluate((e) => (window as any).single(e), ev) });
    rows.push({ where: `browser, 4 workers`, event: name, rate: await page.evaluate((e) => (window as any).multi(e, 4), ev) });
    rows.push({ where: `browser, ${cores} workers`, event: name, rate: await page.evaluate(([e, n]) => (window as any).multi(e, n), [ev, cores] as const) });
  }
  for (const noWorkers of [false, true]) {
    const runs = (await page.evaluate(([e, d, n, nw]) => (window as any).runClient(e, d, n, nw), [comment, POW_COMMENT, CLIENT_RUNS, noWorkers] as const)) as { ms: number; worst: number; threads: number; tries: number }[];
    const ms = runs.map((r) => r.ms).sort((x, y) => x - y);
    const rate = runs.reduce((t, r) => t + r.tries * r.threads, 0) / runs.reduce((t, r) => t + r.ms / 1000, 0);
    clientRows.push({ rate, how: noWorkers ? 'main thread, sliced (fallback)' : `Web Workers (${runs[0]!.threads})`, median: ms[Math.floor(ms.length / 2)]!, p90: ms[Math.floor(ms.length * 0.9)]!, worst: Math.max(...runs.map((r) => r.worst)) });
  }
  await browser.close();
  server.close();
  await rm(dir, { recursive: true, force: true });
}

console.log(`machine: ${cpus()[0]?.model} (${cpus().length} threads), ${SECONDS} s per measurement\n`);
console.log('| where | event | hashes/s |');
console.log('|---|---|---|');
for (const r of rows) console.log(`| ${r.where} | ${r.event} | ${Math.round(r.rate).toLocaleString('en')} |`);

const base = rows.find((r) => r.where === 'browser, 1 thread' && r.event === 'comment')?.rate ?? rows.find((r) => r.where.includes('src/lib/pow.ts'))!.rate;
console.log(`\nExpected time per event at ${Math.round(base).toLocaleString('en')} hashes/s (one browser thread, a comment), and for a million events:`);
console.log('| difficulty | expected hashes | one event | a million events (one thread) |');
console.log('|---|---|---|---|');
for (const d of [8, 12, 14, 16, 17, 18, 19, 20, 21, 22, 24]) {
  const s = 2 ** d / base;
  const fmt = (x: number) => (x < 1 ? `${(x * 1000).toFixed(0)} ms` : x < 120 ? `${x.toFixed(1)} s` : x < 7200 ? `${(x / 60).toFixed(0)} min` : x < 172800 ? `${(x / 3600).toFixed(0)} h` : `${(x / 86400).toFixed(0)} days`);
  console.log(`| ${d} | ${(2 ** d).toLocaleString('en')} | ${fmt(s)} | ${fmt(s * 1e6)} |`);
}
if (clientRows.length) {
  console.log(`\nThe app's client mining a comment at ${POW_COMMENT} bits in the browser, ${CLIENT_RUNS} comments each (time varies a lot: the number of tries is random):`);
  console.log('| how | hashes/s (about) | median | 90th percentile | longest stall of the page while mining |');
  console.log('|---|---|---|---|---|');
  for (const r of clientRows) console.log(`| ${r.how} | ${Math.round(r.rate).toLocaleString('en')} | ${(r.median / 1000).toFixed(2)} s | ${(r.p90 / 1000).toFixed(2)} s | ${r.worst.toFixed(0)} ms |`);
}
void bytesToHex;
