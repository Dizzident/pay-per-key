/**
 * Run an endowment auditor (docs/BACKUPS.md, "Endowments") against the network
 * of `npm run tube:demo`: it checks the hosts of every endowment a creator
 * hands it, co-signs moving a failed host's pay after checking for itself,
 * and with --lead repairs failed pieces onto hosts from the relays' storage offers.
 *
 *   npm run tube:auditor -- --name "Auditor A" --port 7401 [--lead]
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { KIND, RelayPool, parseStorageOffer } from '../tube/nostr.ts';
import { startAuditor } from '../tube/endowment.ts';
import { newSecpKey } from '../lib/locked.ts';

const { values: a } = parseArgs({
  options: {
    root: { type: 'string', default: 'out/tube' },
    name: { type: 'string', default: 'Auditor' },
    port: { type: 'string', default: '7401' },
    lead: { type: 'boolean', default: false },
  },
});
const network = JSON.parse(await readFile(join(a.root!, 'network.json'), 'utf8')) as { mint: string; relays: { url: string }[] };
const dir = join(a.root!, 'auditors', a.name!.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
const keyFile = join(dir, 'key.json');
await mkdir(dir, { recursive: true, mode: 0o700 });
const sk = await readFile(keyFile, 'utf8').then((t) => (JSON.parse(t) as { sk: string }).sk, async () => {
  const k = newSecpKey().sk;
  await writeFile(keyFile, JSON.stringify({ sk: k }), { mode: 0o600 });
  return k;
});
const pool = new RelayPool(network.relays.map((r) => r.url));
const s = await startAuditor({
  name: a.name!, dir, mintUrl: network.mint, sk, port: Number(a.port), lead: a.lead, log: console.log,
  candidates: async () => (await pool.query([{ kinds: [KIND.storageOffer] }])).events.map(parseStorageOffer).filter((x) => !!x).map((x) => x.url),
});
console.log(`${a.name}: ${s.url}, key ${s.pubkey}; Ctrl-C to stop`);
