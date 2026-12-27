/** REVIEW14: a film encrypted and on no relay yet, then a move to a new key, then the next try. Needs ffmpeg, no mint. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startBlossom } from '../src/tube/blossom.ts';
import { KIND, RelayPool, pubkeyOf } from '../src/tube/nostr.ts';
import { creatorDir, loadOrCreateCreator, packagedVideo, publishVideo, recoveryFile, rotateCreator, type Creator } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup } from './reviewret-lib.ts';

it('is announced once, under the new key, and by the mints named at that try', { timeout: 120_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const root = await mkdtemp(join(tmpdir(), 'ppk-review14-'));
  clean.add(() => rm(root, { recursive: true, force: true }));
  const film = join(root, 'film.mp4');
  await promisify(execFile)('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10', '-f', 'lavfi', '-i', 'sine', '-t', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', film]);
  const mirror = await startBlossom({ name: 'M', port: 0, dir: join(root, 'mirror') });
  clean.add(() => mirror.close());
  const relay = await startRelay({ name: 'R', port: 0 });
  clean.add(() => relay.close());
  const { creator: c } = await loadOrCreateCreator(root, 'Ada');
  const [away, pool] = [new RelayPool(['ws://127.0.0.1:1'], 500), new RelayPool([relay.url])];
  clean.add(() => (pool.close(), away.close()));
  let id: string | undefined;
  let of: string | undefined;
  const go = async (who: Creator, relays: RelayPool, mint: string) => {
    // (As src/cli/start.ts: gone on with only for the same mints.)
    const packaged = id && of === mint && (await packagedVideo(root, who, id)) ? id : undefined;
    of = mint;
    return publishVideo(who, { packaged, onPackaged: async (x) => (id = x), input: film, title: 'My film', summary: '', hashtags: [], pricePerSegment: 1, mint, mints: [mint], blossoms: [mirror.url], relays, root });
  };
  await go(c, away, 'http://127.0.0.1:1');
  const { words } = JSON.parse(await readFile(recoveryFile(root, c.slug), 'utf8')) as { words: string };
  const { creator } = await rotateCreator(root, c, words, { relays: pool });
  const r = await go(creator, pool, 'http://127.0.0.1:2');
  const videos = relay.events().filter((e) => e.kind === KIND.video);
  assert.deepEqual(videos.map((e) => e.pubkey), [pubkeyOf(creator.nostrSk)]);
  const m = JSON.parse(await readFile(join(creatorDir(root, c.slug), 'public', r.contentId, 'manifest.json'), 'utf8')) as { manifest: { mints: string[]; creator: string } };
  t.diagnostic(`manifest by the new key: ${m.manifest.creator === creator.manifestKeys.publicKey}; its mints: ${m.manifest.mints.join()}; announced: ${JSON.stringify(videos[0]!.tags.filter((x) => x.includes('http://127.0.0.1:2')))}`);
  assert.deepEqual(m.manifest.mints, ['http://127.0.0.1:2'], 'the network has another mint by now, and the manifest names the one before');
});
