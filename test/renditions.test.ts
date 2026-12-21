import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDecipheriv, createHash } from 'node:crypto';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent } from '../src/lib/packager.ts';
import { hlsMaster, hlsPlaylist, levelCount, segmentAt, verifyManifest } from '../src/lib/manifest.ts';

test('renditions: same cuts, same keys, their own IVs and hashes; signed with the rest', async (t) => {
  const out = await mkdtemp(join(tmpdir(), 'ppk-abr-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const pkg = await packageContent({
    generateSeconds: 9, title: 'ABR', segmentSeconds: 3, pricePerSegment: 1, unit: 'sat', keyServer: 'http://ks', mints: ['http://mint'],
    creator: generateCreatorKeys(), outDir: out, renditions: [{ height: 240, videoKbps: 300 }, { height: 144, videoKbps: 120 }],
  });
  const m = pkg.signed.manifest;
  assert.equal(levelCount(m), 3);
  assert.deepEqual([m.video!.height, ...m.renditions!.map((r) => r.height)], [360, 240, 144]);
  assert.ok(m.video!.bandwidth > m.renditions![0]!.bandwidth && m.renditions![0]!.bandwidth > m.renditions![1]!.bandwidth, 'bitrates fall with quality');
  assert.ok(verifyManifest(pkg.signed).ok);

  const { keys } = JSON.parse(await readFile(join(pkg.privateDir, 'keys.json'), 'utf8')) as { keys: string[] };
  for (let l = 0; l < 3; l++)
    for (let i = 0; i < m.segments.length; i++) {
      const s = segmentAt(m, l, i)!;
      const cipher = await readFile(join(pkg.publicDir, s.uri));
      assert.equal(createHash('sha256').update(cipher).digest('hex'), s.cipherSha256);
      const d = createDecipheriv('aes-128-cbc', Buffer.from(keys[i]!, 'hex'), Buffer.from(s.iv, 'hex'));
      const plain = Buffer.concat([d.update(cipher), d.final()]);
      assert.equal(createHash('sha256').update(plain).digest('hex'), s.plainSha256, `level ${l} segment ${i} opens with key ${i}`);
    }
  assert.notEqual(segmentAt(m, 1, 0)!.iv, segmentAt(m, 0, 0)!.iv, 'a fresh IV per rendition');

  // Tampering with a rendition breaks the signature: renditions are covered like everything else.
  const forged = structuredClone(pkg.signed);
  forged.manifest.renditions![1]!.segments[0]!.cipherSha256 = '0'.repeat(64);
  assert.equal(verifyManifest(forged).ok, false);

  const master = hlsMaster(m, (l) => `v${l}.m3u8`);
  assert.match(master, /BANDWIDTH=\d+,RESOLUTION=\d+x240\nv1\.m3u8/);
  const low = hlsPlaylist(m, (s) => s.uri, 2);
  assert.ok(low.includes(`IV=0x${segmentAt(m, 2, 1)!.iv}`) && low.includes(`${m.contentId}/key/1"`), 'a low-quality playlist names the same key URIs');
});
