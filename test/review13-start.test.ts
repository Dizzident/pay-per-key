/**
 * REVIEW13: what `start:creator` does with a film that no relay takes, and what a later move to a new key makes of the
 * failed tries. Needs ffmpeg, no mint.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startBlossom } from '../src/tube/blossom.ts';
import { KIND, RelayPool, pubkeyOf, tagValue } from '../src/tube/nostr.ts';
import { creatorDir, loadOrCreateCreator, publishVideo, recoveryFile, rotateCreator } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup } from './reviewret-lib.ts';

for (const goesOn of [true, false])
 it(`${goesOn ? '' : '(each try made anew, as by tube:publish) '}a film tried twice while no relay answers, and then published, is one film also after a move to a new key`, { timeout: 120_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const root = await mkdtemp(join(tmpdir(), 'ppk-review13-'));
  clean.add(() => rm(root, { recursive: true, force: true }));
  const film = join(root, 'film.mp4');
  await promisify(execFile)('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10', '-f', 'lavfi', '-i', 'sine', '-t', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', film]);
  const mirror = await startBlossom({ name: 'M', port: 0, dir: join(root, 'mirror') });
  clean.add(() => mirror.close());
  const relay = await startRelay({ name: 'R', port: 0 });
  clean.add(() => relay.close());
  const { creator: c } = await loadOrCreateCreator(root, 'Ada');
  const away = new RelayPool(['ws://127.0.0.1:1'], 500);
  const pool = new RelayPool([relay.url]);
  clean.add(() => (pool.close(), away.close()));
  // As src/cli/start.ts calls it: every ten minutes, until a relay takes the announcement.
  let packaged: string | undefined;
  const publish = async (relays: RelayPool) => {
    const r = await publishVideo(c, { ...(goesOn && { packaged }), onPackaged: async (id) => (packaged = id), input: film, title: 'My film', summary: '', hashtags: [], pricePerSegment: 1, mint: 'http://127.0.0.1:1', blossoms: [mirror.url], relays, root });
    return [...r.relays.values()].some((x) => x.ok);
  };
  assert.equal(await publish(away), false);
  assert.equal(await publish(away), false);
  assert.equal(await publish(pool), true);
  const videos = (sk: string) => relay.events().filter((e) => e.kind === KIND.video && e.pubkey === pubkeyOf(sk)).map((e) => tagValue(e, 'title'));
  assert.deepEqual(videos(c.nostrSk), ['My film'], 'control: announced once');
  const { words } = JSON.parse(await readFile(recoveryFile(root, c.slug), 'utf8')) as { words: string };
  const { creator } = await rotateCreator(root, c, words, { relays: pool });
  const copies = (await readdir(join(creatorDir(root, c.slug), 'private'))).filter((x) => /^[0-9a-f]{32}$/.test(x)).length;
  t.diagnostic(`${copies} encrypted copies on disk; under the new key: ${videos(creator.nostrSk).length} videos`);
  assert.equal(copies, goesOn ? 1 : 3, 'it is encrypted once');
  assert.deepEqual(videos(creator.nostrSk), ['My film'], 'the tries that failed are announced too');
});
