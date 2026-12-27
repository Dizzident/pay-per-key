/**
 * REVIEW14: a film whose encrypted copy did not reach the disk whole (power cut right after `onPackaged`: publishing.json
 * is synced, the packager's files are not). Needs ffmpeg, no mint.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startBlossom } from '../src/tube/blossom.ts';
import { RelayPool } from '../src/tube/nostr.ts';
import { creatorDir, loadOrCreateCreator, packagedVideo, publishVideo } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup } from './reviewret-lib.ts';

for (const cut of ['nothing (control)', 'public/seg000.ts', 'public/manifest.json', 'private/keys.json'])
  it(`cut short: ${cut}`, { timeout: 120_000 }, async (t) => {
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
    const pool = new RelayPool([relay.url]);
    clean.add(() => pool.close());
    // As src/cli/start.ts does it, with its publishing.json in `id`.
    let id: string | undefined;
    const attempt = async (end = false) => {
      const packaged = id && (await packagedVideo(root, c, id)) ? id : undefined;
      const r = await publishVideo(c, {
        packaged, onPackaged: async (x) => { id = x; if (end) throw new Error('power cut'); },
        input: film, title: 'My film', summary: '', hashtags: [], pricePerSegment: 1, mint: 'http://127.0.0.1:1', blossoms: [mirror.url], relays: pool, root,
      });
      return r.contentId;
    };
    await assert.rejects(attempt(true), /power cut/);
    const [side, file] = cut.split('/');
    if (file) await truncate(join(creatorDir(root, c.slug), side!, id!, file), 0);
    const said: string[] = [];
    let published: string | undefined;
    for (let i = 0; i < 3 && !published; i++) published = await attempt().catch((e: Error) => (said.push(e.message.slice(0, 160)), undefined));
    t.diagnostic(`published: ${!!published}; ${said.join(' | ')}`);
    assert.ok(published, 'every further try fails, until somebody touches the film');
    const keys = await readFile(join(creatorDir(root, c.slug), 'private', published, 'keys.json'), 'utf8');
    assert.ok(keys.length > 0, 'announced for sale, and its keys are nowhere');
  });
