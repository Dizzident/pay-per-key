/**
 * Does the real app's "For you" page ask relays the same thing whoever the
 * viewer is? Serves the built tube/ app with its own config and relay (not
 * the demo), opens #/foryou in a headless browser as two viewers with
 * different histories, subscriptions and followed lists, records every
 * WebSocket frame sent to the relay, and compares them.
 *
 *   npm run build:web && npx tsx scripts/discovery-privacy-check.ts [--browser /usr/bin/brave]
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { generateSecretKey } from 'nostr-tools/pure';
import { chromium } from 'playwright-core';
import { bytesToHex } from '../src/lib/iso.ts';
import { KIND, POW, RelayPool, now, parseVideo, pubkeyOf, sign, signWithPow, videoEvent, type VideoInfo } from '../src/tube/nostr.ts';
import { curationTemplate } from '../src/tube/curation.ts';
import { startRelay } from '../src/tube/relay.ts';

const { values: a, positionals } = parseArgs({ options: { browser: { type: 'string', default: '/usr/bin/brave' } }, allowPositionals: true });
if (positionals[0]) a.browser = positionals[0]; // like the other smokes: <browser> as the first argument
const root = fileURLToPath(new URL('../tube/', import.meta.url));
const newSk = () => bytesToHex(generateSecretKey());

const relay = await startRelay({ name: 'check relay' });
const pool = new RelayPool([relay.url]);
const vs: VideoInfo[] = [];
for (const [i, tag] of ['math', 'gaming', 'calm'].entries()) {
  const sk = newSk();
  await pool.publish(sign({ kind: KIND.profile, content: JSON.stringify({ name: `Creator ${i}` }), tags: [] }, sk));
  for (let j = 0; j < 3; j++) {
    const t = now() - (i * 3 + j) * 3600;
    const ev = sign({ ...videoEvent({ contentId: `v${i}${j}`, title: `Video ${i}.${j}`, summary: '', hashtags: [tag], duration: 20, manifestSha256: bytesToHex(generateSecretKey()), manifestUrls: ['http://127.0.0.1:1/x.json'], thumbnailUrls: [], dim: '640x360', price: { amount: 1, unit: 'sat', perSeconds: 4 }, keyServer: 'http://127.0.0.1:1', mint: 'http://127.0.0.1:1', publishedAt: t }), created_at: t }, sk);
    await pool.publish(ev);
    vs.push(parseVideo(ev)!);
  }
}
const curatorSk = newSk();
const listEv = signWithPow(curationTemplate({ d: 'picks', title: 'Picks', videos: [vs[1]!.address, vs[5]!.address] }), curatorSk, POW[KIND.videoCuration]!);
await pool.publish(listEv);
const listAddress = `${KIND.videoCuration}:${pubkeyOf(curatorSk)}:picks`;

const config = { mint: 'http://127.0.0.1:1', relays: [{ url: relay.url, name: 'check relay', note: '' }], mirrors: [], site: { name: 'Check', tagline: '', accent: '#888', pubkey: '0'.repeat(64), topics: {}, creators: { mode: 'open' } } };
const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const server = createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  if (path === '/config.json') return void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(config));
  const file = join(root, path === '/' ? 'index.html' : path.slice(1));
  const body = await readFile(file).catch(() => undefined);
  if (!body) return void res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(body);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;

const browser = await chromium.launch({ executablePath: a.browser, headless: true });
async function visit(storage: Record<string, string>, route = '#/foryou') {
  const context = await browser.newContext();
  await context.addInitScript((s: Record<string, string>) => {
    if (!sessionStorage.getItem('seeded')) {
      for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v);
      sessionStorage.setItem('seeded', '1');
    }
  }, storage);
  const page = await context.newPage();
  const frames: string[] = [];
  page.on('websocket', (ws) => ws.on('framesent', (f) => frames.push(String(f.payload))));
  await page.goto(`${base}${route}`);
  await page.waitForSelector('main h1', { timeout: 20_000 });
  await page.waitForTimeout(1500);
  const titles = await page.$$eval('.grid .title', (els) => els.map((e) => e.textContent));
  await context.close();
  // Requests without their subscription ids (a per-page counter).
  const reqs = frames.map((f) => JSON.parse(f) as unknown[]).filter((m) => m[0] === 'REQ').map((m) => JSON.stringify(m.slice(2)));
  return { reqs, titles, frames };
}

const watched = vs[4]!;
const alice = await visit({
  'tube:history:on': '1',
  'tube:history': JSON.stringify([{ address: watched.address, author: watched.pubkey, tags: watched.hashtags, at: now() - 60 }]),
  'tube:subs': JSON.stringify([vs[7]!.pubkey]),
  'tube:curators': JSON.stringify([listAddress]),
});
const bob = await visit({});
let failed = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failed++;
};
expect(alice.reqs.length > 0, `the page asked the relay ${alice.reqs.length} times`);
expect(JSON.stringify(alice.reqs) === JSON.stringify(bob.reqs), 'a viewer with a history, a subscription and a followed list sent exactly the requests a new viewer sent');
const wire = alice.frames.join('\n');
expect(![watched.address, watched.event.id, watched.manifestSha256].some((s) => wire.includes(s)), 'no frame names the watched video');
expect(!wire.includes(listAddress) && !wire.includes(`"picks"`), 'no frame names the followed list');
expect(JSON.stringify(alice.titles) !== JSON.stringify(bob.titles), `the pages differ (ranked in the browser): ${alice.titles.slice(0, 3).join(', ')} vs ${bob.titles.slice(0, 3).join(', ')}`);
expect(!alice.titles.includes(watched.title), 'the watched video is not recommended again');
// Search: on this device unless the viewer chooses relays.
const query = 'gaming zzsecretword';
const searched = await visit({}, `#/search/${encodeURIComponent('#gaming')}`);
expect(searched.titles.length === 3, `local search found ${searched.titles.length} videos for "#gaming"`);
expect(!searched.frames.some((f) => f.includes('"search"') || f.includes('"gaming"')), 'and sent no query to the relay');
const secret = await visit({}, `#/search/${encodeURIComponent(query)}`);
expect(!secret.frames.some((f) => f.includes('zzsecretword')), 'a query with no local match is not sent either');
const opted = await visit({ 'tube:search-relays': '1' }, `#/search/${encodeURIComponent(query)}`);
expect(opted.frames.some((f) => f.includes('zzsecretword') && f.includes('"search"')), 'with "send searches to relays" on, the relay gets the NIP-50 query');
console.log('\nrequests (both viewers):');
for (const r of alice.reqs) console.log(`  ${r.length > 200 ? `${r.slice(0, 200)}…` : r}`);

await browser.close();
server.close();
pool.close();
await relay.close();
process.exit(failed ? 1 : 0);
