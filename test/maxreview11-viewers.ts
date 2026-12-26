/** Run by test/maxreview11-lib.ts: `n` viewers, elsewhere than the key server, each buy one key from a channel of their own. */
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';

const { mint, ks, keys, n, price, lifetime } = JSON.parse(process.argv[2]!) as { mint: string; ks: string; keys: string[]; n: number; price: number; lifetime: number };
/** (The test mint's SQLite answers "database is locked" when many ask at once; no quote is made then.) */
const fill = async (w: ViewerWallet, sat: number, tries = 5): Promise<void> => {
  try {
    await w.topUp(sat);
  } catch (e) {
    if (!tries || !/database is locked/.test((e as Error).message)) throw e;
    await new Promise((r) => setTimeout(r, 500));
    await fill(w, sat, tries - 1);
  }
};
let i = 0;
await Promise.all(Array.from({ length: Math.min(6, n) }, async () => {
  const w = await ViewerWallet.open(mint);
  while (i++ < n) {
    if (w.balance < 4 * price + 60) await fill(w, 16 * price + 200);
    const { res } = await (await ChannelPayer.load(w)).buy(ks, keys[i % keys.length]!, price, { capacity: price, lifetime });
    if (res.status !== 200) throw new Error(`not opened: ${res.status}`);
  }
}));
process.exit(0);
