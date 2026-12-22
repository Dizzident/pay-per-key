/**
 * Run existing tests against a regtest mint instead of FakeWallet:
 *
 *   PPK_MINT=http://127.0.0.1:3350 node --import tsx --import ./test/lib/regtest-payer.ts --test test/channel.test.ts
 *
 * FakeWallet marks its own invoices paid, so tests top up by just asking for
 * a mint quote. On regtest someone has to pay it: this preload makes every
 * mint quote at a regtest mint get paid over Lightning by the other node, as
 * a viewer's own Lightning wallet would. Nothing else changes.
 */
import { Wallet } from '@cashu/cashu-ts';
import { nodeOf, payMintInvoice } from './regtest.ts';

const original = Wallet.prototype.createMintQuoteBolt11;
let paid = 0;
Wallet.prototype.createMintQuoteBolt11 = async function (this: Wallet, ...args: Parameters<typeof original>) {
  const quote = await original.apply(this, args);
  if (nodeOf(this.mint.mintUrl)) {
    await payMintInvoice(this.mint.mintUrl, quote.request);
    paid++;
  }
  return quote;
} as typeof original;
process.on('exit', () => {
  if (process.env.PPK_LOG) console.log(`regtest-payer: paid ${paid} mint invoices over Lightning`);
});
