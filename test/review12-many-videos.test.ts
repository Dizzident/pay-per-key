/**
 * What a creator signs again: all videos for new gateway keys (refreshOhttpPins), and everything when it moves to a new
 * key (rotateCreator). Says what should hold: that reaches every video in the creator's own folder and the profile, also if
 * there are more than a relay gives in one answer (500, as most do), and also if one was signed again since the time from
 * which the old key counts for nothing. Needs no mint.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PIN_TAG } from '../src/lib/ohttp.ts';
import { KIND, RelayPool, pubkeyOf, sign, tagValue, videoEvent, type NostrEvent } from '../src/tube/nostr.ts';
import { creatorDir, keyServerUrl, loadOrCreateCreator, recoveryFile, refreshOhttpPins, rotateCreator, type Creator } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';

const nowSec = () => Math.floor(Date.now() / 1000);

/** A creator with so many videos, announced from `at` on, one a second. */
async function setUp(n: number, at: number) {
  const root = await mkdtemp(join(tmpdir(), 'ppk-review12-'));
  const relay = await startRelay({ name: 'R', port: 0 });
  const pool = new RelayPool([relay.url]);
  const { creator: c } = await loadOrCreateCreator(root, 'Ada Lattice');
  const send = async (t: { kind: number; content: string; tags: string[][]; created_at: number }) => assert.ok([...(await pool.publish(sign(t, c.nostrSk))).values()][0]!.ok, 'control: the relay takes it');
  const profile = (created_at: number) => send({ kind: KIND.profile, content: JSON.stringify({ name: c.name, about: '' }), tags: [], created_at });
  await profile(at - 1000);
  const videos: { id: string; again: (created_at: number) => Promise<void> }[] = [];
  for (let i = 0; i < n; i++) {
    const contentId = randomBytes(16).toString('hex');
    const manifest = JSON.stringify({ manifest: { title: `Film ${i}` } });
    const manifestSha256 = createHash('sha256').update(manifest).digest('hex');
    const t = videoEvent({ contentId, title: `Film ${i}`, summary: '', hashtags: ['pay-per-key'], duration: 4, manifestSha256, manifestUrls: [`http://127.0.0.1:1/${manifestSha256}.json`], thumbnailUrls: [`http://127.0.0.1:1/${manifestSha256}.jpg`], dim: '640x360', price: { amount: 1, unit: 'sat', perSeconds: 4 }, keyServer: keyServerUrl(c), mint: 'http://127.0.0.1:1' });
    // (As publishVideo leaves them.)
    for (const [where, file, text] of [['public', 'manifest.json', manifest], ['private', 'announced.json', JSON.stringify(t)]] as const) {
      await mkdir(join(creatorDir(root, c.slug), where, contentId), { recursive: true });
      await writeFile(join(creatorDir(root, c.slug), where, contentId, file), text);
    }
    const again = (created_at: number) => send({ ...t, created_at });
    await again(at + i);
    videos.push({ id: contentId, again });
  }
  const held = (sk: string, kind: number): NostrEvent[] => relay.events().filter((e) => e.pubkey === pubkeyOf(sk) && e.kind === kind);
  const move = async (asOf: number) => {
    const { words } = JSON.parse(await readFile(recoveryFile(root, c.slug), 'utf8')) as { words: string };
    const said: string[] = [];
    const { creator } = await rotateCreator(root, c, words, { relays: pool, asOf, log: (m) => said.push(m) });
    const has = new Set(held(creator.nostrSk, KIND.video).map((e) => tagValue(e, 'd')));
    return { left: videos.filter((v) => !has.has(v.id)), named: said.filter((m) => /NOT announced/.test(m)).length, profiles: held(creator.nostrSk, KIND.profile).length };
  };
  const close = async () => (pool.close(), await relay.close(), await rm(root, { recursive: true, force: true }));
  return { root, pool, c, profile, videos, held, move, close };
}

