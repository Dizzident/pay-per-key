/**
 * Review of 073a5d3 (MAXREVIEW3.md): a seeder that is closed while it copies a video that viewers want.
 * Says what should hold (src/lib/in-flight.ts: "a write to a closed db must not surface as an unhandled rejection").
 * Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { wantEvent } from '../src/tube/nostr.ts';
import { Cleanup, listen, newSk, noMint, seeder, setup, sleep, until, wallet } from './reviewret-lib.ts';

/** An unhandled rejection ends a Node program, with everything else in it. */
const rejections: string[] = [];
process.on('unhandledRejection', (e) => void rejections.push((e as Error)?.stack ?? String(e)));

describe('a seeder closed while it copies a video wanted by viewers', { skip: noMint, timeout: 60_000 }, () => {
  for (const [title, late] of [['ends quietly if the copy is done by then (control)', false], ['ends quietly also in the middle of a copy', true]] as [string, boolean][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const c = await setup(clean);
      // A mirror that takes its time for the third file.
      let given = 0;
      let release: () => void = () => undefined;
      const released = new Promise<void>((r) => (release = r));
      const mirror = await listen(async (req, res) => {
        const bytes = c.video.blobs.get(/^\/([0-9a-f]{64})/.exec(req.url ?? '')?.[1] ?? '');
        if (!bytes) return void res.writeHead(404).end();
        if (++given === 3 && late) await released;
        res.writeHead(200).end(bytes);
      });
      clean.add(mirror.close);
      const s = await seeder(c.root, c.pool, { seedOnDemand: true, wantThreshold: 1, wantPow: 0, wallet: await wallet(0) });
      await until(async () => (await c.pool.publish(wantEvent(c.video.manifestSha256, [mirror.url], newSk())), given > 0), 10_000, 500);
      assert.ok(await until(() => (late ? given >= 3 : s.stats.fetched === 1)), 'control: it copies the video');
      rejections.length = 0;
      const closing = s.close();
      await Promise.race([closing, sleep(3000)]);
      release();
      await closing;
      await sleep(1000);
      t.diagnostic(`rejections nobody handled: ${rejections.length}${rejections[0] ? ` (${rejections[0].split('\n').slice(0, 3).map((x) => x.trim().replace(/\(.*\/src\//, '(src/')).join(' ')})` : ''}`);
      assert.deepEqual(rejections, [], 'close() does not wait for a copy made on notes (src/tube/seeder.ts, onWant: `void seed(...)`), which then finds the database closed, and again while it clears up');
    });
});
