/**
 * What hls.js learns from our loader (src/web/paying-loader.ts). hls.js keeps
 * the `stats` object the loader is born with (`frag.stats = loader.stats`,
 * before load()) and picks the quality from it: when the load began, how long
 * it took, how many bytes. A loader that answers with another object leaves
 * hls.js a record that never began (start 0), so its "loading too slowly" rule
 * fires at once, the segment is asked for again in another quality, and a paid
 * seeder is paid twice (GAPS P13).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { LoaderCallbacks, LoaderConfiguration, LoaderContext, LoaderStats } from 'hls.js';
import type { KeySession } from '../src/web/session.ts';

(globalThis as { self?: unknown }).self ??= globalThis;
const { default: Hls } = await import('hls.js');
const { payingLoader } = await import('../src/web/paying-loader.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const BYTES = 100_000;
/** A session whose segment comes after `waitMs`, its download having taken `fetchMs`. */
const session = (waitMs: number, fetchMs: number) =>
  ({
    indexForKeyUrl: () => undefined,
    indexForSegmentUrl: () => ({ index: 1, level: 0 }),
    fetchCipher: () => sleep(waitMs).then(() => new ArrayBuffer(BYTES)),
    fetchTime: () => fetchMs,
  }) as unknown as KeySession;

function start(s: KeySession) {
  const loader = new (payingLoader(s))(Hls.DefaultConfig as never);
  const kept: LoaderStats = loader.stats; // as hls.js's FragmentLoader does, before load()
  const done = new Promise<LoaderStats>((resolve, reject) =>
    loader.load({ url: 'http://x/seg', type: 'media-fragment', responseType: 'arraybuffer' } as unknown as LoaderContext, {} as LoaderConfiguration, { onSuccess: (_r, stats) => resolve(stats), onError: (e) => reject(new Error(e.text)), onTimeout: () => reject(new Error('timeout')) } as LoaderCallbacks<LoaderContext>),
  );
  return { kept, done };
}

describe('the timings hls.js picks the quality from', () => {
  it('a segment being loaded has begun: the record hls.js holds says when', async () => {
    const before = performance.now();
    const { kept, done } = start(session(50, 50));
    await sleep(10);
    assert.ok(kept.loading.start >= before, `the record hls.js holds says the load began at ${kept.loading.start}, so hls.js thinks it has taken ${(performance.now() - kept.loading.start).toFixed(0)} ms`);
    await done;
  });
  it('a loaded segment says how many bytes came and how long their download took, not how long hls.js waited for the copy', async () => {
    const { kept, done } = start(session(5, 400)); // fetched already, for its key: handed over at once
    await done;
    assert.equal(kept.loaded, BYTES);
    assert.equal(kept.total, BYTES);
    const ms = kept.loading.end - kept.loading.start;
    assert.ok(Math.abs(ms - 400) < 5, `the record says ${ms.toFixed(0)} ms; the download took 400 ms`);
  });
});
