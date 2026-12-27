/**
 * Review 12 (REVIEW12.md): a site that pays for its viewers, and a key server that is busy or closing for a moment (503,
 * as src/lib/keyserver.ts answers then, without an X-Cashu header; a proxy before it answers 502 the same way).
 * Says what should hold. Needs a test mint (PPK_MINT).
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

const freePort = async () => {
  const s = await listen(() => undefined);
  s.close();
  return Number(new URL(s.url).port);
};

describe('a site that pays for its viewers', { skip: noMint, timeout: 120_000 }, () => {
  it('still has its budget after a key server was busy for a moment: nothing was paid', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const root = await mkdtemp(join(tmpdir(), 'ppk-review12-'));
    clean.add(() => rm(root, { recursive: true, force: true }));
    const site = await startSite({
      dir: join(root, 'site'), appDir: root, port: await freePort(), relayPort: await freePort(), mirrors: [], mint: MINT, claimEveryMs: 1e9,
      initialPolicy: { ...SITES.find((s) => s.id === 'gamehub')!.policy(() => ''), sponsor: { enabled: true, maxPerView: 10, dailyBudget: 10 } },
    });
    clean.add(() => site.close());
    const purse = await wallet(0);
    let busy = true;
    const keys = await listen(async (req, res) => {
      if (busy) return res.writeHead(503).end('this key server is closing');
      if (typeof req.headers['x-cashu'] !== 'string') return res.writeHead(402, { 'X-Cashu': challenge(1) }).end();
      await purse.receive(req.headers['x-cashu']);
      res.writeHead(200).end(Buffer.alloc(16));
    });
    clean.add(keys.close);
    const video = makeVideo({ keyServer: keys.url, segments: 30 });
    const mirror = await host([video]);
    clean.add(mirror.close);
    const pool = new RelayPool([site.relayUrl!]);
    clean.add(() => pool.close());
    const ev = sign(videoEvent({
      contentId: video.manifest.contentId, title: 'Speedrun', summary: '', hashtags: ['gaming'], duration: 60, manifestSha256: video.manifestSha256, manifestUrls: [`${mirror.url}/${video.manifestSha256}.json`],
      thumbnailUrls: [], dim: '2x2', price: { amount: 1, unit: 'sat', perSeconds: 2 }, keyServer: keys.url, mint: MINT,
    }), newSk());
    assert.ok([...(await pool.publish(ev)).values()].every((x) => x.ok), 'control: the site carries the video');
    const ask = async (index: number) => {
      const r = await fetch(`${site.url}/api/sponsor`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: `${ev.kind}:${ev.pubkey}:${video.manifest.contentId}`, index }) });
      return `${r.status} ${((await r.json()) as { error?: string }).error ?? 'a key'}`;
    };
    const spent = async () => ((await (await fetch(`${site.url}/api/stats`)).json()) as { sponsoredSpent: number }).sponsoredSpent;
    const during: string[] = [];
    for (let i = 0; i < 10; i++) during.push(await ask(i));
    const counted = await spent();
    busy = false;
    const after = await ask(0);
    t.diagnostic(`ten requests while the key server was busy: "${during[0]}"; the site counts ${counted} sat of its 10 as spent, the key server got ${purse.balance}; then the key server is back: "${after}"`);
    assert.equal(purse.balance, after.startsWith('200') ? 1 : 0, 'control: nothing was paid while it was busy');
    assert.equal(counted, 0, 'counted as spent, though nothing was paid');
    assert.match(after, /^200 /);
  });
});
