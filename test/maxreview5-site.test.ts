/**
 * Review of 9a5e633 (MAXREVIEW3.md): a site collects its commission, and the key server's answer with the payout does not
 * reach it (src/tube/site-server.ts, claimAll; src/lib/keyserver.ts, claim). Says what should hold. Needs a test mint
 * (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { SITES } from '../src/tube/demo-content.ts';
import { RelayPool, sign, videoEvent } from '../src/tube/nostr.ts';
import { startSite } from '../src/tube/site-server.ts';
import { Cleanup, bodyOf, host, listen, makeVideo, newSk, noMint } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';
import { dirFor, front } from './maxreview3-lib.ts';

const freePort = async () => {
  const s = await listen(() => undefined);
  s.close();
  return Number(new URL(s.url).port);
};

describe('a site that is owed commission', { skip: noMint, timeout: 60_000 }, () => {
  for (const [title, bad] of [['receives it (control)', false], ['receives it also when the answer to its first claim is lost', true]] as [string, boolean][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const root = await dirFor(clean);
      // The key server behind a line that may fail: the request arrives, its answer does not.
      let [ks, cut] = [undefined as Awaited<ReturnType<typeof startKeyServer>> | undefined, false];
      const line = await listen(async (req, res) => {
        const body = await bodyOf(req);
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'connection', 'content-length'].includes(k))) as Record<string, string>;
        const a = await fetch(ks!.url + req.url, { method: req.method, headers, ...(body.length && { body: body.toString() }) });
        const text = await a.text();
        if (cut && req.url === '/referrals/claim') return (cut = false), void res.destroy();
        res.writeHead(a.status, { 'Content-Type': a.headers.get('content-type') ?? 'text/plain' }).end(text);
      });
      clean.add(line.close);
      ks = await startKeyServer({ outDir: root, mintUrl: mint.url, stateFile: ':memory:', referralEpochSec: 0, publicUrls: [line.url], log: () => undefined });
      clean.add(() => ks!.close());
      const v = makeVideo({ keyServer: line.url, segments: 8, bytes: 16, price: 10 });
      await putVideo(root, v, { commission: { max: 10 } });
      const mirror = await host([v]);
      clean.add(mirror.close);
      const spec = SITES.find((s) => s.id === 'gamehub')!;
      const site = await startSite({
        dir: join(root, 'site'), appDir: root, port: await freePort(), relayPort: await freePort(), mirrors: [], mint: mint.url, claimEveryMs: 1e9,
        initialPolicy: { ...spec.policy(() => ''), sponsor: undefined, commission: { percent: 10 } },
      });
      clean.add(() => site.close());
      const pool = new RelayPool([site.relayUrl!]);
      clean.add(() => pool.close());
      const ev = sign(videoEvent({
        contentId: v.manifest.contentId, title: 'Speedrun', summary: '', hashtags: ['gaming'], duration: 32, manifestSha256: v.manifestSha256, manifestUrls: [`${mirror.url}/${v.manifestSha256}.json`],
        thumbnailUrls: [], dim: '2x2', price: { amount: 10, unit: 'sat', perSeconds: 4 }, keyServer: line.url, mint: mint.url, commission: { max: 10 },
      }), newSk());
      assert.ok([...(await pool.publish(ev)).values()].every((x) => x.ok), 'control: the site carries the video');
      const w = await ViewerWallet.open(mint.url);
      await w.topUp(130);
      for (let i = 0; i < 8; i++) {
        const r: Response = await fetch(`${ks!.url}/content/${v.manifest.contentId}/key/${i}`, { headers: { 'X-Cashu': (await w.pay(10)).token, 'X-PPK-Referrer': site.pubkey, 'X-PPK-Commission': '10' } });
        assert.equal(r.status, 200, 'control: a viewer of the site buys a key');
      }
      const claim = () => fetch(`${site.url}/api/claim`, { method: 'POST' }).then((r) => r.status);
      const got = async () => ((await (await fetch(`${site.url}/api/stats`)).json()) as { commissionReceived: number }).commissionReceived;
      cut = bad;
      await claim();
      const first = await got();
      for (let i = 0; i < 3; i++) await claim(); // (it does so every 20 s)
      const record = (await (await fetch(`${ks!.url}/referrals/${site.pubkey}`)).json()) as { owedMsat: number; paid: number; lastPayout?: string };
      t.diagnostic(`8 keys sold for 10 sat each at 10 %; the site received ${first} sat at its first claim, ${await got()} after three more; the key server says: paid ${record.paid} sat, owed ${record.owedMsat / 1000} sat, and still shows the payout: ${!!record.lastPayout}`);
      assert.ok((await got()) >= 7, 'the key server counts it as paid and shows the payout at GET /referrals/<site> from then on, for this very case; the site never looks there');
    });
});
