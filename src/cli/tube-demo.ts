/**
 * Runs a small, complete pay-per-key video network on this machine:
 *   two Nostr relays (one refuses to carry Rosa), two Blossom mirrors (one has
 *   taken Rosa's videos down), one key server per creator, and the web app.
 * Publishes the demo videos the first time. Needs the test mint running.
 */
import { rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { startKeyServer } from '../lib/keyserver.ts';
import { startSeeder } from '../lib/seeder.ts';
import { buildWeb } from '../web/build.ts';
import { startBlossom } from '../tube/blossom.ts';
import { DEMO } from '../tube/demo-content.ts';
import { RelayPool, pubkeyOf } from '../tube/nostr.ts';
import { creatorDir, listCreators, loadOrCreateCreator, publishProfile, publishVideo } from '../tube/publish.ts';
import { startRelay } from '../tube/relay.ts';

const { values: a } = parseArgs({
  options: {
    root: { type: 'string', default: 'out/tube' },
    mint: { type: 'string', default: 'http://127.0.0.1:3338' },
    port: { type: 'string', default: '8090' },
    fresh: { type: 'boolean', default: false },
  },
});
const root = a.root!;
const mint = a.mint!.replace(/\/$/, '');

if (!(await fetch(`${mint}/v1/info`).then((r) => r.ok, () => false))) {
  console.error(`No mint at ${mint}. Start the test mint first: npm run mint:start`);
  process.exit(1);
}
if (a.fresh) await rm(root, { recursive: true, force: true });
await mkdir(root, { recursive: true });

// Identities first: the censoring relay and mirror need to know whom to refuse.
const creators = [];
for (const d of DEMO) creators.push({ demo: d, ...(await loadOrCreateCreator(root, d.name, d.about)) });
const censored = creators.filter((c) => c.demo.censored).map((c) => pubkeyOf(c.creator.nostrSk));

const say = (m: string) => console.log(m);
const relayA = await startRelay({ name: 'Relay A', port: 7001, dataFile: join(root, 'relay-a.jsonl'), log: say });
const relayB = await startRelay({ name: 'Relay B', port: 7002, dataFile: join(root, 'relay-b.jsonl'), blockedAuthors: censored, log: say });
const mirrorA = await startBlossom({ name: 'Mirror A', port: 7101, dir: join(root, 'mirror-a'), takenDown: censored, log: say });
const mirrorB = await startBlossom({ name: 'Mirror B', port: 7102, dir: join(root, 'mirror-b'), log: say });
const network = {
  mint,
  relays: [
    { url: relayA.url, name: 'Relay A', note: 'carries everyone' },
    { url: relayB.url, name: 'Relay B', note: 'refuses to carry Rosa Quill' },
  ],
  mirrors: [
    { url: mirrorA.url, name: 'Mirror A', note: "took Rosa Quill's videos down (HTTP 451)" },
    { url: mirrorB.url, name: 'Mirror B', note: 'serves everything' },
  ],
};
await writeFile(join(root, 'network.json'), JSON.stringify(network, null, 2));

// One key server per creator: each creator runs (or rents) their own.
const running = new Map<string, Awaited<ReturnType<typeof startKeyServer>>>();
async function startKeyServers() {
  for (const c of await listCreators(root)) {
    if (running.has(c.slug)) continue;
    try {
      const ks = await startKeyServer({
        outDir: creatorDir(root, c.slug),
        mintUrl: mint,
        port: c.keyServerPort,
        earningsFile: join(creatorDir(root, c.slug), 'earnings.jsonl'),
        locked: { privkey: c.lockSk, flushMs: 15_000 },
        log: (m) => console.log(`[${c.name}'s key server] ${m}`),
      });
      running.set(c.slug, ks);
      console.log(`${c.name}'s key server: ${ks.url}`);
    } catch (e) {
      console.error(`could not start ${c.name}'s key server: ${(e as Error).message}`);
    }
  }
}
await startKeyServers();
setInterval(() => void startKeyServers(), 5000).unref();

// Publish the demo videos once.
const marker = join(root, 'demo-published.json');
if (!(await readFile(marker).then(() => true, () => false))) {
  console.log('\nPublishing the demo videos (first run only)…');
  const pool = new RelayPool(network.relays.map((r) => r.url));
  const blossoms = network.mirrors.map((m) => m.url);
  for (const { creator, demo } of creators) {
    await publishProfile(creator, pool, blossoms, say);
    for (const v of demo.videos)
      await publishVideo(creator, {
        generate: { source: v.source, seconds: v.seconds, tone: v.tone },
        title: v.title,
        summary: v.summary,
        hashtags: v.hashtags,
        pricePerSegment: demo.price,
        mint,
        blossoms,
        relays: pool,
        root,
        log: say,
      });
  }
  pool.close();
  await writeFile(marker, JSON.stringify({ at: new Date().toISOString() }));
}

// The app is static files with no backend: it could be served from anywhere, or opened from disk.
const { tube } = await buildWeb();
await writeFile(join(tube, 'config.json'), JSON.stringify(network, null, 2));
const app = await startSeeder({ port: Number(a.port), roots: { '/': tube } });

console.log(`
Network up:
  relays   ${network.relays.map((r) => `${r.url} (${r.name}: ${r.note})`).join('\n           ')}
  mirrors  ${network.mirrors.map((m) => `${m.url} (${m.name}: ${m.note})`).join('\n           ')}
  mint     ${mint}

Open the app: ${app.url}/
Publish your own video: npm run tube:publish -- --name "Your Name" --input video.mp4 --title "…"
`);
const shutdown = async () => {
  for (const ks of running.values()) await ks.close();
  await Promise.all([relayA.close(), relayB.close(), mirrorA.close(), mirrorB.close(), app.close()]);
  process.exit(0);
};
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void shutdown());
