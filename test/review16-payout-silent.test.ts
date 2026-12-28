/** REVIEW16: a key server (of before 2026-12-27, say) that pays commission at another mint than asked. Needs PPK_MINT. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { claimCommission, loadOrCreateCurator } from '../src/tube/curator.ts';
import { dirFor } from './maxreview3-lib.ts';
import { ownMint } from './review12-lib.ts';
import { Cleanup, listen, noMint } from './reviewret-lib.ts';

it('the curator is told that what was paid out is not in the wallet', { skip: noMint, timeout: 50_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const [mint, other] = [await ownMint(clean, 1), await ownMint(clean, 2)];
  const payer = await ViewerWallet.open(other.url);
  await payer.topUp(100);
  let claims = 0;
  const ks = await listen(async (req, res) => {
    const claim = req.method === 'POST';
    const token = claim ? (claims++, (await payer.pay(8)).token) : undefined;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(claim ? { paid: 8, token, owedMsat: 0 } : { owedMsat: 8000 }));
  });
  clean.add(ks.close);
  const wallet = await ViewerWallet.open(mint.url);
  const c = await loadOrCreateCurator(await dirFor(clean), 'Cleo');
  const file = `${await dirFor(clean)}/payouts.json`;
  const all = [];
  for (let i = 0; i < 3; i++) all.push(await claimCommission(c, [ks.url], wallet, file));
  t.diagnostic(`${claims} payouts at the other mint; ${JSON.stringify(all)}`);
  assert.ok(all[0]!.errors.length, 'received 0, owed 0, no error: 8 sat paid out are nowhere to be seen');
});
