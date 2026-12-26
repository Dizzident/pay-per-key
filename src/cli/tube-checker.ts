/**
 * Run a backup checker (docs/BACKUPS.md, "Checkers") against the network of
 * `npm run tube:demo`: while a creator is away it checks the hosts of their
 * backup and hands them pay that only they can spend. It asks only storage
 * hosts that announce themselves on the relays.
 *
 *   npm run tube:checker -- --name "Checker A" --port 7411
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { hostIs } from '../tube/backup.ts';
import { startChecker } from '../tube/checker.ts';
import { KIND, RelayPool, parseStorageOffer } from '../tube/nostr.ts';

const { values: a } = parseArgs({ options: { root: { type: 'string', default: 'out/tube' }, name: { type: 'string', default: 'Checker' }, port: { type: 'string', default: '7411' } } });
const network = JSON.parse(await readFile(join(a.root!, 'network.json'), 'utf8')) as { relays: { url: string }[] };
const pool = new RelayPool(network.relays.map((r) => r.url));
/** Hosts once seen stay known: a relay that is down must not stop the checks. */
const known = new Set<string>();
let asked = 0;
const allow = async (url: string) => {
  if (!known.has(url) && Date.now() - asked > 10_000) {
    asked = Date.now();
    for (const ev of (await pool.query([{ kinds: [KIND.storageOffer] }])).events) {
      const o = parseStorageOffer(ev);
      // (Anyone may announce any address: only one whose host says the offer is its own is asked for more.)
      if (o?.url === url && (await hostIs(o.url, o.host))) known.add(url);
    }
  }
  return known.has(url);
};
const c = await startChecker({ name: a.name!, dir: join(a.root!, 'checkers', a.name!.toLowerCase().replace(/[^a-z0-9]+/g, '-')), port: Number(a.port), allow, log: console.log });
console.log(`${a.name}: ${c.url}; Ctrl-C to stop`);
