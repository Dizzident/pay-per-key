/**
 * Review (live): the packager shows a segment's entry even when its upload to
 * the mirrors failed ("Errors are logged; the entry is shown anyway"), so
 * docs/LIVE.md's "A viewer learns of a segment only in step 3, by which time
 * its bytes and key exist" does not hold for the mirrors viewers fetch from.
 * A KeySession that cannot fetch a segment's bytes stops the viewing (it pays
 * nothing): one failed upload ends every viewer's stream at that segment.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { liveManifest, liveSegment, type LiveWindow } from '../src/lib/live.ts';
import { startLive } from '../src/lib/live-packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { KeySession } from '../src/web/session.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('review: a segment whose upload failed (needs the test mint and ffmpeg)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let mirror: Awaited<ReturnType<typeof startSeeder>>;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-live-upload-'));
    await mkdir(join(root, 'mirror'), { recursive: true });
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:' });
    mirror = await startSeeder({ roots: { '/m': join(root, 'mirror') } });
  });
  after(async () => {
    await ks.close();
    await mirror.close();
    await rm(root, { recursive: true, force: true });
  });

  it('is not shown to viewers, so no viewer stops at it', { timeout: 90_000 }, async () => {
    const creator = generateCreatorKeys();
    // The creator's mirror takes every segment but segment 1 (a transient upload failure).
    const live = await startLive({
      generateSeconds: 4, segmentSeconds: 1, title: 'upload', pricePerSegment: 1, unit: 'sat', keyServer: ks.url, mints: [MINT], creator, outDir: root,
      onSegment: async ({ entry, cipher }) => {
        if (entry.index === 1) throw new Error('mirror unreachable');
        await writeFile(join(root, 'mirror', entry.cipherSha256), cipher);
      },
    });
    await live.done;
    const w = (await (await fetch(`${ks.url}/live/${live.streamId}?from=0`)).json()) as LiveWindow;
    const shown = w.entries.map((e) => e.body.index);

    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(20);
    const m = liveManifest(w.start.body);
    for (const e of w.entries) m.segments[e.body.index] = liveSegment(e.body, w.start.body);
    const stops: string[] = [];
    const s = new KeySession(m, `${mirror.url}/m/start.json`, wallet, {
      live: true, budget: 10, mode: 'online', onEvent: (e) => void (e.type === 'stopped' && stops.push(e.reason)),
      sources: (i) => [`${mirror.url}/m/${m.segments[i]!.cipherSha256}`],
    });
    for (const i of shown) await s.buyKey(i).catch(() => undefined);
    assert.deepEqual(stops, [], `entries shown: ${shown.join(', ')}; the viewer stopped: ${stops[0]}; keys bought: ${[...s.keys.keys()].join(', ')}`);
  });
});
