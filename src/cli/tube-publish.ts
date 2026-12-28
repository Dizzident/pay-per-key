/** Publish a video to the network started by `npm run tube:demo`, as any creator. */
import { chatOf } from '../tube/chat.ts';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { RelayPool, pubkeyOf } from '../tube/nostr.ts';
import { loadOrCreateCreator, moveUnderWay, publishProfile, publishVideo } from '../tube/publish.ts';

const { values: a } = parseArgs({
  options: {
    root: { type: 'string', default: 'out/tube' },
    name: { type: 'string' },
    about: { type: 'string', default: '' },
    input: { type: 'string' },
    generate: { type: 'string', default: '20' },
    title: { type: 'string' },
    summary: { type: 'string', default: '' },
    tags: { type: 'string', default: '' },
    price: { type: 'string', default: '1' },
    /** The least that starting it costs, in sat (0: no minimum). */
    'min-buy': { type: 'string', default: '0' },
    /** Lower-quality renditions for adaptive bitrate, as heights: e.g. 240,144 (same keys: quality changes never cost twice). */
    renditions: { type: 'string', default: '' },
    /** Most a referring site may take, in percent of each payment (0: none). */
    commission: { type: 'string', default: '0' },
    /** A chat beside it: yes, or a file that says which tiers (docs/CHAT.md). */
    chat: { type: 'string' },
    /** Only these sites (comma-separated pubkeys, or demo site ids) may take it. */
    'commission-sites': { type: 'string', default: '' },
    /** Announce only the manifest form, not the plain HLS one other NIP-71 apps can play (docs/TUBE.md, "Other apps"). */
    'no-hls': { type: 'boolean', default: false },
  },
});
if (!a.name || !a.title) {
  console.error('usage: npm run tube:publish -- --name "Creator Name" --title "Video title" [--input file.mp4 | --generate seconds] [--summary …] [--tags a,b] [--price sat-per-segment] [--min-buy sat] [--commission max-percent [--commission-sites gamehub,…]] [--chat yes|file.json] [--no-hls]');
  process.exit(1);
}
const network = JSON.parse(await readFile(join(a.root!, 'network.json'), 'utf8').catch(() => {
  console.error('No network found: start it first with npm run tube:demo');
  process.exit(1);
})) as { mint: string; relays: { url: string }[]; mirrors: { url: string }[]; sites?: { id: string; pubkey: string }[] };
const commissionSites = a['commission-sites']!
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean)
  .map((x) => network.sites?.find((s) => s.id === x)?.pubkey ?? x);

const { creator, created } = await loadOrCreateCreator(a.root!, a.name, a.about);
const unfinished = await moveUnderWay(a.root!, creator);
if (unfinished) {
  console.error(unfinished);
  process.exit(1);
}
if (created) console.log(`new creator ${creator.name} (npub hex ${pubkeyOf(creator.nostrSk)}); key server port ${creator.keyServerPort}`);
const pool = new RelayPool(network.relays.map((r) => r.url));
const blossoms = network.mirrors.map((m) => m.url);
await publishProfile(creator, pool, blossoms, console.log);
const r = await publishVideo(creator, {
  input: a.input,
  generate: a.input ? undefined : { source: 'testsrc2=size=640x360:rate=25', seconds: Number(a.generate), tone: 440 },
  title: a.title,
  summary: a.summary!,
  hashtags: a.tags!.split(',').map((t) => t.trim()).filter(Boolean),
  pricePerSegment: Number(a.price),
  minBuy: Number(a['min-buy']),
  renditions: a.renditions!.split(',').filter(Boolean).map((h) => ({ height: Number(h), videoKbps: Math.max(60, Math.round(Number(h) * 1.2)) })),
  commission: Number(a.commission) > 0 ? { max: Number(a.commission), sites: commissionSites } : undefined,
  mint: network.mint,
  blossoms,
  chat: await chatOf(a.chat),
  hls: !a['no-hls'],
  relays: pool,
  root: a.root!,
  log: console.log,
});
pool.close();
console.log(`published ${r.address}`);
if (created) console.log('The running demo starts this creator\'s key server within 5 seconds.');
