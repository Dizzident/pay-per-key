/**
 * A site whose wallet is at one mint, and a creator whose key server takes another one only: the site says where its
 * wallet is when it collects its commission (b16dc81). Says what should hold: it is not paid in ecash that it cannot take.
 * Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { SITES } from '../src/tube/demo-content.ts';
import { RelayPool, sign, videoEvent } from '../src/tube/nostr.ts';
import { startSite } from '../src/tube/site-server.ts';
import { Cleanup, host, listen, makeVideo, newSk, noMint } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';
import { dirFor } from './maxreview3-lib.ts';
import { ownMint } from './review12-lib.ts';

const freePort = async () => {
  const s = await listen(() => undefined);
  s.close();
  return Number(new URL(s.url).port);
};

describe('a site that is owed commission by a key server at another mint', { skip: noMint, timeout: 90_000 }, () => {
  for (const [title, same] of [['receives it, if its wallet is at that mint (control)', true], ['is still owed it, or has it: nothing is lost', false]] as [string, boolean][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const [theirs, ours] = [await ownMint(clean, 1), await ownMint(clean, 2)];
      const root = await dirFor(clean);
      const ks = await startKeyServer({ outDir: root, mintUrl: theirs.url, stateFile: ':memory:', referralEpochSec: 0, log: () => undefined });
      clean.add(() => ks.close());
      const v = makeVideo({ keyServer: ks.url, segments: 8, bytes: 16, price: 10 });
      await putVideo(root, v, { commission: { max: 10 } });
      const mirror = await host([v]);
      clean.add(mirror.close);
      const log: string[] = [];
      const dir = join(root, 'site');
      const site = await startSite({
        dir, appDir: root, port: await freePort(), relayPort: await freePort(), mirrors: [], mint: same ? theirs.url : ours.url, viewerMints: [ours.url, theirs.url], claimEveryMs: 1e9, log: (m: string) => void log.push(m),
        initialPolicy: { ...SITES.find((s) => s.id === 'gamehub')!.policy(() => ''), sponsor: undefined, commission: { percent: 10 } },
      } as Parameters<typeof startSite>[0]);
      clean.add(() => site.close());
      const pool = new RelayPool([site.relayUrl!]);
      clean.add(() => pool.close());
      const ev = sign(videoEvent({
        contentId: v.manifest.contentId, title: 'Speedrun', summary: '', hashtags: ['gaming'], duration: 32, manifestSha256: v.manifestSha256, manifestUrls: [`${mirror.url}/${v.manifestSha256}.json`],
        thumbnailUrls: [], dim: '2x2', price: { amount: 10, unit: 'sat', perSeconds: 4 }, keyServer: ks.url, mint: theirs.url, commission: { max: 10 },
      }), newSk());
      assert.ok([...(await pool.publish(ev)).values()].every((x) => x.ok), 'control: the site carries the video');
      const w = await ViewerWallet.open(theirs.url);
      await w.topUp(130);
      for (let i = 0; i < 8; i++) {
        const r: Response = await fetch(`${ks.url}/content/${v.manifest.contentId}/key/${i}`, { headers: { 'X-Cashu': (await w.pay(10)).token, 'X-PPK-Referrer': site.pubkey, 'X-PPK-Commission': '10' } });
        assert.equal(r.status, 200, 'control: a viewer of the site buys a key');
      }
      const claim = () => fetch(`${site.url}/api/claim`, { method: 'POST' }).then((r) => r.status);
      const got = async () => ((await (await fetch(`${site.url}/api/stats`)).json()) as { commissionReceived: number }).commissionReceived;
      await claim();
      const record = (await (await fetch(`${ks.url}/referrals/${site.pubkey}`)).json()) as { owedMsat: number; paid: number };
      // Eight days, a claim every hour.
      const real = Date.now;
      clean.add(() => void (Date.now = real));
      for (let h = 1; h <= 8 * 24; h += 6) (Date.now = () => real() + h * 3_600_000), await claim();
      const waiting = (JSON.parse(await readFile(join(dir, 'payouts.json'), 'utf8').catch(() => '{"waiting":[]}')) as { waiting: unknown[] }).waiting.length;
      t.diagnostic(`owed 8 sat; the key server says: paid ${record.paid}, still owed ${record.owedMsat / 1000}; the site received ${await got()}; payouts it still tries, eight days later: ${waiting}; ${log.filter((m) => /commission/.test(m)).at(-1) ?? ''}`);
      assert.ok((await got()) >= 7 || record.owedMsat >= 7000, 'paid at a mint where the site has no wallet, though it said where it has one');
    });
});
