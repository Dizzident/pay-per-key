/**
 * Review 12 (REVIEW12.md): a curator collects its commission (src/tube/curator.ts, `claimCommission`; `tube:curate --claim`),
 * and the mint does not answer for a moment. A site keeps such a payout and tries again (src/tube/site-server.ts,
 * `takePayouts`, and `GET /referrals/<site>` for one whose answer was cut off). Says what should hold: so does a curator.
 * Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileWallet } from '../src/lib/file-store.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { claimCommission, curatorPubkey, loadOrCreateCurator } from '../src/tube/curator.ts';
import { Cleanup, listen, makeVideo, noMint } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';
import { dirFor } from './maxreview3-lib.ts';
import { ownMint } from './review12-lib.ts';

describe('a curator that is owed commission', { skip: noMint, timeout: 60_000 }, () => {
  it('has it at the next claim, if the mint did not answer at the first', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await ownMint(clean, 1);
    const root = await dirFor(clean);
    const ks = await startKeyServer({ outDir: root, mintUrl: mint.url, stateFile: ':memory:', referralEpochSec: 0, log: () => undefined });
    clean.add(() => ks.close());
    const v = makeVideo({ keyServer: ks.url, segments: 8, bytes: 16, price: 10 });
    await putVideo(root, v, { commission: { max: 10 } });
    const curator = await loadOrCreateCurator(root, 'Cleo');
    const viewer = await ViewerWallet.open(mint.url);
    await viewer.topUp(130);
    for (let i = 0; i < 8; i++) {
      const r: Response = await fetch(`${ks.url}/content/${v.manifest.contentId}/key/${i}`, { headers: { 'X-Cashu': (await viewer.pay(10)).token, 'X-PPK-Referrer': curatorPubkey(curator), 'X-PPK-Commission': '10' } });
      assert.equal(r.status, 200, 'control: a viewer who came through its list buys a key');
    }
    const store = await fileWallet(join(root, 'curator.wallet.json'));
    clean.add(() => store.close());
    const wallet = await ViewerWallet.open(mint.url, { store });
    // The key server's own swap (the payout) goes through; the curator's, just after it, finds the mint away.
    let swaps = 0;
    mint.instead = (path) => (path === '/v1/swap' && ++swaps >= 2 ? [502, 'Bad gateway'] : undefined);
    const first = await claimCommission(curator, [ks.url], wallet);
    mint.instead = undefined;
    const next = await claimCommission(curator, [ks.url], wallet);
    const kept = (await (await fetch(`${ks.url}/referrals/${curatorPubkey(curator)}`)).json()) as { lastPayout?: string };
    t.diagnostic(`owed 8 sat. First claim: received ${first.received} (${first.errors.map((x) => x.replace(/^\S+ /, '')).join('; ')}); next one: received ${next.received}, still owed ${next.owedMsat / 1000}; its wallet: ${wallet.balance}; the key server could show it the payout again: ${!!kept.lastPayout}`);
    assert.equal(first.received, 0, 'control: the mint did not answer');
    assert.ok(wallet.balance >= 7 || next.owedMsat >= 7000, 'the key server counts it as paid, and the curator has forgotten it');
  });

  // (Passes on fb7aebf, which does not look at older payouts. It is for the fix: they must not hold up the claim after them.)
  it('has what it claims now, whatever older payouts the key server shows', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const [mint, other] = [await ownMint(clean, 1), await ownMint(clean, 2)];
    const root = await dirFor(clean);
    const tokenAt = async (url: string) => {
      const w = await ViewerWallet.open(url);
      await w.topUp(20);
      return (await w.pay(8)).token;
    };
    const [old, fresh] = [await tokenAt(other.url), await tokenAt(mint.url)];
    const claims: string[] = [];
    const ks = await listen((req, res) => {
      const claim = req.method === 'POST' && req.url === '/referrals/claim';
      if (claim) claims.push(req.url!);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(claim ? { paid: 8, token: fresh, owedMsat: 0 } : { owedMsat: 8000, paid: 8, lastPayout: old, payouts: [old] }));
    });
    clean.add(ks.close);
    const wallet = await ViewerWallet.open(mint.url);
    const r = await claimCommission(await loadOrCreateCurator(root, 'Cleo'), [ks.url], wallet);
    t.diagnostic(`claims: ${claims.length}; received ${r.received}; ${r.errors.join('; ')}`);
    assert.equal(claims.length, 1, 'an older payout, at a mint where the curator has no wallet, holds up every claim after it');
    assert.ok(wallet.balance >= 7);
  });
});
