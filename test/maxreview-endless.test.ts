/**
 * Adversarial review of 5938476..HEAD (MAXREVIEW.md): answers without an end, from addresses that a stranger chose,
 * read whole into the memory of a program that runs unattended. Review 55 (M2, L5) put limits on the reads next to
 * these. Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SITES } from '../src/tube/demo-content.ts';
import { RelayPool, sign, videoEvent } from '../src/tube/nostr.ts';
import { startSite } from '../src/tube/site-server.ts';
import { Cleanup, MINT, challenge, host, listen, makeVideo, newSk, noMint, offer, seeder, setup, until, wallet } from './reviewret-lib.ts';

const MB = 1 << 20;
/** As much as it is let send, up to 200 MB (an attacker would not stop there); how much that was. */
const flood = () => {
  const chunk = Buffer.alloc(MB, 'x');
  const sent = { mb: 0, begun: false, over: false };
  const to = async (res: ServerResponse, headers: Record<string, string> = {}) => {
    sent.begun = true;
    res.writeHead(200, { 'Content-Type': 'application/json', ...headers });
    res.write('{"a":"');
    let gone = false;
    let go = () => {};
    res.on('close', () => ((gone = true), go()));
    res.on('drain', () => go());
    for (; sent.mb < 200 && !gone; sent.mb++) if (!res.write(chunk)) await new Promise<void>((r) => (go = r));
    sent.over = true;
    res.destroy();
  };
  return { sent, to };
};
/** What fits in the buffers of two sockets on one computer, and then some. */
const ENOUGH = 24;

const freePort = async () => {
  const s = await listen(() => undefined);
  s.close();
  return Number(new URL(s.url).port);
};

describe('an answer without an end', { skip: noMint, timeout: 60_000 }, () => {
  /** The demo's GameHub, where anyone may announce a video; one is announced whose key server is the attacker's. */
  const site = async (clean: Cleanup, keyServer: string, o: { claimEveryMs: number; commission?: { max: number } }) => {
    const root = await mkdtemp(join(tmpdir(), 'ppk-maxendless-'));
    clean.add(() => rm(root, { recursive: true, force: true }));
    const spec = SITES.find((s) => s.id === 'gamehub')!;
    const s = await startSite({
      dir: join(root, 'site'), appDir: root, port: await freePort(), relayPort: await freePort(), mirrors: [], mint: MINT, claimEveryMs: o.claimEveryMs,
      initialPolicy: { ...spec.policy(() => ''), commission: { percent: 10 }, sponsor: { enabled: true, maxPerView: 5, dailyBudget: 50 } },
    });
    clean.add(() => s.close());
    const video = makeVideo({ keyServer, segments: 5 });
    const mirror = await host([video]);
    clean.add(mirror.close);
    const pool = new RelayPool([s.relayUrl!]);
    clean.add(() => pool.close());
    const ev = sign(videoEvent({
      contentId: video.manifest.contentId, title: 'Speedrun', summary: '', hashtags: ['gaming'], duration: 60, manifestSha256: video.manifestSha256, manifestUrls: [`${mirror.url}/${video.manifestSha256}.json`],
      thumbnailUrls: [], dim: '2x2', price: { amount: 1, unit: 'sat', perSeconds: 2 }, keyServer, mint: MINT, ...(o.commission && { commission: o.commission }),
    }), newSk());
    assert.ok([...(await pool.publish(ev)).values()].every((x) => x.ok), 'control: the site’s relay took it');
    return { s, address: `${ev.kind}:${ev.pubkey}:${video.manifest.contentId}` };
  };

  it('from a creator’s key server is not read to the end by a site that claims its commission (every 20 s, by itself)', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { sent, to } = flood();
    const paths: string[] = [];
    const evil = await listen((req, res) => (paths.push(`${req.method} ${req.url}`), sent.begun ? void res.writeHead(503).end() : to(res)));
    clean.add(evil.close);
    await site(clean, evil.url, { claimEveryMs: 1000, commission: { max: 20 } });
    assert.ok(await until(() => sent.over, 30_000), 'control: the site asked');
    t.diagnostic(`${paths[0]}: the site took ${sent.mb} MB of the answer`);
    assert.ok(sent.mb < ENOUGH, `${sent.mb} MB read into memory for an answer of a few hundred bytes (it has 60 s for one)`);
  });

  it('nor as the 16 bytes of a key that the site pays for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { sent, to } = flood();
    const evil = await listen((req, res) => (typeof req.headers['x-cashu'] === 'string' ? to(res) : void res.writeHead(402, { 'X-Cashu': challenge(1) }).end()));
    clean.add(evil.close);
    const { s, address } = await site(clean, evil.url, { claimEveryMs: 1e9 });
    await fetch(`${s.url}/api/sponsor`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address, index: 0 }) }).catch(() => undefined);
    assert.ok(await until(() => sent.over), 'control: it was asked for the key');
    t.diagnostic(`the site took ${sent.mb} MB for a key of 16 bytes`);
    assert.ok(sent.mb < ENOUGH, `${sent.mb} MB read into memory`);
  });

  it('from someone who offers a video is not read to the end by a seeder that wants to buy a copy', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const { sent, to } = flood();
    const evil = await listen((req, res) => (req.url!.startsWith('/channel/info') ? (sent.begun ? void res.writeHead(503).end() : to(res)) : void res.writeHead(404).end()));
    clean.add(evil.close);
    // The free mirror has the manifest, and is too busy for the segments (docs/SEEDING.md: then a seeder buys them from another).
    const mirror = await host([c.video], { only: 'manifests' });
    clean.add(mirror.close);
    await c.pool.publish(offer(newSk(), c.video, evil.url));
    const s = await seeder(c.root, c.pool, { fetchTimeoutSec: 8, wallet: await wallet(50) }); // (working capital, as in the demo)
    clean.add(() => s.close());
    void s.seed(c.video.manifestSha256, [mirror.url]); // (as after a "wanted" note)
    assert.ok(await until(() => sent.over, 20_000), 'control: the seeder asked it for a channel');
    t.diagnostic(`GET /channel/info: the seeder took ${sent.mb} MB of the answer`);
    assert.ok(sent.mb < ENOUGH, `${sent.mb} MB read into memory for the terms of a channel (it has 30 s for one)`);
  });
});
