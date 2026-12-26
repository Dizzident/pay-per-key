/**
 * Adversarial review of 5938476..HEAD (MAXREVIEW.md): a creator moves to a new key after a theft (src/tube/publish.ts,
 * `rotateCreator`, changed by 97a8d5c for review 55's M11). Says what should hold.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyManifest, type SignedManifest } from '../src/lib/manifest.ts';
import { KIND, RelayPool, parseVideo, sign, videoEvent, type NostrEvent } from '../src/tube/nostr.ts';
import { creatorDir, keyServerUrl, loadOrCreateCreator, recoveryFile, rotateCreator } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup, makeVideo, now, type Video } from './reviewret-lib.ts';

it('after a theft the new key signs nothing that the thief made, also not a video the creator never had', async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const root = await mkdtemp(join(tmpdir(), 'ppk-maxrotate-'));
  clean.add(() => rm(root, { recursive: true, force: true }));
  const relay = await startRelay({ name: 'R' });
  clean.add(() => relay.close());
  const pool = new RelayPool([relay.url]);
  clean.add(() => pool.close());
  const { creator: c } = await loadOrCreateCreator(root, 'Ada', '');
  const announce = (v: Video, title: string) =>
    pool.publish(
      sign({
        ...videoEvent({ contentId: v.manifest.contentId, title, summary: '', hashtags: [], duration: 8, manifestSha256: v.manifestSha256, manifestUrls: ['http://mirror/x.json'], thumbnailUrls: [], dim: '2x2', price: { amount: 1, unit: 'sat', perSeconds: 2 }, keyServer: keyServerUrl(c), mint: 'http://127.0.0.1:3338' }),
        created_at: now() - 60,
      } as Parameters<typeof sign>[0], c.nostrSk),
    );
  // The creator's own video, in its folder and on the relay.
  const mine = makeVideo({ title: 'Mine', keyServer: keyServerUrl(c) });
  const dir = join(creatorDir(root, c.slug), 'public', mine.manifest.contentId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'manifest.json'), mine.blobs.get(mine.manifestSha256)!);
  await announce(mine, 'Mine');
  // The thief's: signed with the stolen key and dated back a minute. The announcement names the creator's key server, as the
  // check wants; the manifest, which is what the page buys by, names the thief's.
  const theirs = makeVideo({ title: 'Stolen', keyServer: 'http://thief.example' });
  await announce(theirs, 'Stolen');

  const { words } = JSON.parse(await readFile(recoveryFile(root, c.slug), 'utf8')) as { words: string };
  const log: string[] = [];
  const r = await rotateCreator(root, c, words, { relays: pool, log: (x) => void log.push(x) });
  const now2 = (await pool.query([{ kinds: [KIND.video], authors: [r.successor] }])).events.map((e: NostrEvent) => parseVideo(e)!);
  t.diagnostic(`signed with the new key: ${now2.map((v) => v.title).join(', ')}; ${log.filter((x) => /NOT announced|re-announce kind 34235/.test(x)).join('; ')}`);
  assert.ok(now2.some((v) => v.title === 'Mine'), 'control: the creator’s own video is announced again');
  const stolen = now2.find((v) => v.manifestSha256 === theirs.manifestSha256);
  const m = JSON.parse(theirs.blobs.get(theirs.manifestSha256)!.toString()) as SignedManifest;
  assert.ok(verifyManifest(m).ok, 'control: a page would accept its manifest');
  assert.equal(stolen, undefined, `the thief's video is now the creator's by its new key too, and sells its keys at ${m.manifest.keyServer}`);
});
