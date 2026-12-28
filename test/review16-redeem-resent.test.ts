/** REVIEW16: an older copy of a purse takes a payment, and the line fails once before the mint hears of it (cashu-ts sends it again). Needs PPK_MINT. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet } from '@cashu/cashu-ts';
import { StateDb } from '../src/lib/state-db.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { openPurse } from './maxreview3-lib.ts';
import { mintProxy } from './maxreview-lib.ts';
import { Cleanup, MINT, bodyOf, listen, noMint } from './reviewret-lib.ts';

for (const fails of [false, true])
  it(`a payment is taken, or not counted (${fails ? 'the line fails once' : 'control'})`, { skip: noMint, timeout: 50_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const proxy = await mintProxy();
    clean.add(proxy.close);
    // (A mint that keeps its answers, NUT-19: what makes cashu-ts send a request again.)
    const line = await listen(async (req, res) => {
      const body = await bodyOf(req);
      if (drop && req.url === '/v1/swap') return (drop = false), dropped++, void req.socket.destroy();
      const r = await fetch(proxy.url + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body }) });
      let text = await r.text();
      if (req.url === '/v1/info') {
        const info = JSON.parse(text);
        info.nuts['19'] = { ttl: 300, cached_endpoints: [{ method: 'POST', path: '/v1/swap' }] };
        text = JSON.stringify(info);
      }
      res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(text);
    });
    clean.add(line.close);
    let [drop, dropped] = [false, 0];
    const now = await openPurse(clean, line.url);
    const w = await ViewerWallet.open(line.url);
    await w.topUp(200);
    await now.purse.redeem((await w.pay(8)).token);
    const db = new StateDb(':memory:');
    clean.add(() => db.close());
    for (const x of ['wallet-seed', 'counter-next', 'counter-saved', 'purse']) for (const [k, v] of now.db.table(x).all()) db.table(x).put(k, v);
    for (let i = 0; i < 3; i++) await now.purse.redeem((await w.pay(8)).token);
    const copy = await openPurse(clean, line.url, { db });
    const token = (await w.pay(8)).token;
    const swaps = proxy.count('/v1/swap');
    drop = fails;
    const got = await copy.purse.redeem(token).then((n) => `taken for ${n}`, (e: Error) => `refused: ${e.message}`);
    const plain = new Wallet(MINT, { unit: 'sat' });
    await plain.loadMint();
    const states = await plain.checkProofsStates(plain.decodeToken(token.replace(/^/, '')).proofs);
    t.diagnostic(`dropped ${dropped}, swaps that reached the mint ${proxy.count('/v1/swap') - swaps}; ${got}; the token at the mint: ${states.map((x) => x.state)}; ${copy.log.join(' | ')}`);
    if (fails) assert.equal(dropped, 1, 'control: one request was lost');
    assert.ok(!got.startsWith('taken') || states.every((x) => x.state === 'SPENT'), 'the key goes out for a payment that the payer still has');
  });
