import { parseArgs } from 'node:util';
import { play } from '../lib/player.ts';
import { ViewerWallet } from '../lib/viewer-wallet.ts';
import { fileWalletAt } from '../lib/file-store.ts';

const { values: a } = parseArgs({
  options: {
    manifest: { type: 'string' },
    wallet: { type: 'string', default: 'viewer.wallet.json' },
    mint: { type: 'string', default: 'http://127.0.0.1:3338' },
    budget: { type: 'string', default: '100' },
    creator: { type: 'string' },
    out: { type: 'string', default: 'out/watched.ts' },
  },
});
if (!a.manifest) throw new Error('--manifest <url> is required');
const wallet = await ViewerWallet.open(a.mint!, { store: await fileWalletAt(a.wallet!, a.mint!) });
const before = wallet.balance;
const r = await play({ manifestUrl: a.manifest, wallet, budget: Number(a.budget), expectedCreator: a.creator, outFile: a.out, log: console.log });
const avg = r.timings.length ? r.timings.reduce((s, t) => s + t.totalMs, 0) / r.timings.length : 0;
console.log(`\n"${r.title}": played ${r.played}/${r.totalSegments} segments, paid creator ${r.spent}, total cost incl. mint fees ${r.cost} (balance ${before} -> ${wallet.balance}), avg ${avg.toFixed(0)} ms/segment`);
if (r.stopped) console.log(`stopped: ${r.stopped}`);
if (a.out) console.log(`decrypted stream written to ${a.out}`);
