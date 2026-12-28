/** REVIEW16, second look: the mint calls a payment PAID a moment before it has signed the change. Needs PPK_MINT and a second mint. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, MINT, bodyOf, listen, noMint, sleep, until } from './reviewret-lib.ts';

it('the change that comes with the answer is kept', { skip: noMint, timeout: 50_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  let answered = false;
  const line = await listen(async (req, res) => {
    const body = await bodyOf(req);
    const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body }) });
    let text = await r.text();
    if (req.url === '/v1/melt/bolt11') (await sleep(4000), (answered = true));
    if (!answered && req.url!.startsWith('/v1/melt/quote/bolt11/')) text = JSON.stringify({ ...JSON.parse(text), change: undefined });
    if (!answered && req.url === '/v1/restore') text = '{"outputs":[],"signatures":[]}';
    res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(text);
  });
  clean.add(line.close);
  const w = await ViewerWallet.open(line.url);
  await w.topUp(64);
  const other = new Wallet(process.env.PPK_MINT_B ?? 'http://127.0.0.1:3339');
  await other.loadMint();
  const { request } = await other.createMintQuoteBolt11(20);
  const p = await w.payInvoice(request, { waitMs: 100 });
  await until(async () => (await w.wallet.checkMeltQuoteBolt11(p.quote)).state === 'PAID', 3500, 100);
  const early = !answered;
  const settled = await w.settlePending();
  await until(() => answered, 8000);
  await sleep(500);
  await w.settlePending();
  t.diagnostic(`asked before the answer ${early}; settled ${settled}; balance ${w.balance}, aside ${w.pendingBalance}`);
  assert.ok(early, 'control');
  assert.ok(w.balance >= 40, 'the change is gone');
});
