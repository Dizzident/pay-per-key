/** REVIEW15: ViewerWallet.settlePending while the payment has not reached the mint yet. Needs PPK_MINT and a second mint. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, type Proof } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, MINT, bodyOf, listen, noMint, sleep, until } from './reviewret-lib.ts';

it('a payment on a slow line, asked about before it arrives: its change is not lost, nor its proofs counted as ours', { skip: noMint, timeout: 60_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const line = await listen(async (req, res) => {
    const body = await bodyOf(req);
    if (req.url === '/v1/melt/bolt11') await sleep(1500);
    const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body }) });
    res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text());
  });
  clean.add(line.close);
  const w = await ViewerWallet.open(line.url);
  await w.topUp(64);
  const other = new Wallet(process.env.PPK_MINT_B ?? 'http://127.0.0.1:3339');
  await other.loadMint();
  const { request } = await other.createMintQuoteBolt11(20);
  const p = await w.payInvoice(request, { waitMs: 200 });
  assert.equal(p.state, 'pending');
  const settled = await w.settlePending();
  assert.ok(await until(async () => (await w.wallet.checkMeltQuoteBolt11(p.quote)).state === 'PAID', 30_000, 500), 'control: paid in the end');
  await sleep(1000);
  await w.settlePending();
  const mine = (w as unknown as { proofs: Proof[] }).proofs;
  const states = await w.wallet.checkProofsStates(mine);
  const real = mine.reduce((s, x, i) => s + (states[i]!.state === 'UNSPENT' ? x.amount.toNumber() : 0), 0);
  t.diagnostic(`settled at once: ${settled}; the quote: ${(await w.wallet.checkMeltQuoteBolt11(p.quote)).state}; it counts ${w.balance}, of which ${real} can be spent`);
  assert.equal(w.balance, real, 'counts spent proofs');
  assert.ok(real >= 64 - 23, 'the change is lost');
});
