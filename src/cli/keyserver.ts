import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { startKeyServer } from '../lib/keyserver.ts';
import { newSecpKey } from '../lib/locked.ts';

const { values: a } = parseArgs({
  options: {
    out: { type: 'string', default: 'out' },
    mint: { type: 'string', default: 'http://127.0.0.1:3338' },
    port: { type: 'string', default: '8082' },
    earnings: { type: 'string', default: 'out/earnings.jsonl' },
    /** Also accept prepaid proofs locked to the creator (offline, batch-redeemed). */
    locked: { type: 'boolean', default: false },
    /** Also accept payment channels (one swap to open, a signature per key). */
    channels: { type: 'boolean', default: false },
    unit: { type: 'string', default: 'sat' },
    'lock-key': { type: 'string', default: 'out/creator-lock.json' },
    'cheat-from': { type: 'string' },
  },
});

let locked;
let channels;
if (a.locked || a.channels) {
  let sk: string;
  try {
    sk = (JSON.parse(await readFile(a['lock-key']!, 'utf8')) as { sk: string }).sk;
  } catch (e) {
    // Only where there is none: any other error, and money locked to the key in it would be lost with it.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`cannot read the lock key in ${a['lock-key']}: ${(e as Error).message}`);
    sk = newSecpKey().sk;
    await writeFile(a['lock-key']!, JSON.stringify({ sk }), { mode: 0o600 });
  }
  if (a.locked) locked = { privkey: sk, flushMs: 15_000 };
  if (a.channels) channels = { privkey: sk };
}

const ks = await startKeyServer({
  outDir: a.out!,
  mintUrl: a.mint!,
  unit: a.unit,
  port: Number(a.port),
  earningsFile: a.earnings,
  locked,
  channels,
  cheatFromSegment: a['cheat-from'] === undefined ? undefined : Number(a['cheat-from']),
  log: console.log,
});
console.log(`key server listening on ${ks.url} (accepting ecash from ${a.mint}${locked ? '; prepaid locked proofs accepted' : ''}${channels ? '; payment channels accepted' : ''})`);
for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, () => void ks.close().then(() => process.exit(0)));
