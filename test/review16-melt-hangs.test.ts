/** REVIEW16: a Lightning payment that the mint has made, on a line that never brings the answer nor breaks. Needs PPK_MINT and a second mint. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet } from '@cashu/cashu-ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { Cleanup, MINT, bodyOf, listen, noMint, sleep, until } from './reviewret-lib.ts';

it('is settled as soon as the mint says that it is paid', { skip: noMint, timeout: 50_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const line = await listen(async (req, res) => {
    const body = await bodyOf(req);
    const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body }) });
    const text = await r.text();
    if (req.url === '/v1/melt/bolt11') return; // (paid, and nothing more is heard)
    res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(text);
  });
  clean.add(() => (line.server.closeAllConnections(), line.close()));
  const w = await ViewerWallet.open(line.url);
  await w.topUp(64);
  const other = new Wallet(process.env.PPK_MINT_B ?? 'http://127.0.0.1:3339');
  await other.loadMint();
  const { request } = await other.createMintQuoteBolt11(20);
  const p = await w.payInvoice(request, { waitMs: 300 });
  assert.equal(p.state, 'pending');
  assert.ok(await until(async () => (await w.wallet.checkMeltQuoteBolt11(p.quote)).state === 'PAID', 30_000, 500), 'control: paid');
  let settled = 0;
  for (let i = 0; i < 5 && !settled; i++) (settled = await w.settlePending()), await sleep(500);
  t.diagnostic(`the mint says PAID; settled ${settled}; balance ${w.balance}, held aside ${w.pendingBalance}`);
  assert.equal(settled, 1);
});
