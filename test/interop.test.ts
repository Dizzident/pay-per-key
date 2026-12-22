/**
 * GAPS D7: a second, independent client (interop/ppk-min-client.mjs, written
 * from docs/spec/drafts only: nostr-tools, cashu-ts, node:crypto) finds a
 * video on a relay, fetches the manifest and segments from Blossom by hash,
 * pays per key over NUT-24 and decrypts, against a relay, two Blossom
 * servers and a key server started here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { sha256Hex } from '../src/lib/iso.ts';
import { verifyManifest, type SignedManifest } from '../src/lib/manifest.ts';
import { HLS_BLOB_TYPE } from '../src/lib/blossom-hls.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { KIND, PPK_MANIFEST_MIME, RelayPool, parseVideo, pubkeyOf, sign } from '../src/tube/nostr.ts';
import { creatorDir, loadOrCreateCreator, publishProfile, publishVideo } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';

const run = promisify(execFile);
const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const CLIENT = join(import.meta.dirname, '..', 'interop', 'ppk-min-client.mjs');

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

async function client(args: string[]) {
  const { stdout, stderr } = await run(process.execPath, [CLIENT, ...args], { timeout: 120_000 });
  return { summary: JSON.parse(stdout.trim().split('\n').at(-1)!) as { contentId: string; segments: number; paid: number; usedHls: boolean; left: number }, log: stderr };
}

test('an independent client finds, pays for and decrypts a video, from the drafts alone', { skip: mintUp ? false : `no mint at ${MINT}`, timeout: 240_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ppk-interop-'));
  const relay = await startRelay({ name: 'R' });
  const m1 = await startBlossom({ name: 'M1', dir: join(root, 'm1') });
  const m2 = await startBlossom({ name: 'M2', dir: join(root, 'm2') });
  const pool = new RelayPool([relay.url]);
  const closers: Array<() => Promise<void>> = [() => relay.close(), () => m1.close(), () => m2.close()];
  try {
    const { creator } = await loadOrCreateCreator(root, 'Interop Creator', 'about', await freePort());
    const ks = await startKeyServer({ outDir: creatorDir(root, creator.slug), mintUrl: MINT, port: creator.keyServerPort });
    closers.push(ks.close);
    await publishProfile(creator, pool, [m1.url, m2.url]);
    const pub = await publishVideo(creator, {
      generate: { source: 'testsrc2=size=320x180:rate=25', seconds: 8 },
      title: 'Interop clip',
      summary: 'for a client we did not write',
      hashtags: ['interop'],
      pricePerSegment: 2,
      mint: MINT,
      blossoms: [m1.url, m2.url],
      relays: pool,
      root,
    });

    // The announcement carries both forms: a plain HLS imeta (first) and the manifest imeta.
    const [ev] = (await pool.query([{ kinds: [KIND.video], authors: [pubkeyOf(creator.nostrSk)] }])).events;
    const imetas = ev!.tags.filter((t) => t[0] === 'imeta');
    assert.equal(imetas.length, 2);
    assert.ok(imetas[0]!.includes('m application/x-mpegURL'), 'HLS variant first, for NIP-71 players');
    const v = parseVideo(ev!)!;
    assert.ok(v.hls && v.priceListed);
    const playlist = await fetch(v.hls.urls[1]!);
    assert.equal(playlist.headers.get('content-type'), HLS_BLOB_TYPE);
    const text = await playlist.text();
    assert.equal(sha256Hex(new TextEncoder().encode(text)), v.hls.sha256);
    assert.doesNotMatch(text, /127\.0\.0\.1:\d+\/[0-9a-f]{64}/, 'segments are relative hashes, so any mirror serves the same playlist');

    // 1. Our form, read by the independent client (HLS playlist checked against the manifest).
    const out1 = join(root, 'one.ts');
    const first = await client(['--relay', relay.url, '--t', 'interop', '--out', out1]);
    assert.equal(first.summary.contentId, pub.contentId);
    assert.equal(first.summary.usedHls, true);
    assert.equal(first.summary.paid, first.summary.segments * 2);
    assert.equal(ks.stats.keysSold, first.summary.segments);
    assert.match(first.log, /HLS playlist from .* agrees with the manifest/);
    t.diagnostic(first.log);

    // What it decrypted is the video: every plaintext hash, and ffprobe reads it.
    const signed = JSON.parse(await readFile(join(creatorDir(root, creator.slug), 'public', pub.contentId, 'manifest.json'), 'utf8')) as SignedManifest;
    const check = verifyManifest(signed);
    assert.ok(check.ok);
    const probe = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-of', 'json', out1]).catch(() => undefined);
    t.diagnostic(probe ? `ffprobe: ${probe.stdout.replace(/\s+/g, ' ')}` : 'ffprobe not found: playback check skipped');
    if (probe) {
      const streams = (JSON.parse(probe.stdout) as { streams: { codec_type: string; width?: number }[] }).streams;
      assert.ok(streams.some((s) => s.codec_type === 'video' && s.width === 320), 'a playable 320-wide video stream');
    }

    // 2. The draft's minimal form: only the manifest imeta, its URL dead, no
    //    ppk-* tags. The client falls back to the author's BUD-03 servers;
    //    our parser still reads the event, with the price left to the manifest.
    const dead = `http://127.0.0.1:${await freePort()}`;
    const minimal = sign(
      {
        kind: KIND.video,
        created_at: ev!.created_at + 1,
        content: 'minimal form',
        tags: [
          ['d', pub.contentId],
          ['title', 'Interop clip'],
          ['t', 'interop-min'],
          ['imeta', `url ${dead}/${pub.manifestSha256}.json`, `x ${pub.manifestSha256}`, `m ${PPK_MANIFEST_MIME}`],
        ],
      },
      creator.nostrSk,
    );
    assert.ok([...(await pool.publish(minimal)).values()].every((r) => r.ok));
    const vm = parseVideo(minimal)!;
    assert.equal(vm.priceListed, false);
    assert.equal(vm.hls, undefined);
    const out2 = join(root, 'two.ts');
    const second = await client(['--relay', relay.url, '--t', 'interop-min', '--out', out2]);
    assert.equal(second.summary.usedHls, false);
    assert.equal(second.summary.paid, second.summary.segments * 2);
    assert.match(second.log, /manifest from http:\/\/127\.0\.0\.1:\d+: sha256 matches/);
    assert.deepEqual(await readFile(out2), await readFile(out1), 'same plaintext either way');
    t.diagnostic(second.log);

    // 3. A client that will not pay more than the signed price walks away before paying.
    const sold = ks.stats.keysSold;
    await assert.rejects(client(['--relay', relay.url, '--t', 'interop-min', '--max-price', '1', '--out', join(root, 'three.ts')]), /more than --max-price/);
    assert.equal(ks.stats.keysSold, sold);
  } finally {
    pool.close();
    for (const c of closers.reverse()) await c().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});
