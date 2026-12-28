/** Go live on the network started by `npm run tube:demo`, as any creator (docs/LIVE.md). Ctrl-C ends the stream. */
import { chatOf } from '../tube/chat.ts';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { RelayPool, pubkeyOf } from '../tube/nostr.ts';
import { loadOrCreateCreator, moveUnderWay, publishProfile } from '../tube/publish.ts';
import { endOnSignals, goLive } from '../tube/live.ts';

const { values: a } = parseArgs({
  options: {
    root: { type: 'string', default: 'out/tube' },
    name: { type: 'string' },
    about: { type: 'string', default: '' },
    input: { type: 'string' },
    /** Seconds of generated test pattern; 0: until Ctrl-C. */
    generate: { type: 'string', default: '0' },
    title: { type: 'string' },
    summary: { type: 'string', default: '' },
    tags: { type: 'string', default: '' },
    price: { type: 'string', default: '1' },
    /** The least that starting it costs, in sat (0: no minimum). */
    'min-buy': { type: 'string', default: '0' },
    segment: { type: 'string', default: '4' },
    commission: { type: 'string', default: '0' },
    /** A chat beside it: yes, or a file that says which tiers (docs/CHAT.md). */
    chat: { type: 'string' },
  },
});
if (!a.name || !a.title) {
  console.error('usage: npm run tube:live -- --name "Creator Name" --title "Stream title" [--input file.mp4 | --generate seconds (0: until Ctrl-C)] [--summary …] [--tags a,b] [--price sat-per-segment] [--min-buy sat] [--segment seconds] [--commission percent] [--chat yes|file.json]');
  process.exit(1);
}
const network = JSON.parse(await readFile(join(a.root!, 'network.json'), 'utf8').catch(() => {
  console.error('No network found: start it first with npm run tube:demo');
  process.exit(1);
})) as { mint: string; relays: { url: string }[]; mirrors: { url: string }[] };

const { creator, created } = await loadOrCreateCreator(a.root!, a.name, a.about);
const unfinished = await moveUnderWay(a.root!, creator);
if (unfinished) {
  console.error(unfinished);
  process.exit(1);
}
if (created) {
  console.log(`new creator ${creator.name} (npub hex ${pubkeyOf(creator.nostrSk)}); key server port ${creator.keyServerPort}`);
  console.log('The running demo starts this creator\'s key server within 5 seconds.');
}
const pool = new RelayPool(network.relays.map((r) => r.url));
const blossoms = network.mirrors.map((m) => m.url);
await publishProfile(creator, pool, blossoms, console.log);
const seconds = Number(a.generate);
const live = await goLive(creator, {
  input: a.input,
  generate: a.input ? undefined : { source: 'testsrc2=size=640x360:rate=25', seconds: seconds > 0 ? seconds : undefined, tone: 440 },
  title: a.title,
  summary: a.summary!,
  hashtags: a.tags!.split(',').map((t) => t.trim()).filter(Boolean),
  pricePerSegment: Number(a.price),
  minBuy: Number(a['min-buy']),
  segmentSeconds: Number(a.segment),
  commission: Number(a.commission) > 0 ? { max: Number(a.commission) } : undefined,
  mint: network.mint,
  chat: await chatOf(a.chat),
  blossoms,
  relays: pool,
  root: a.root!,
  log: console.log,
});
endOnSignals(() => live.stop());
await live.announced;
console.log(`live ${live.address}`);
console.log(
  'While live, this machine holds your signing key (each segment is signed as it is made), and your key server is online and sells each key as it is made. ' +
    'Viewers who leave by closing the tab leave what is left in their channel to you. See docs/LIVE.md. Ctrl-C ends the stream.',
);
const { segments } = await live.done;
pool.close();
console.log(`ended ${live.address} after ${segments} segments`);
