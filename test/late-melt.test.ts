/**
 * Paying a Lightning invoice whose answer never comes (a mint that takes longer than we wait, a line that breaks): what the
 * payment did not use is still ours (NUT-08 change), and is fetched from the mint. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { Wallet } from '@cashu/cashu-ts';
import { Cleanup, MINT, bodyOf, listen, noMint, sleep, until } from './reviewret-lib.ts';

/** An invoice of another mint: a mint asks no reserve for its own. */
const OTHER = process.env.PPK_MINT_B ?? 'http://127.0.0.1:3339';
const none = noMint || (!(await fetch(`${OTHER}/v1/info`).then((r) => r.ok, () => false)) && `no mint at ${OTHER}`);

/** The mint, behind a line on which the answer to a payment is lost, `afterMs` after the mint gave it. */
async function lossy(clean: Cleanup, afterMs: number) {
  const s = { paid: 0, cut: false, change: true };
  const line = await listen(async (req, res) => {
    const body = await bodyOf(req);
    const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body }) });
    let text = await r.text();
    if (req.method === 'POST' && req.url === '/v1/melt/bolt11') {
      s.paid++;
      await sleep(afterMs);
      s.cut = true;
      return void req.socket.destroy();
    }
    // (A mint need not repeat the change with the quote: NUT-09 has it too.)
    if (!s.change && req.url!.startsWith('/v1/melt/quote/')) text = JSON.stringify({ ...(JSON.parse(text) as object), change: undefined });
    res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(text);
  });
  clean.add(line.close);
  return { ...line, s };
}
const memStore = (): ProofStore => {
  let data: string | null = null;
  return { load: async () => data, save: async (d: string) => void (data = d) };
};

describe('a Lightning payment whose answer is lost', { skip: none, timeout: 60_000, concurrency: 3 }, () => {
  for (const [title, afterMs, change] of [['at once', 0, true], ['at once, from a mint that does not repeat the change', 0, false], ['after we stopped waiting, and the page was loaded again', 4000, true]] as const)
    it(`${title}: its change is not`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const line = await lossy(clean, afterMs);
      line.s.change = change;
      const store = memStore();
      let w = await ViewerWallet.open(line.url, { store });
      await w.topUp(64);
      const other = new Wallet(OTHER);
      await other.loadMint();
      const { request } = await other.createMintQuoteBolt11(20);
      const before = w.balance;
      const p = await w.payInvoice(request, { waitMs: afterMs ? 2000 : 15_000 });
      assert.ok(await until(() => line.s.paid >= 1, 5000), 'control: the mint paid it (asked again, it gives the same answer: NUT-19)');
      if (afterMs) {
        assert.equal(p.state, 'pending');
        w = await ViewerWallet.open(line.url, { store });
        assert.ok(w.pendingBalance > 0, 'control: held aside');
        await until(async () => (await w.settlePending()) === 1, 3000);
        assert.equal(w.pendingBalance, 0);
      } else assert.equal(p.state, 'paid');
      t.diagnostic(`${before - w.balance} sat gone for an invoice of 20 (${p.state}, ${p.detail ?? ''})`);
      // (Nutshell's FakeWallet takes 1 sat for a payment, and the mint up to 1 for the inputs.)
      const quote = await w.wallet.checkMeltQuoteBolt11(p.quote);
      assert.ok(quote.fee_reserve.toNumber() >= 1, 'control: there was a reserve');
      assert.ok(before - w.balance <= 22, `${before - w.balance} sat`);
      const again = await ViewerWallet.open(line.url, { store });
      if (!afterMs) assert.equal(again.balance, w.balance, 'and is saved');
      assert.ok(await again.pay(again.balance - 2), 'and can be spent');
    });
});
