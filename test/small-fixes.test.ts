/** Smaller cases found by reading (review 12): each says what should hold. Needs a test mint (PPK_MINT). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalState } from '../src/web/tube/local-state.ts';
import { fetchAllowed } from '../src/tube/address.ts';
import { SITES } from '../src/tube/demo-content.ts';
import { RelayPool, sign, videoEvent } from '../src/tube/nostr.ts';
import { startSite } from '../src/tube/site-server.ts';
import { Cleanup, MINT, challenge, host, listen, makeVideo, newSk, noMint, wallet } from './reviewret-lib.ts';

const freePort = async () => {
  const s = await listen(() => undefined);
  s.close();
  return Number(new URL(s.url).port);
};
const folder = async (clean: Cleanup) => {
  const root = await mkdtemp(join(tmpdir(), 'ppk-small-'));
  clean.add(() => rm(root, { recursive: true, force: true }));
  return root;
};

describe('a source that sends a seeder on', () => {
  it('sends it only to addresses that it may ask, and not round and round', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const asked: string[] = [];
    const inside = await listen((req, res) => (asked.push(req.url!), res.writeHead(200).end('secret')));
    const cdn = await listen((_, res) => res.writeHead(200).end('blob'));
    const source = await listen((req, res) => res.writeHead(302, { Location: { '/cdn': `${cdn.url}/x`, '/in': `${inside.url}/shutdown`, '/round': '/round' }[req.url!]! }).end());
    for (const s of [inside, cdn, source]) clean.add(s.close);
    const get = (path: string) => fetchAllowed(source.url + path, {}, async (u) => !u.startsWith(inside.url));
    assert.equal(await (await get('/cdn')).text(), 'blob');
    await assert.rejects(get('/in'), /may not be asked/);
    assert.deepEqual(asked, []);
    await assert.rejects(get('/round'), /too many/);
  });
});

describe('a site that pays for its viewers', { skip: noMint, timeout: 60_000 }, () => {
  it('keeps to its budget of the day when it is started again', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const root = await folder(clean);
    const purse = await wallet(0);
    const keys = await listen(async (req, res) => {
      if (typeof req.headers['x-cashu'] !== 'string') return res.writeHead(402, { 'X-Cashu': challenge(1) }).end();
      await purse.receive(req.headers['x-cashu']);
      res.writeHead(200).end(Buffer.alloc(16));
    });
    clean.add(keys.close);
    const video = makeVideo({ keyServer: keys.url, segments: 30 });
    const mirror = await host([video]);
    clean.add(mirror.close);
    const start = async () => {
      const site = await startSite({ dir: join(root, 'site'), appDir: root, port: await freePort(), relayPort: await freePort(), mirrors: [], mint: MINT, claimEveryMs: 1e9, initialPolicy: { ...SITES.find((s) => s.id === 'gamehub')!.policy(() => ''), sponsor: { enabled: true, maxPerView: 10, dailyBudget: 3 } } });
      const pool = new RelayPool([site.relayUrl!]);
      const ev = sign(videoEvent({
        contentId: video.manifest.contentId, title: 'Speedrun', summary: '', hashtags: ['gaming'], duration: 60, manifestSha256: video.manifestSha256, manifestUrls: [`${mirror.url}/${video.manifestSha256}.json`],
        thumbnailUrls: [], dim: '2x2', price: { amount: 1, unit: 'sat', perSeconds: 2 }, keyServer: keys.url, mint: MINT,
      }), newSk());
      await pool.publish(ev);
      const ask = async (index: number) => (await fetch(`${site.url}/api/sponsor`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: `${ev.kind}:${ev.pubkey}:${video.manifest.contentId}`, index }) })).status;
      return { ask, end: async () => (pool.close(), await site.close()) };
    };
    const first = await start();
    assert.deepEqual([await first.ask(0), await first.ask(1), await first.ask(2), await first.ask(3)], [200, 200, 200, 402], 'control: 3 sat a day');
    await first.end();
    const again = await start();
    clean.add(again.end);
    assert.equal(await again.ask(4), 402);
  });
});

describe('a browser whose storage is full', () => {
  it('still opens a video, with the watch history on', () => {
    const kept = new Map<string, string>();
    let full = false;
    const state = new LocalState({ getItem: (k: string) => kept.get(k) ?? null, removeItem: (k: string) => void kept.delete(k), setItem: (k: string, v: string) => {
      if (full) throw new Error('QuotaExceededError');
      kept.set(k, v);
    } } as never);
    state.setKeepHistory(true);
    full = true;
    state.recordWatch({ address: 'a', pubkey: 'p', hashtags: [] });
    assert.equal(state.history().length, 0);
  });
});
