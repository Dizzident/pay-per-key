/** REVIEW16, second look: a payout claimed at a mint that then goes; the curator moves to another mint. Needs PPK_MINT. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { claimCommission, loadOrCreateCurator } from '../src/tube/curator.ts';
import { dirFor } from './maxreview3-lib.ts';
import { ownMint } from './review12-lib.ts';
import { Cleanup, listen, noMint } from './reviewret-lib.ts';

it('it has its commission at the new mint at once', { skip: noMint, timeout: 50_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const [a, b] = [await ownMint(clean, 1), await ownMint(clean, 2)];
  const token = async (url: string) => {
    const w = await ViewerWallet.open(url);
    await w.topUp(20);
    return (await w.pay(8)).token;
  };
  const pays = [await token(a.url), await token(b.url)];
  const ks = await listen((req, res) => void res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(req.method === 'POST' ? { paid: 8, token: pays.shift(), owedMsat: 0 } : { owedMsat: 8000 })));
  clean.add(ks.close);
  const c = await loadOrCreateCurator(await dirFor(clean), 'Cleo');
  const file = `${await dirFor(clean)}/payouts.json`;
  const [atA, atB] = [await ViewerWallet.open(a.url), await ViewerWallet.open(b.url)];
  a.instead = () => [502, 'Bad gateway'];
  const first = await claimCommission(c, [ks.url], atA, file);
  assert.equal(first.received, 0, 'control: its mint is away');
  const r = await claimCommission(c, [ks.url], atB, file);
  t.diagnostic(JSON.stringify([first, r]));
  assert.ok(r.received >= 7, 'the claim that names the new mint is held up for a week');
});
