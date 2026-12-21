import { parseArgs } from 'node:util';
import { startKeyServer } from '../lib/keyserver.ts';

const { values: a } = parseArgs({
  options: {
    out: { type: 'string', default: 'out' },
    mint: { type: 'string', default: 'http://127.0.0.1:3338' },
    port: { type: 'string', default: '8082' },
    earnings: { type: 'string', default: 'out/earnings.jsonl' },
    'cheat-from': { type: 'string' },
  },
});
const ks = await startKeyServer({
  outDir: a.out!,
  mintUrl: a.mint!,
  port: Number(a.port),
  earningsFile: a.earnings,
  cheatFromSegment: a['cheat-from'] === undefined ? undefined : Number(a['cheat-from']),
  log: console.log,
});
console.log(`key server listening on ${ks.url} (accepting ecash from ${a.mint})`);
