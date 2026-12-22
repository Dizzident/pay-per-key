/** The demo Blossom server against BUD-01, BUD-02 and BUD-11, and the NIP-71 forms of a video (GAPS D7): what an outside client relies on. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex, sha256Hex } from '../src/lib/iso.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { KIND, blossomAuth, sign } from '../src/tube/nostr.ts';

test('blossom: BUD-01/02/11 behaviour other clients rely on', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-bud-'));
  const sk = bytesToHex(generateSecretKey());
  const srv = await startBlossom({ name: 'B', dir });
  const put = (body: Uint8Array<ArrayBuffer>, headers: Record<string, string>) => fetch(`${srv.url}/upload`, { method: 'PUT', body, headers });
  try {
    const bytes = new TextEncoder().encode('0123456789abcdef');
    const sha = sha256Hex(bytes);

    // BUD-11: base64url, no padding.
    const auth = blossomAuth(sk, sha, 'blob');
    assert.match(auth, /^Nostr [A-Za-z0-9_-]+$/);

    // BUD-02: 201 when stored, 200 when already there; descriptor url has an extension.
    const first = await put(bytes, { Authorization: auth, 'Content-Type': 'application/x-mpegurl', 'X-SHA-256': sha });
    assert.equal(first.status, 201);
    const desc = (await first.json()) as { url: string; sha256: string; size: number; type: string };
    assert.equal(desc.url, `${srv.url}/${sha}.m3u8`);
    assert.equal(desc.size, 16);
    assert.equal((await put(bytes, { Authorization: auth, 'Content-Type': 'application/x-mpegurl' })).status, 200);
    const odd = new TextEncoder().encode('odd');
    const oddDesc = (await (await put(odd, { Authorization: blossomAuth(sk, sha256Hex(odd), 'odd'), 'Content-Type': 'application/x-thing' })).json()) as { url: string };
    assert.match(oddDesc.url, /\.bin$/, 'unknown types still get an extension');

    // BUD-02: X-SHA-256 that does not match the body is a conflict.
    assert.equal((await put(odd, { Authorization: blossomAuth(sk, sha256Hex(odd), 'odd'), 'X-SHA-256': sha })).status, 409);

    // BUD-11: a `server` tag scopes the token to named domains.
    const other = new TextEncoder().encode('scoped');
    const otherSha = sha256Hex(other);
    const scoped = (domain: string) => {
      const ev = sign({ kind: KIND.blossomAuth, content: '', tags: [['t', 'upload'], ['x', otherSha], ['server', domain], ['expiration', String(Math.floor(Date.now() / 1000) + 60)]] }, sk);
      return `Nostr ${Buffer.from(JSON.stringify(ev)).toString('base64url')}`;
    };
    assert.equal((await put(other, { Authorization: scoped('cdn.example.com') })).status, 401);
    assert.equal((await put(other, { Authorization: scoped('127.0.0.1') })).status, 201);

    // BUD-01: any extension, Range requests, OPTIONS discovery, 405 with Allow.
    const got = await fetch(`${srv.url}/${sha}.ts`);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('accept-ranges'), 'bytes');
    const part = await fetch(`${srv.url}/${sha}`, { headers: { Range: 'bytes=4-7' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 4-7/16');
    assert.equal(await part.text(), '4567');
    assert.equal(await (await fetch(`${srv.url}/${sha}`, { headers: { Range: 'bytes=-3' } })).text(), 'def');
    assert.equal((await fetch(`${srv.url}/${sha}`, { headers: { Range: 'bytes=99-' } })).status, 416);

    const blobOpts = await fetch(`${srv.url}/${sha}`, { method: 'OPTIONS' });
    assert.equal(blobOpts.status, 204);
    assert.equal(blobOpts.headers.get('allow'), 'GET, HEAD, OPTIONS');
    assert.match(blobOpts.headers.get('access-control-expose-headers') ?? '', /\bAllow\b/);
    assert.equal((await fetch(`${srv.url}/upload`, { method: 'OPTIONS' })).headers.get('allow'), 'PUT, OPTIONS');
    const del = await fetch(`${srv.url}/${sha}`, { method: 'DELETE' });
    assert.equal(del.status, 405);
    assert.equal(del.headers.get('allow'), 'GET, HEAD, OPTIONS');
    assert.equal((await fetch(`${srv.url}/upload`, { method: 'GET' })).status, 405);
  } finally {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('NIP-71 forms (offline): HLS playlists by relative hash, and both event forms parse', async () => {
  const { blossomPlaylists } = await import('../src/lib/blossom-hls.ts');
  const { parseVideo, videoEvent } = await import('../src/tube/nostr.ts');
  const seg = (i: number, c: string) => ({ index: i, uri: `seg${i}.ts`, duration: 4, iv: c.repeat(32), cipherSha256: c.repeat(64), plainSha256: 'f'.repeat(64), price: 1 });
  const m = {
    version: 1 as const, contentId: '0'.repeat(32), title: 't', creator: 'x', keyServer: 'https://keys.example', unit: 'sat', mints: ['https://mint.example'], createdAt: '2026-01-01T00:00:00Z',
    segments: [seg(0, 'a'), seg(1, 'b')],
  };
  const one = blossomPlaylists(m);
  assert.equal(one.blobs.length, 1);
  assert.match(one.entry.text, new RegExp(`^${'a'.repeat(64)}\\.ts$`, 'm'), 'segment URIs are bare relative hashes');
  assert.match(one.entry.text, /URI="https:\/\/keys\.example\/content\/0{32}\/key\/1",IV=0x(b){32}/);
  assert.equal(one.entry.sha256, sha256Hex(one.entry.bytes));

  const withAbr = blossomPlaylists({ ...m, video: { width: 640, height: 360, bandwidth: 900_000 }, renditions: [{ width: 320, height: 180, bandwidth: 300_000, segments: [0, 1].map((i) => ({ uri: `r${i}`, iv: 'c'.repeat(32), cipherSha256: String(i).repeat(64), plainSha256: 'e'.repeat(64) })) }] });
  assert.equal(withAbr.blobs.length, 3, 'two media playlists and a master');
  assert.match(withAbr.entry.text, new RegExp(`RESOLUTION=320x180\\n${withAbr.blobs[1]!.sha256}\\.m3u8`));

  const sk = bytesToHex(generateSecretKey());
  const base = { contentId: m.contentId, title: 't', summary: '', hashtags: [], duration: 8, manifestSha256: '9'.repeat(64), manifestUrls: ['https://b1/' + '9'.repeat(64) + '.json'], thumbnailUrls: [], dim: '640x360', price: { amount: 1, unit: 'sat', perSeconds: 4 }, keyServer: m.keyServer, mint: m.mints[0]! };
  const ours = parseVideo(sign({ ...videoEvent({ ...base, hls: { sha256: one.entry.sha256, urls: ['https://b1/x.m3u8', 'https://b2/x.m3u8'] } }) }, sk))!;
  assert.deepEqual(ours.hls, { sha256: one.entry.sha256, urls: ['https://b1/x.m3u8', 'https://b2/x.m3u8'] });
  assert.equal(ours.priceListed, true);
  const old = parseVideo(sign(videoEvent(base), sk))!;
  assert.equal(old.hls, undefined, 'events from before the HLS form still parse');
  const minimal = parseVideo(sign({ kind: KIND.video, content: '', tags: [['d', m.contentId], ['title', 't'], ['imeta', `url ${base.manifestUrls[0]}`, `x ${base.manifestSha256}`, 'm application/vnd.pay-per-key.manifest+json']] }, sk))!;
  assert.equal(minimal.priceListed, false);
  assert.equal(minimal.manifestSha256, base.manifestSha256);
});
