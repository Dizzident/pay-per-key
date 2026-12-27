/**
 * Run a backup checker (docs/BACKUPS.md, "Checkers") against the network of
 * `npm run tube:demo`: while a creator is away it checks the hosts of their
 * backup and hands them pay that only they can spend. It asks only storage
 * hosts that announce themselves on the relays.
 *
 *   npm run tube:checker -- --name "Checker A" --port 7411
 */
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { readRecord } from '../lib/file-store.ts';
import { writeWhole } from '../lib/write-whole.ts';
import { hostIs } from '../tube/backup.ts';
import { startChecker } from '../tube/checker.ts';
import { KIND, RelayPool, parseStorageOffer } from '../tube/nostr.ts';

const { values: a } = parseArgs({ options: { root: { type: 'string', default: 'out/tube' }, name: { type: 'string', default: 'Checker' }, port: { type: 'string', default: '7411' } } });
const network = JSON.parse(await readFile(join(a.root!, 'network.json'), 'utf8')) as { relays: { url: string }[] };
const pool = new RelayPool(network.relays.map((r) => r.url));
const dir = join(a.root!, 'checkers', a.name!.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
await mkdir(dir, { recursive: true });
/** Hosts once seen stay known, also after a restart: a relay that is down must not stop the checks. */
const knownFile = join(dir, 'known-hosts.json');
const known = new Set<string>((await readRecord<string[]>(knownFile)) ?? []);
/** What the relays announce, read every ten seconds at most, for all who ask meanwhile: address, and the keys that say it is theirs. */
let asked = 0;
let offers: Promise<Map<string, Set<string>>> = Promise.resolve(new Map());
const readOffers = async () => {
  const by = new Map<string, Set<string>>();
  for (const ev of (await pool.queryAll({ kinds: [KIND.storageOffer] })).events) {
    const o = parseStorageOffer(ev);
    if (o) by.set(o.url, (by.get(o.url) ?? new Set()).add(o.host));
  }
  return by;
};
const allow = async (url: string) => {
  if (known.has(url)) return true;
  if (Date.now() - asked > 10_000) {
    asked = Date.now();
    offers = readOffers().catch(() => new Map());
  }
  // (Anyone may announce any address: only one whose host says the offer is its own is asked for more.)
  for (const key of [...((await offers).get(url) ?? [])].slice(0, 20))
    if (await hostIs(url, key)) {
      known.add(url);
      await writeWhole(knownFile, JSON.stringify([...known]));
      break;
    }
  return known.has(url);
};
const c = await startChecker({ name: a.name!, dir, port: Number(a.port), allow, log: console.log });
console.log(`${a.name}: ${c.url}; Ctrl-C to stop`);
