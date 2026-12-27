/**
 * REVIEW14: a key server at two mints, the first of which takes connections and never answers: are the locked payments at
 * the other redeemed (src/lib/keyserver.ts, flush)? Needs a test mint (PPK_MINT).
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEncodedToken } from '@cashu/cashu-ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey, prepayLocked } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { putVideo } from './maxreview-lib.ts';
import { Cleanup, bodyOf, listen, makeVideo, noMint, until } from './reviewret-lib.ts';
import { ownMint } from './review12-lib.ts';

for (const hangs of [false, true])
  it(`locked payments at the second mint (the first ${hangs ? 'hangs' : 'answers: control'})`, { skip: noMint, timeout: 100_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const [real, b] = [await ownMint(clean, 1), await ownMint(clean, 2)];
    let hang = false;
    const a = await listen(async (req, res) => {
      const body = (await bodyOf(req)).toString();
      if (hang) return; // (no answer, ever)
      const r = await fetch(real.url + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body }) });
      res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text());
    });
    clean.add(a.close);
    const out = await mkdtemp(join(tmpdir(), 'ppk-review14-'));
    clean.add(() => rm(out, { recursive: true, force: true }));
    const v = makeVideo({ segments: 4, bytes: 16, price: 8 });
    await putVideo(out, v);
    const key = newSecpKey();
    const ks = await startKeyServer({ outDir: out, mintUrl: a.url, mints: [b.url], stateFile: ':memory:', locked: { privkey: key.sk, flushMs: 1000 }, log: () => undefined });
    clean.add(() => ks.close());
    const pay = async (mint: string) => {
      const w = await ViewerWallet.open(mint);
      await w.topUp(40);
      return getEncodedToken({ mint, unit: 'sat', proofs: (await prepayLocked(w, { creatorPubkey: key.pk, count: 1, price: 8, lockSeconds: 3600 })).proofs });
    };
    const [atA, atB] = [await pay(a.url), await pay(b.url)];
    hang = hangs;
    const buy = async (i: number, token: string) => (await fetch(`${ks.url}/content/${v.manifest.contentId}/key/${i}`, { headers: { 'X-Cashu': token } })).status;
    assert.deepEqual([await buy(0, atA), await buy(1, atB)], [200, 200], 'control: both taken');
    const began = Date.now();
    const ok = await until(() => ks.balances()[b.url]!.balance > 0, 45_000);
    const took = ((Date.now() - began) / 1000).toFixed(1);
    a.close();
    t.diagnostic(ok ? `redeemed at the second after ${took} s` : 'not redeemed at the second within 45 s');
    assert.ok(ok, 'the payments at the mint that answers wait for the one that does not');
  });