describe('a creator with 520 videos', { timeout: 180_000 }, () => {
  let s: Awaited<ReturnType<typeof setUp>>;
  before(async () => void (s = await setUp(520, nowSec() - 90_000)));
  after(() => s.close());

  it('has the present gateway keys in each of them once they are signed again', async (t) => {
    await refreshOhttpPins(s.root, s.c as Creator, s.pool);
    const without = s.held(s.c.nostrSk, KIND.video).filter((e) => !e.tags.some((x) => x[0] === PIN_TAG));
    t.diagnostic(`${without.length} still name no key: ${without.slice(0, 3).map((e) => tagValue(e, 'title')).join(', ')}…`);
    assert.equal(without.length, 0, 'viewers in the default mode do not ask the key server of these');
  });

  it('takes all of them, and its profile, along to a new key', async (t) => {
    const last = Math.max(...s.held(s.c.nostrSk, KIND.video).map((e) => e.created_at));
    while (nowSec() <= last) await new Promise((r) => setTimeout(r, 200));
    const { left, named, profiles } = await s.move(nowSec());
    t.diagnostic(`${left.length} left behind, ${named} of them named in the log; profiles under the new key: ${profiles}`);
    assert.equal(left.length, 0, 'announced only under the key that nobody has any more');
    assert.equal(profiles, 1, 'the name goes along');
  });
});

describe('a move to a new key as of three days ago, after a theft', { timeout: 60_000 }, () => {
  it('takes along what was made long before, and the name, also if they were signed again yesterday', async (t) => {
    const s = await setUp(3, nowSec() - 30 * 86_400);
    try {
      // (As at a start of the creator's programs, when a mirror or the key server has a new gateway key: refreshOhttpPins.)
      await s.videos[0]!.again(nowSec() - 86_400);
      // (As at every tube:publish and tube:live: publishProfile.)
      await s.profile(nowSec() - 86_400);
      const { left, named, profiles } = await s.move(nowSec() - 3 * 86_400);
      t.diagnostic(`${left.length} of 3 left behind, ${named} of them named in the log; profiles under the new key: ${profiles}`);
      assert.equal(profiles, 1, 'the name goes along');
      assert.equal(left.length, 0, 'what the old key signed yesterday counts for nothing, relays keep nothing older, and the new key says nothing of it: the video is gone');
    } finally {
      await s.close();
    }
  });

  it('takes along nothing that whoever stole the key has signed since: videos, prices, mirrors, name', async () => {
    const s = await setUp(2, nowSec() - 30 * 86_400);
    try {
      const yesterday = nowSec() - 86_400;
      const send = async (t: { kind: number; content: string; tags: string[][] }) => assert.ok([...(await s.pool.publish(sign({ ...t, created_at: yesterday }, s.c.nostrSk))).values()][0]!.ok);
      const mine = s.held(s.c.nostrSk, KIND.video).find((e) => tagValue(e, 'd') === s.videos[0]!.id)!;
      await send({ kind: KIND.video, content: 'send money to me', tags: mine.tags.map((x) => (x[0] === 'title' ? ['title', 'Stolen'] : x)) });
      await send({ kind: KIND.video, content: '', tags: mine.tags.map((x) => (x[0] === 'd' ? ['d', 'f'.repeat(32)] : x)) });
      await send({ kind: KIND.profile, content: JSON.stringify({ name: 'Mallory' }), tags: [] });
      await send({ kind: KIND.blossomServers, content: '', tags: [['server', 'http://127.0.0.1:1'], ['server', 'http://mallory.example']] });
      const { words } = JSON.parse(await readFile(recoveryFile(s.root, s.c.slug), 'utf8')) as { words: string };
      const { creator } = await rotateCreator(s.root, s.c, words, { relays: s.pool, asOf: nowSec() - 3 * 86_400 });
      const videos = s.held(creator.nostrSk, KIND.video);
      assert.deepEqual(videos.map((e) => tagValue(e, 'title')).sort(), ['Film 0', 'Film 1']);
      assert.ok(!videos.some((e) => /money/.test(e.content)));
      assert.equal((JSON.parse(s.held(creator.nostrSk, KIND.profile)[0]!.content) as { name: string }).name, s.c.name);
      assert.deepEqual(s.held(creator.nostrSk, KIND.blossomServers).map((e) => e.tags.filter((x) => x[0] === 'server').map((x) => x[1])), [['http://127.0.0.1:1']]);
    } finally {
      await s.close();
    }
  });
});
