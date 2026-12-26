/**
 * Review of the fixes in 4503fd2 (MAXREVIEW2.md): the site that pays for its viewers, one request after the other
 * (src/tube/site-server.ts, `sponsorQueue`). Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SITES } from '../src/tube/demo-content.ts';
import { RelayPool, sign, videoEvent } from '../src/tube/nostr.ts';
import { startSite } from '../src/tube/site-server.ts';
import { Cleanup, MINT, challenge, host, listen, makeVideo, newSk, noMint } from './reviewret-lib.ts';

const freePort = async () => {
  const s = await listen(() => undefined);
  s.close();
  return Number(new URL(s.url).port);
};

describe('a site that pays for its viewers', { skip: noMint, timeout: 90_000 }, () => {
  it('pays for the others while one creator’s key server does not answer', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const root = await mkdtemp(join(tmpdir(), 'ppk-maxreview2-site-'));
    clean.add(() => rm(root, { recursive: true, force: true }));
    const spec = SITES.find((s) => s.id === 'gamehub')!;
    const site = await startSite({
      dir: join(root, 'site'), appDir: root, port: await freePort(), relayPort: await freePort(), mirrors: [], mint: MINT, claimEveryMs: 1e9,
      initialPolicy: { ...spec.policy(() => ''), sponsor: { enabled: true, maxPerView: 10, dailyBudget: 100 } },
    });
    clean.add(() => site.close());
    const good = await listen((req, res) => void (typeof req.headers['x-cashu'] === 'string' ? res.writeHead(200).end(Buffer.alloc(16)) : res.writeHead(402, { 'X-Cashu': challenge(1) }).end()));
    const silent = await listen(() => undefined); // takes the request, and says nothing
    clean.add(good.close);
    clean.add(silent.close);
    const pool = new RelayPool([site.relayUrl!]);
    clean.add(() => pool.close());
    // (On this site anyone may announce a video.)
    const announce = async (keyServer: string) => {
      const v = makeVideo({ keyServer, segments: 4 });
      const mirror = await host([v]);
      clean.add(mirror.close);
      const ev = sign(videoEvent({
        contentId: v.manifest.contentId, title: 'Speedrun', summary: '', hashtags: ['gaming'], duration: 60, manifestSha256: v.manifestSha256, manifestUrls: [`${mirror.url}/${v.manifestSha256}.json`],
        thumbnailUrls: [], dim: '2x2', price: { amount: 1, unit: 'sat', perSeconds: 2 }, keyServer, mint: MINT,
      }), newSk());
      assert.ok([...(await pool.publish(ev)).values()].every((x) => x.ok), 'control: the site carries it');
      const address = `${ev.kind}:${ev.pubkey}:${v.manifest.contentId}`;
      return async (index: number) => {
        const t0 = Date.now();
        const status = await fetch(`${site.url}/api/sponsor`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address, index }) }).then((r) => r.status);
        return { status, sec: Math.round((Date.now() - t0) / 100) / 10 };
      };
    };
    const [honest, dead] = [await announce(good.url), await announce(silent.url)];
    const before = await honest(0);
    assert.equal(before.status, 200, 'control');
    const held = [0, 1, 2].map((i) => dead(i));
    await new Promise((r) => setTimeout(r, 200));
    const during = await honest(1);
    t.diagnostic(`a sponsored key took ${before.sec} s; with three free requests for the other video waiting: ${during.sec} s (${during.status}); those three: ${(await Promise.all(held)).map((x) => `${x.status} after ${x.sec} s`).join(', ')}`);
    assert.ok(during.sec < 10, 'all wait in one queue, 15 s for each request to the silent server: four such requests a minute, free of charge, and the site pays for nobody any more');
  });
});
