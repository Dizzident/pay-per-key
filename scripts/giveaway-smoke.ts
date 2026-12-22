/**
 * Does a give-away (src/web/give-away.ts) leave a real browser as the page
 * goes? The page bundles the app's own GiveAway and OHTTP client, makes one
 * channel's give-away ready (encapsulated for the relay, on another origin,
 * with no request to the relay before it: the CORS preflight is not cached),
 * then the tab is left: by navigating away, and by closing it. The key
 * server stand-in, behind its OHTTP gateway, must receive the close.
 *
 * With --trials N --loss p it measures instead whether sending the
 * give-away twice helps: a proxy in front of the relay drops each request to
 * it with probability p (the connection is cut before it is forwarded), and
 * N tab closes each with one copy and with two count how many arrive.
 *
 * Usage: tsx scripts/giveaway-smoke.ts [browserPath] [--trials 40 --loss 0.2]
 */
import { createServer, request as httpRequest, type Server } from 'node:http';
import { parseArgs } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { attachOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH } from '../src/lib/ohttp.ts';

const { values: a, positionals } = parseArgs({ allowPositionals: true, options: { trials: { type: 'string' }, loss: { type: 'string', default: '0.2' } } });
const exe = positionals[0] ?? '/usr/bin/brave';
const trials = Number(a.trials ?? 0);
const loss = Number(a.loss);
const root = fileURLToPath(new URL('../', import.meta.url));
const listen = (s: Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`)));

// The key server stand-in: records what reaches it (only through its gateway).
const closes: string[] = [];
const target = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    if (req.method === 'POST' && /\/close$/.test(req.url ?? '')) closes.push(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  });
});
const targetUrl = await listen(target);
const gw = await attachOhttpGateway(target);
const relay = await startOhttpRelay({});
// In front of the relay: drops each POST with probability `loss` (measurement only).
let dropped = 0;
const lossy = createServer((req, res) => {
  if (req.method === 'POST' && Math.random() < loss) {
    dropped++;
    return void req.socket.destroy();
  }
  const up = httpRequest(`${relay.url}${req.url}`, { method: req.method, headers: req.headers }, (r) => (res.writeHead(r.statusCode ?? 502, r.headers), r.pipe(res)));
  up.on('error', () => res.destroy());
  req.pipe(up);
});
const lossyUrl = await listen(lossy);

// The page: the app's GiveAway and OHTTP client, with one channel to give.
const dir = await mkdtemp(join(tmpdir(), 'ppk-giveaway-'));
const entry = join(dir, 'entry.ts');
await writeFile(
  entry,
  `import { installOhttp } from ${JSON.stringify(`${root}src/lib/ohttp.ts`)};
import { GiveAway } from ${JSON.stringify(`${root}src/web/give-away.ts`)};
const cfg = (window as any).CFG;
const inst = installOhttp({ relay: cfg.relay, keys: cfg.keys, check: 'off', mode: 'require' });
const id = 'c'.repeat(64);
let gone = false;
const payer = {
  giveAwayRequest: () => [cfg.target + '/channel/' + id + '/close', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sig: 'test', final: { channel_id: id, balance: 16, signature: 'test' }, run: cfg.run }) }],
  giveUp: () => { gone = true; localStorage.setItem('forgotten', id); },
};
const ga = new GiveAway({ viewingChannels: () => (gone ? [] : [{ channelId: id, payer }]) } as never, inst.prepare, { copies: cfg.copies });
await ga.arm();
addEventListener('pagehide', () => { (window as any).fired = ga.fire(); });
(window as any).armed = true;
`,
);
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: join(dir, 'app.js'), logLevel: 'warning' });
const bundle = await readFile(join(dir, 'app.js'));
const keys = { [`${targetUrl}${GATEWAY_PATH}`]: await gw.pins() };
let run = '';
let copies = 2;
let relayFor = relay.url;
const page = createServer((req, res) => {
  if (req.url === '/app.js') return void res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(bundle);
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><script>window.CFG=${JSON.stringify({ relay: relayFor, keys, target: targetUrl, run, copies })}</script><script type="module" src="/app.js"></script>`);
});
const pageUrl = await listen(page);

const browser = await chromium.launch({ executablePath: exe, headless: true });
let failures = 0;
/** One tab: load, arm, leave; did the give-away arrive (within 5 s)? */
async function once(how: 'navigate away' | 'close the tab', tag: string) {
  run = tag;
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.goto(pageUrl);
  await p.waitForFunction(() => (window as unknown as { armed?: boolean }).armed, null, { timeout: 15_000 });
  if (how === 'navigate away') await p.goto('about:blank');
  else await p.close({ runBeforeUnload: false });
  const end = Date.now() + 5000;
  while (!closes.some((c) => c.includes(`"run":"${tag}"`)) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  await ctx.close();
  return closes.some((c) => c.includes(`"run":"${tag}"`));
}
if (!trials) {
  for (const how of ['navigate away', 'close the tab'] as const) {
    const before = relay.stats().requests;
    const ok = await once(how, how);
    if (!ok) failures++;
    console.log(`${ok ? '✔' : '✖'} ${how}: the give-away ${ok ? 'reached the key server through the relay' : 'did not arrive'} (relay requests: ${relay.stats().requests - before})`);
  }
} else {
  relayFor = lossyUrl;
  console.log(`${trials} tab closes each, every request to the relay dropped with probability ${loss}`);
  for (const n of [1, 2]) {
    copies = n;
    let arrived = 0;
    const d0 = dropped;
    for (let i = 0; i < trials; i++) if (await once('close the tab', `${n}-${i}`)) arrived++;
    console.log(`  ${n} cop${n === 1 ? 'y' : 'ies'}: ${arrived} of ${trials} arrived (${((100 * arrived) / trials).toFixed(0)}%), ${dropped - d0} requests dropped`);
  }
}
await browser.close();
await relay.close();
await new Promise((r) => lossy.close(r));
await new Promise((r) => page.close(r));
await new Promise((r) => target.close(r));
await rm(dir, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
