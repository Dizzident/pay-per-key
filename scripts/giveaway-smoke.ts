/**
 * Does a give-away (src/web/give-away.ts) leave a real browser as the page
 * goes? The page bundles the app's own GiveAway and OHTTP client, makes one
 * channel's give-away ready (encapsulated for the relay, on another origin,
 * with no request to the relay before it: the CORS preflight is not cached),
 * then the tab is left: by navigating away, and by closing it. The key
 * server stand-in, behind its OHTTP gateway, must receive the close.
 *
 * Usage: tsx scripts/giveaway-smoke.ts [browserPath]
 */
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { attachOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH } from '../src/lib/ohttp.ts';

const exe = process.argv[2] ?? '/usr/bin/brave';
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
  forget: () => { gone = true; localStorage.setItem('forgotten', id); },
};
const ga = new GiveAway({ viewingChannels: () => (gone ? [] : [{ channelId: id, payer }]) } as never, inst.prepare);
await ga.arm();
addEventListener('pagehide', () => { (window as any).fired = ga.fire(); });
(window as any).armed = true;
`,
);
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: join(dir, 'app.js'), logLevel: 'warning' });
const bundle = await readFile(join(dir, 'app.js'));
const keys = { [`${targetUrl}${GATEWAY_PATH}`]: await gw.pins() };
let run = '';
const page = createServer((req, res) => {
  if (req.url === '/app.js') return void res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(bundle);
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><script>window.CFG=${JSON.stringify({ relay: relay.url, keys, target: targetUrl, run })}</script><script type="module" src="/app.js"></script>`);
});
const pageUrl = await listen(page);

const browser = await chromium.launch({ executablePath: exe, headless: true });
let failures = 0;
for (const how of ['navigate away', 'close the tab'] as const) {
  run = how;
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.goto(pageUrl);
  await p.waitForFunction(() => (window as unknown as { armed?: boolean }).armed, null, { timeout: 15_000 });
  const before = relay.stats().requests;
  if (how === 'navigate away') await p.goto('about:blank');
  else await p.close({ runBeforeUnload: false });
  const end = Date.now() + 5000;
  while (!closes.some((c) => c.includes(`"run":"${how}"`)) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  const ok = closes.some((c) => c.includes(`"run":"${how}"`));
  if (!ok) failures++;
  console.log(`${ok ? '✔' : '✖'} ${how}: the give-away ${ok ? 'reached the key server through the relay' : 'did not arrive'} (relay requests: ${relay.stats().requests - before})`);
  await ctx.close();
}
await browser.close();
await relay.close();
await new Promise((r) => page.close(r));
await new Promise((r) => target.close(r));
await rm(dir, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
