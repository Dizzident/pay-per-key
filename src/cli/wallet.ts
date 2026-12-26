import { parseArgs } from 'node:util';
import { ViewerWallet } from '../lib/viewer-wallet.ts';
import { fileWallet } from '../lib/file-store.ts';

const { values: a } = parseArgs({
  options: {
    wallet: { type: 'string', default: 'viewer.wallet.json' },
    mint: { type: 'string', default: 'http://127.0.0.1:3338' },
    topup: { type: 'string' },
  },
});
const w = await ViewerWallet.open(a.mint!, { store: await fileWallet(a.wallet!) });
if (a.topup) await w.topUp(Number(a.topup), (inv) => console.log(`invoice: ${inv.slice(0, 40)}…`));
console.log(`balance: ${w.balance} ${w.unit} at ${w.mintUrl}`);
