/** Segments stay small enough for the private way to a mirror (OHTTP_MAX_MESSAGE), whatever the source is. Needs ffmpeg. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { OHTTP_MAX_MESSAGE } from '../src/lib/ohttp.ts';
import { MAX_SEGMENT, checkSize, packageContent } from '../src/lib/packager.ts';

it('noise in 1080p, which nothing compresses, is cut into segments that can be fetched', { timeout: 240_000 }, async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), 'ppk-size-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const p = await packageContent({
    title: 'Noise', generateSource: 'color=gray:size=1920x1080:rate=25,noise=alls=100:allf=t', generateSeconds: 8, segmentSeconds: 4, pricePerSegment: 1, unit: 'sat',
    keyServer: 'http://127.0.0.1:1', mints: ['http://127.0.0.1:1'], creator: generateCreatorKeys(), outDir,
  });
  const sizes = await Promise.all((await readdir(p.publicDir)).filter((f) => /^seg\d+\.ts$/.test(f)).map(async (f) => (await stat(join(p.publicDir, f))).size));
  t.diagnostic(`segments of ${sizes.map((x) => (x / 1e6).toFixed(1)).join(', ')} MB`);
  assert.equal(sizes.length, 2);
  assert.ok(Math.max(...sizes) > 5e6, 'control: a source that takes much');
  assert.ok(Math.max(...sizes) <= MAX_SEGMENT && MAX_SEGMENT < OHTTP_MAX_MESSAGE);
});

it('one that is too large all the same is not published', () => {
  assert.throws(() => checkSize(MAX_SEGMENT + 1, 3), /segment 3 is .* shorter segments/);
});
