/**
 * Adversarial review of 5938476..HEAD (MAXREVIEW.md): the site that pays for its viewers (src/tube/site-server.ts,
 * `sponsor`, changed by 97a8d5c). Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SITES } from '../src/tube/demo-content.ts';
import { RelayPool, sign, videoEvent } from '../src/tube/nostr.ts';
import { startSite } from '../src/tube/site-server.ts';
import { Cleanup, MINT, challenge, host, listen, makeVideo, newSk, noMint, wallet } from './reviewret-lib.ts';

/** A port nobody has now (the site and its relay want numbers). */
const freePort = async () => {
  const s = await listen(() => undefined);
  s.close();
  return Number(new URL(s.url).port);
};

describe('a site that pays for its viewers', { skip: noMint, timeout: 120_000 }, () => {
  /** The demo's GameHub (anyone may announce a video there), with limits small enough to see; and a creator with a key server of its own making. */
  const drained = async (clean: Cleanup, paid: 'refuses' | 'hangs up' | 'serves') => {
    const root = await mkdtemp(join(tmpdir(), 'ppk-maxsite-'));
    clean.add(() => rm(root, { recursive: true, force: true }));
    const spec = SITES.find((s) => s.id === 'gamehub')!;
    const site = await startSite({
      dir: join(root, 'site'), appDir: root, port: await freePort(), relayPort: await freePort(), mirrors: [], mint: MINT, claimEveryMs: 1e9,
      initialPolicy: { ...spec.policy(() => ''), sponsor: { enabled: true, maxPerView: 3, dailyBudget: 5 } },
    });
    clean.add(() => site.close());
    const purse = await wallet(0);
    const evil = await listen(async (req, res) => {
      if (typeof req.headers['x-cashu'] !== 'string') return res.writeHead(402, { 'X-Cashu': challenge(1) }).end();
      await purse.receive(req.headers['x-cashu']); // it takes the money
      if (paid === 'hangs up') return res.destroy();
      res.writeHead(paid === 'serves' ? 200 : 500).end(Buffer.alloc(16));
    });
    clean.add(evil.close);
    const video = makeVideo({ keyServer: evil.url, segments: 30 });
    const mirror = await host([video]);
    clean.add(mirror.close);
    const sk = newSk();
    const pool = new RelayPool([site.relayUrl!]);
    clean.add(() => pool.close());
    const ev = sign(videoEvent({
      contentId: video.manifest.contentId, title: 'Speedrun', summary: '', hashtags: ['gaming'], duration: 60, manifestSha256: video.manifestSha256, manifestUrls: [`${mirror.url}/${video.manifestSha256}.json`],
      thumbnailUrls: [], dim: '2x2', price: { amount: 1, unit: 'sat', perSeconds: 2 }, keyServer: evil.url, mint: MINT,
    }), sk);
    const published = await pool.publish(ev);
    assert.ok([...published.values()].every((x) => x.ok), `control: the site's relay took it: ${JSON.stringify([...published])}`);
    const address = `${ev.kind}:${ev.pubkey}:${video.manifest.contentId}`;
    const got: number[] = [];
    for (let i = 0; i < 20; i++) got.push((await fetch(`${site.url}/api/sponsor`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address, index: i }) })).status);
    const stats = (await (await fetch(`${site.url}/api/stats`)).json()) as { sponsoredSpent: number; wallet: number };
    return { purse: purse.balance, got, stats };
  };

  it('keeps to its daily budget and its limit for each viewing, whatever a creator’s key server does with the money', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const honest = await drained(clean, 'serves');
    assert.ok(honest.purse <= 3 && honest.got.filter((x) => x === 200).length === 3, `control: three sat for one viewing, then no more: ${JSON.stringify(honest)}`);
    const refused = await drained(clean, 'refuses');
    const hung = await drained(clean, 'hangs up');
    t.diagnostic(`20 requests, at most 3 sat a viewing and 5 a day. A key server that takes the money and answers 500: got ${refused.purse} sat (the site counts ${refused.stats.sponsoredSpent}); that hangs up: ${hung.purse} sat (counts ${hung.stats.sponsoredSpent})`);
    assert.ok(refused.purse <= 3 && hung.purse <= 3, 'money that was taken without an answer is not counted, so no limit ever applies to it');
  });
});
