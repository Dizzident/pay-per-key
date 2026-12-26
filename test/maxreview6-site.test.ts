/**
 * Review of 0dd0279 (MAXREVIEW3.md): a site whose claim is cut off while the key server is still at work on it
 * (src/tube/site-server.ts, claimAll, `answered`; src/lib/keyserver.ts, claim). Says what should hold. Needs a test mint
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
import { Cleanup, bodyOf, host, listen, makeVideo, newSk, noMint, sleep } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';
import { dirFor, front } from './maxreview3-lib.ts';

const freePort = async () => {
  const s = await listen(() => undefined);
  s.close();
  return Number(new URL(s.url).port);
};

describe('a site that is owed commission, by a key server whose mint takes its time', { skip: noMint, timeout: 60_000 }, () => {
  for (const [title, early] of [['receives it when its first claim is cut off (control: it claims again after that one is through)', false], ['receives it when its first claim is cut off, and it claims again before that one is through', true]] as [string, boolean][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const mint = await front(clean);
      const root = await dirFor(clean);
      let [ks, cut, claims] = [undefined as Awaited<ReturnType<typeof startKeyServer>> | undefined, false, 0];
      /** Until this is over, the mint's answers to swaps are under way. */
      let slow: Promise<void> | undefined;
      mint.after = async (path) => (path === '/v1/swap' && (await slow), undefined);
      const line = await listen(async (req, res) => {
        const body = await bodyOf(req);
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'connection', 'content-length'].includes(k))) as Record<string, string>;
        const answer = fetch(ks!.url + req.url, { method: req.method, headers, ...(body.length && { body: body.toString() }) });
        if (req.url === '/referrals/claim') claims++;
        // (As after the site's own 60 s, or when a line fails: the key server has the request, and goes on with it.)
        if (cut && req.url === '/referrals/claim') return (cut = false), void answer.catch(() => undefined), await sleep(200), void res.destroy();
        const a = await answer;
        res.writeHead(a.status, { 'Content-Type': a.headers.get('content-type') ?? 'text/plain' }).end(await a.text());
      });
      clean.add(line.close);
      ks = await startKeyServer({ outDir: root, mintUrl: mint.url, stateFile: ':memory:', referralEpochSec: 0, publicUrls: [line.url], log: () => undefined });
      clean.add(() => ks!.close());
      const v = makeVideo({ keyServer: line.url, segments: 16, bytes: 16, price: 10 });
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
        contentId: v.manifest.contentId, title: 'Speedrun', summary: '', hashtags: ['gaming'], duration: 64, manifestSha256: v.manifestSha256, manifestUrls: [`${mirror.url}/${v.manifestSha256}.json`],
        thumbnailUrls: [], dim: '2x2', price: { amount: 10, unit: 'sat', perSeconds: 4 }, keyServer: line.url, mint: mint.url, commission: { max: 10 },
      }), newSk());
      assert.ok([...(await pool.publish(ev)).values()].every((x) => x.ok), 'control: the site carries the video');
      const w = await ViewerWallet.open(mint.url);
      await w.topUp(260);
      const sell = async (from: number) => {
        for (let i = from; i < from + 8; i++) {
          const r: Response = await fetch(`${ks!.url}/content/${v.manifest.contentId}/key/${i}`, { headers: { 'X-Cashu': (await w.pay(10)).token, 'X-PPK-Referrer': site.pubkey, 'X-PPK-Commission': '10' } });
          assert.equal(r.status, 200, 'control: a viewer of the site buys a key');
        }
      };
      await sell(0);
      const claim = () => fetch(`${site.url}/api/claim`, { method: 'POST' }).then((r) => r.status);
      /** (By its timer it claims every 20 s. More than one a second is refused: “authorization already used”.) */
      const thrice = async () => {
        for (let i = 0; i < 3; i++) (await sleep(1100), await claim());
      };
      const got = async () => ((await (await fetch(`${site.url}/api/stats`)).json()) as { commissionReceived: number }).commissionReceived;
      let through = () => {};
      slow = new Promise((r) => (through = r));
      cut = true;
      await claim(); // cut off after 200 ms, while the key server waits for its mint
      await sleep(1100);
      const again = early ? claim() : undefined; // (20 s later by its timer)
      for (let i = 0; early && i < 100 && claims < 2; i++) await sleep(20);
      through();
      slow = undefined;
      await again;
      await thrice();
      const first = await got();
      await sell(8);
      await thrice();
      const record = (await (await fetch(`${ks!.url}/referrals/${site.pubkey}`)).json()) as { owedMsat: number; paid: number; lastPayout?: string };
      t.diagnostic(`8 keys sold for 10 sat each at 10 %: the site received ${first} sat; 8 more: ${await got()} sat in all, after ${claims} claims; the key server says: paid ${record.paid} sat, owed ${record.owedMsat / 1000} sat, and still shows the payout: ${!!record.lastPayout}`);
      assert.ok((await got()) >= 14, 'the second claim waits behind the first, and is answered “paid 0”: the site takes that for the end of the matter, and does not look for the payout of the first; the next payout takes its place at the key server, and it is gone for good');
    });
});
