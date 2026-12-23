/**
 * Review round 3 (77c5e6f): segments go to the mirrors with Promise.any, and a mirror that fails or times out
 * rests for 30 s (tube/live.ts uploadSegment). Three mirrors: a good one, one that never answers, and one that
 * answers every upload after 8 s (slower than the stream, but inside the 10 s limit, so it never rests).
 *  - Every entry shown is on a mirror at the moment it is shown (the good one).
 *  - Uploads still running in the background stay bounded by the 10 s limit: about limit / S at once per mirror
 *    in steady state; more just after a backlog is flushed (each flushed segment starts one; measured 19 at
 *    once after going live took 19 s), and no more than the segments shown in the last 10 s.
 *  - The stream keeps up with real time.
 * Also measured: how long going live takes with the hung mirror (the start record and the preview frame still go
 * to every mirror with Promise.all, each waiting for the hung one's limit).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LiveWindow } from '../src/lib/live.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const ffmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

/** A mirror that answers after `delayMs` (Infinity: never), counting the uploads it holds at once. */
async function mirror(delayMs: number) {
  let open = 0;
  let most = 0;
  let total = 0;
  let closing = false;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (closing) return void req.socket.destroy();
    total++;
    most = Math.max(most, ++open);
    res.on('close', () => open--); // (answered, or the connection closed)
    req.resume();
    if (delayMs !== Infinity) setTimeout(() => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"sha256":"x","size":1,"url":"x"}'), delayMs);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    stats: () => ({ most, total, open }),
    close: () => ((closing = true), server.closeAllConnections(), new Promise((r) => server.close(r))),
  };
}

describe('review round 3: segments with Promise.any and resting mirrors', { skip: !ffmpeg && 'no ffmpeg' }, () => {
  it('every entry shown is on a mirror; background uploads stay bounded; the stream keeps up', { timeout: 150_000 }, async () => {
    const { startBlossom } = await import('../src/tube/blossom.ts');
    const { startRelay } = await import('../src/tube/relay.ts');
    const { RelayPool } = await import('../src/tube/nostr.ts');
    const { creatorDir, loadOrCreateCreator } = await import('../src/tube/publish.ts');
    const { goLive } = await import('../src/tube/live.ts');
    const root = await mkdtemp(join(tmpdir(), 'ppk-review-live3-mirrors-'));
    const relay = await startRelay({ name: 'open relay' });
    const pool = new RelayPool([relay.url]);
    const good = await startBlossom({ name: 'Good mirror', dir: join(root, 'mirror') });
    const hung = await mirror(Infinity);
    const slow = await mirror(8_000);
    const { creator } = await loadOrCreateCreator(root, 'Mirror Test', '', 20_000 + Math.floor(Math.random() * 20_000));
    const S = 1;
    let live: Awaited<ReturnType<typeof goLive>> | undefined;
    try {
      const t0 = Date.now();
      live = await goLive(creator, { generate: { seconds: 0 }, segmentSeconds: S, title: 'Mirrors', summary: '', hashtags: [], pricePerSegment: 1, mint: MINT, blossoms: [good.url, hung.url, slow.url], relays: pool, root });
      await live.announced;
      const toLive = (Date.now() - t0) / 1000;
      const windowFile = join(creatorDir(root, creator.slug), 'public', live.streamId, 'live.json');
      const read = async () => ((JSON.parse(await readFile(windowFile, 'utf8')) as LiveWindow).entries ?? []);
      const seen = new Set<number>();
      const missing: number[] = [];
      for (const e of await read()) seen.add(e.body.index);
      const atStart = seen.size;
      const t1 = Date.now();
      while (Date.now() - t1 < 25_000) {
        for (const e of await read()) {
          if (seen.has(e.body.index)) continue;
          seen.add(e.body.index);
          const r = await fetch(`${good.url}/${e.body.cipherSha256}.ts`);
          await r.arrayBuffer();
          if (!r.ok) missing.push(e.body.index);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      const made = Math.floor((Date.now() - t1) / 1000 / S);
      const shown = seen.size - atStart;
      const h = hung.stats();
      const sl = slow.stats();
      console.log(`going live took ${toLive.toFixed(1)} s; in ${made} s: ${shown} entries shown; hung mirror: ${h.total} uploads, at most ${h.most} at once; slow mirror: ${sl.total} uploads, at most ${sl.most} at once, ${sl.open} at the end`);
      assert.deepEqual(missing, [], 'entries shown before any mirror had their bytes');
      assert.ok(shown >= made * 0.7, `in ${made} s, ${shown} entries shown`);
      assert.ok(h.most <= Math.ceil(10 / S) + 2, `uploads held at once by the hung mirror: ${h.most}`);
      assert.ok(sl.open <= Math.ceil(10 / S) + 2, `uploads held at once by the slow mirror, in steady state: ${sl.open}`);
      assert.ok(sl.most <= shown + atStart, `uploads held at once by the slow mirror: ${sl.most}`);
    } finally {
      await hung.close();
      await slow.close();
      await Promise.race([live?.stop(), new Promise((r) => setTimeout(r, 30_000))]);
      await good.close();
      pool.close();
      await relay.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
