/**
 * Sign the creators' records again whose pinned OHTTP gateway keys are out of date (docs/TUBE.md, "Rotation"). Gateways
 * change their keys by themselves, and viewers use only the pinned ones, for 90 days at most: `npm run tube:demo` does
 * this once a day while it runs; whoever runs their servers otherwise runs this as often.
 *
 *   npm run tube:pins -- --root out/tube
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { RelayPool } from '../tube/nostr.ts';
import { listCreators, refreshOhttpPins } from '../tube/publish.ts';

const { values: a } = parseArgs({ options: { root: { type: 'string', default: 'out/tube' } } });
const network = JSON.parse(await readFile(join(a.root!, 'network.json'), 'utf8')) as { relays: { url: string }[] };
const pool = new RelayPool(network.relays.map((r) => r.url));
for (const c of await listCreators(a.root!)) console.log(`${c.name}: ${await refreshOhttpPins(a.root!, c, pool, console.log)} record(s) signed again`);
pool.close();
