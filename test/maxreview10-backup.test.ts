/**
 * Max-effort review, round four (MAXREVIEW3.md, finding 27): a backup of a creator who moves to a new key (`tube:backup`,
 * `tube:rotate`). Its pieces and its record on the relays are encrypted with a secret that comes from the creator's key, so
 * that "with that key and the relays alone, every backup can be found and opened" (src/lib/piece-keys.ts); a creator whose
 * key was lost or stolen moves to another. Runs the program itself, against a relay and hosts of its own. Says what should
 * hold. Needs a test mint (PPK_MINT).
 */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256Hex } from '../src/lib/crypto.ts';
import { KIND, RelayPool, sign, videoEvent } from '../src/tube/nostr.ts';
import { creatorDir, keyServerUrl, loadOrCreateCreator, recoveryFile, rotateCreator, type Creator } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup, MINT, host, makeVideo, noMint, seeder, sleep, until } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

/** A creator with a video on a relay, backed up at three storage hosts. */
async function scene(t: TestContext) {
  const clean = new Cleanup();
  t.after(clean.run);
  const root = join(await dirFor(clean), 'tube');
  await mkdir(root);
  const relay = await startRelay({ name: 'R' });
  clean.add(() => relay.close());
  const pool = new RelayPool([relay.url]);
  clean.add(() => pool.close());
  const hosts = [];
  for (let i = 0; i < 4; i++) {
    const h = await seeder(root, pool, { storage: { pricePerGBMonth: 10, periodSec: 60, graceSec: 600 } });
    clean.add(() => h.close());
    hosts.push(h);
  }
  await writeFile(join(root, 'network.json'), JSON.stringify({ mint: MINT, relays: [{ url: relay.url }] }));
  const { creator } = await loadOrCreateCreator(root, 'Ada');
  const video = makeVideo({ title: 'Conway', segments: 3, keyServer: keyServerUrl(creator) });
  const { contentId } = video.manifest;
  const folder = creatorDir(root, creator.slug);
  await mkdir(join(folder, 'public', contentId), { recursive: true });
  await writeFile(join(folder, 'public', contentId, 'manifest.json'), video.blobs.get(video.manifestSha256)!);
  const mirror = await host([video]);
  clean.add(async () => mirror.close());
  await pool.publish(sign({ ...videoEvent({
    contentId, title: 'Conway', summary: '', hashtags: [], duration: 12, manifestSha256: video.manifestSha256, manifestUrls: [`${mirror.url}/${video.manifestSha256}`],
    thumbnailUrls: [], dim: '1x1', price: { amount: 1, unit: 'sat', perSeconds: 4 }, keyServer: keyServerUrl(creator), mint: MINT,
  }), created_at: Math.floor(Date.now() / 1000) - 10 }, creator.nostrSk));
  const run = async (...args: string[]) => {
    const p = spawn(process.execPath, ['--import', 'tsx', 'src/cli/tube-backup.ts', '--root', root, ...args], { cwd: new URL('..', import.meta.url).pathname });
    clean.add(() => void p.kill('SIGKILL'));
    let [out, ended] = ['', undefined as string | undefined];
    for (const from of [p.stdout, p.stderr]) from.on('data', (x: Buffer) => (out += x.toString()));
    p.once('exit', (code, signal) => (ended = `${code ?? signal}`));
    await until(() => !!ended, 60_000);
    return { out, ended };
  };
  const look = (...args: string[]) => run('--name', 'Ada', '--title', 'Conway', '--k', '2', '--n', '3', ...args);
  let n = 0;
  /** How many of the video's files a restore gives, all of them checked here. */
  const restore = async (args = ['--name', 'Ada', '--title', 'Conway']) => {
    const to = join(root, `restored-${n++}`);
    const r = await run(...args, '--restore', '--out', to);
    let good = 0;
    for (const f of await readdir(to).catch(() => [] as string[])) if (sha256Hex(await readFile(join(to, f))) === f && video.blobs.has(f)) good++;
    return { good, all: video.blobs.size, why: r.ended === '0' ? '' : (r.out.split('\n').find((x) => /Error:|no backup|no video/.test(x)) ?? r.out).trim().slice(0, 160) };
  };
  const words = async () => (JSON.parse(await readFile(recoveryFile(root, creator.slug), 'utf8')) as { words: string }).words;
  const move = async (c: Creator = creator) => (await rotateCreator(root, c, await words(), { relays: pool })).creator;
  const first = await look();
  assert.equal(first.ended, '0', first.out);
  return { root, folder, relay, hosts, video, creator, look, restore, move };
}

describe('a creator who moved to a new key can restore a backup', { skip: noMint, timeout: 170_000, concurrency: 3 }, () => {
  it('that is as it was before the move (and before it: control)', async (t) => {
    const s = await scene(t);
    const before = await s.restore();
    assert.deepEqual([before.good, before.why], [before.all, '']);
    await s.move();
    const after = await s.restore();
    t.diagnostic(`files restored before the move: ${before.good} of ${before.all}; after it: ${after.good} (${after.why || 'all well'})`);
    assert.equal(after.good, after.all);
  });

  it('with the new key and the relays alone, after two moves', async (t) => {
    const s = await scene(t);
    const c = await s.move();
    await sleep(2_100); // (a move announces again what is older than itself, by the second)
    await s.move(c);
    await rm(join(s.folder, 'backups'), { recursive: true });
    const after = await s.restore();
    t.diagnostic(`${after.good} of ${after.all} files (${after.why || 'all well'})`);
    assert.equal(after.good, after.all);
  });

  it('whose record changed after the move (a host lost its piece, and another took its place)', async (t) => {
    const s = await scene(t);
    await s.move();
    const record = join(s.folder, 'backups', `${s.video.manifestSha256}.json`);
    const { placements } = JSON.parse(await readFile(record, 'utf8')) as { placements: { host: string }[] };
    await s.hosts.find((h) => h.url === placements[0]!.host)!.close();
    // (A host that is silent is given days; this one is known to be gone.)
    const r = JSON.parse(await readFile(record, 'utf8')) as { placements: { state: string }[] };
    r.placements[0]!.state = 'lost';
    await writeFile(record, JSON.stringify(r));
    const again = await s.look();
    assert.match(again.out, /1 repairs/, again.out);
    assert.equal(s.relay.events().filter((e) => e.kind === KIND.backup).length >= 1, true);
    const after = await s.restore();
    t.diagnostic(`${after.good} of ${after.all} files (${after.why || 'all well'})`);
    assert.equal(after.good, after.all);
  });

  it('from this computer’s own record, when the relays have lost everything', async (t) => {
    const s = await scene(t);
    const empty = await startRelay({ name: 'empty' });
    t.after(() => empty.close());
    await writeFile(join(s.root, 'network.json'), JSON.stringify({ mint: MINT, relays: [{ url: empty.url }] }));
    const after = await s.restore();
    t.diagnostic(`${after.good} of ${after.all} files (${after.why || 'all well'})`);
    assert.equal(after.good, after.all);
  });

  it('or give everyone its piece keys (--release)', async (t) => {
    const s = await scene(t);
    await s.move();
    const file = join(s.root, 'released.json');
    const r = await s.look('--release', file);
    assert.equal(r.ended, '0', r.out);
    const after = await s.restore(['--from', file]);
    t.diagnostic(`with the released file: ${after.good} of ${after.all} files (${after.why || 'all well'})`);
    assert.equal(after.good, after.all);
  });
});
