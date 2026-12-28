/**
 * ffprobe before 7 names a stream of an MPEG-TS file twice, in its program and by itself, when asked for `stream=…`
 * (Ubuntu 24.04 has 6.1). A video's size must be read there too: without it no video in several qualities could be published.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent } from '../src/lib/packager.ts';

it('a video is published with an ffprobe that names its stream twice', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-ffprobe-'));
  const path = process.env.PATH;
  t.after(async () => {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  });
  const real = execFileSync('sh', ['-c', 'command -v ffprobe'], { encoding: 'utf8' }).trim();
  await mkdir(join(dir, 'bin'));
  await writeFile(join(dir, 'bin', 'ffprobe'), `#!/bin/sh\nfor a; do shift; case "$a" in stream=*) a="program_stream=\${a#stream=}:$a";; esac; set -- "$@" "$a"; done\nexec "${real}" "$@"\n`);
  await chmod(join(dir, 'bin', 'ffprobe'), 0o755);
  process.env.PATH = `${join(dir, 'bin')}:${path}`;
  const { signed } = await packageContent({ generateSeconds: 2, title: 'Size', segmentSeconds: 2, pricePerSegment: 1, unit: 'sat', keyServer: 'http://ks', mints: ['http://mint'], creator: generateCreatorKeys(), outDir: dir, renditions: [{ height: 144, videoKbps: 120 }] });
  const m = signed.manifest;
  assert.deepEqual([m.video, ...m.renditions!].map((v) => [v?.width, v?.height]), [[640, 360], [256, 144]]);
});
