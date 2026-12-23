/**
 * Review round 2 (17b5ac4, M4): goLive uploads each segment "to every mirror at once" with a timeout
 * (tube/live.ts `upload`: Promise.all over the mirrors, each with max(10 s, 3 S)), and the packager takes
 * segments one at a time (later segments wait). The comment says a hung mirror must not hold the stream. With
 * two mirrors, one healthy and one that accepts the upload and never answers, every segment waits for the hung
 * one's timeout: one entry per 10 s for a stream that makes one segment a second. The stream falls further
 * behind real time with every segment, and viewers get 1 s of video per 10 s.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LiveWindow } from '../src/lib/live.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const ffmpeg = (await import('node:child_process')).spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

describe('review round 2: a stream with one hung mirror among its mirrors', { skip: !ffmpeg && 'no ffmpeg' }, () => {
  it('keeps up with real time while one mirror takes every segment', { timeout: 120_000 }, async () => {
    const { startBlossom } = await import('../src/tube/blossom.ts');
    const { startRelay } = await import('../src/tube/relay.ts');
    const { RelayPool } = await import('../src/tube/nostr.ts');
    const { creatorDir, loadOrCreateCreator } = await import('../src/tube/publish.ts');
    const { goLive } = await import('../src/tube/live.ts');
    const root = await mkdtemp(join(tmpdir(), 'ppk-review-live2-mirrors-'));
    const relay = await startRelay({ name: 'open relay' });
    const pool = new RelayPool([relay.url]);
    const good = await startBlossom({ name: 'Good mirror', dir: join(root, 'mirror') });
    // A mirror that takes the connection and the upload, and never answers.
    let hanging = true;
    const hung: Server = createServer((req) => (hanging ? void req.resume() : void req.socket.destroy()));
    await new Promise<void>((r) => hung.listen(0, '127.0.0.1', r));
    const hungUrl = `http://127.0.0.1:${(hung.address() as { port: number }).port}`;
    const { creator } = await loadOrCreateCreator(root, 'Mirror Test', '', 20_000 + Math.floor(Math.random() * 20_000));
    const S = 1;
    let live: Awaited<ReturnType<typeof goLive>> | undefined;
    try {
      live = await goLive(creator, { generate: { seconds: 0 }, segmentSeconds: S, title: 'Hung mirror', summary: '', hashtags: [], pricePerSegment: 1, mint: MINT, blossoms: [good.url, hungUrl], relays: pool, root });
      await live.announced;
      const t0 = Date.now();
      const windowFile = join(creatorDir(root, creator.slug), 'public', live.streamId, 'live.json');
      const shown = async () => ((JSON.parse(await readFile(windowFile, 'utf8')) as LiveWindow).entries ?? []).length;
      const atStart = await shown();
      await new Promise((r) => setTimeout(r, 20_000));
      const made = Math.floor((Date.now() - t0) / 1000 / S);
      const added = (await shown()) - atStart;
      assert.ok(added >= made * 0.7, `in ${made} s, ${made} segments were made and ${added} shown (the good mirror took each at once; each waited for the hung one's timeout)`);
    } finally {
      hanging = false; // (from here it fails at once, so the stream can end)
      hung.closeAllConnections();
      await Promise.race([live?.stop(), new Promise((r) => setTimeout(r, 30_000))]);
      hung.close();
      await good.close();
      pool.close();
      await relay.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
