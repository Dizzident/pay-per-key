/**
 * Move a creator of the network started by `npm run tube:demo` to a new key
 * with its cold recovery key (GAPS D5; the NIP-D8 draft, see src/tube/identity.ts).
 *
 *   npm run tube:rotate -- --name "Ada Lattice" --recovery "<12 words>" [--as-of <unix seconds>]
 *
 * Without --recovery the words are read from the creator's recovery.json
 * (where creation left them, to be copied offline and deleted). Restart the
 * demo afterwards so the key server picks up the new lock key.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { RelayPool } from '../tube/nostr.ts';
import { listCreators, moveBegun, recoveryFile, rotateCreator, slugify } from '../tube/publish.ts';

const { values: a } = parseArgs({
  options: {
    root: { type: 'string', default: 'out/tube' },
    name: { type: 'string' },
    recovery: { type: 'string' },
    /** When the old key stops counting (default now); set it before a theft to void what the thief signed. */
    'as-of': { type: 'string' },
    message: { type: 'string', default: '' },
  },
});
if (!a.name) {
  console.error('usage: npm run tube:rotate -- --name "Creator Name" [--recovery "<12 words>"] [--as-of <unix seconds>] [--message "…"]');
  process.exit(1);
}
const network = JSON.parse(await readFile(join(a.root!, 'network.json'), 'utf8').catch(() => {
  console.error('No network found: start it first with npm run tube:demo');
  process.exit(1);
})) as { mint: string; mints?: string[]; relays: { url: string }[] };
const creator = (await listCreators(a.root!)).find((c) => c.slug === slugify(a.name!));
if (!creator) {
  console.error(`no creator named ${a.name} under ${a.root}`);
  process.exit(1);
}
const words = a.recovery ?? ((JSON.parse(await readFile(recoveryFile(a.root!, creator.slug), 'utf8').catch(() => '{}')) as { words?: string }).words);
if (!words && !(await moveBegun(a.root!, creator))) {
  console.error(`no recovery words given and none in ${recoveryFile(a.root!, creator.slug)}${creator.migration ? '' : ' (this creator was made before recovery keys existed: it has none)'}`);
  process.exit(1);
}
const pool = new RelayPool(network.relays.map((r) => r.url));
const r = await rotateCreator(a.root!, creator, words ?? '', { relays: pool, asOf: a['as-of'] ? Number(a['as-of']) : undefined, message: a.message, mints: network.mints ?? [network.mint], log: console.log });
pool.close();
console.log(`\n${creator.name} now signs with ${r.successor}. New recovery words (write them down, then delete ${recoveryFile(a.root!, creator.slug)}):\n  ${r.recoveryWords}`);
console.log('Restart the demo so the key server uses the new lock key; run entrustKeys again for videos with release agents.');
