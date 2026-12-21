import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytesToHex, sha256Hex } from '../src/lib/iso.ts';
import { verifyManifest, type SignedManifest } from '../src/lib/manifest.ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { startBlossom } from '../src/tube/blossom.ts';
import { KIND, RelayPool, blossomAuth, parseVideo, pubkeyOf, sign, uploadBlob } from '../src/tube/nostr.ts';
import { loadOrCreateCreator, publishProfile, publishVideo } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';

const newSk = () => bytesToHex(generateSecretKey());

test('relays: signature checks, replaceable events, search, and one relay refusing an author', async () => {
  const alice = newSk();
  const mallory = newSk();
  const a = await startRelay({ name: 'A' });
  const b = await startRelay({ name: 'B', blockedAuthors: [pubkeyOf(mallory)] });
  const pool = new RelayPool([a.url, b.url]);
  try {
    const v1 = sign({ kind: KIND.profile, content: '{"name":"Alice v1"}', tags: [], created_at: 1000 }, alice);
    const v2 = sign({ kind: KIND.profile, content: '{"name":"Alice v2"}', tags: [], created_at: 2000 }, alice);
    for (const ev of [v1, v2]) for (const r of (await pool.publish(ev)).values()) assert.equal(r.ok, true);
    const profiles = await pool.query([{ kinds: [KIND.profile], authors: [pubkeyOf(alice)] }]);
    assert.deepEqual(profiles.events.map((e) => e.content), ['{"name":"Alice v2"}'], 'only the newest profile is kept');

    const note = sign({ kind: 1, content: 'Mandelbrot zoom tonight', tags: [['t', 'math']] }, mallory);
    const res = await pool.publish(note);
    assert.equal(res.get(a.url)!.ok, true);
    assert.equal(res.get(b.url)!.ok, false);
    assert.match(res.get(b.url)!.message, /^blocked:/);
    const found = await pool.query([{ kinds: [1], search: 'mandelbrot' }]);
    assert.equal(found.events.length, 1);
    assert.deepEqual(found.seenOn.get(note.id), [a.url], 'still found, on the relay that carries it');
    assert.equal((await pool.query([{ kinds: [1], search: 'julia' }])).events.length, 0);
    assert.equal((await pool.query([{ kinds: [1], '#t': ['math'] }])).events.length, 1);

    // A relay cannot forge events: tampered content fails signature checks.
    const forged = { ...note, content: 'something else' };
    const ws = new WebSocket(a.url);
    const reply = await new Promise<unknown[]>((resolve) => {
      ws.onopen = () => ws.send(JSON.stringify(['EVENT', forged]));
      ws.onmessage = (m) => resolve(JSON.parse(String(m.data)) as unknown[]);
    });
    ws.close();
    assert.equal(reply[2], false);
  } finally {
    pool.close();
    await a.close();
    await b.close();
  }
});

test('blossom: signed uploads only, hash-addressed reads, takedowns are visible as 451', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-blossom-'));
  const sk = newSk();
  const censored = newSk();
  const srv = await startBlossom({ name: 'M', dir, takenDown: [pubkeyOf(censored)] });
  try {
    const bytes = new TextEncoder().encode('encrypted segment bytes');
    const sha = sha256Hex(bytes);
    const desc = await uploadBlob(srv.url, bytes, 'video/mp2t', sha, sk);
    assert.equal(desc.sha256, sha);
    const got = new Uint8Array(await (await fetch(`${srv.url}/${sha}`)).arrayBuffer());
    assert.equal(sha256Hex(got), sha);

    const put = (auth?: string) => fetch(`${srv.url}/upload`, { method: 'PUT', body: new TextEncoder().encode('other'), headers: auth ? { Authorization: auth } : {} });
    assert.equal((await put()).status, 401, 'no authorization');
    assert.equal((await put(blossomAuth(sk, sha, 'x'))).status, 401, 'authorization names a different blob');
    const expired = sign({ kind: KIND.blossomAuth, content: '', tags: [['t', 'upload'], ['expiration', '1']] }, sk);
    assert.equal((await put(`Nostr ${Buffer.from(JSON.stringify(expired)).toString('base64')}`)).status, 401, 'expired');

    const other = new TextEncoder().encode('a censored creator');
    const otherSha = sha256Hex(other);
    await uploadBlob(srv.url, other, 'video/mp2t', otherSha, censored);
    const r = await fetch(`${srv.url}/${otherSha}`);
    assert.equal(r.status, 451);
    assert.equal(r.headers.get('X-Reason'), 'removed by this host');
  } finally {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('publish then discover: announcement on relays, manifest and segments from any mirror, all verifiable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ppk-tube-'));
  const a = await startRelay({ name: 'A' });
  const b = await startRelay({ name: 'B' });
  const m1 = await startBlossom({ name: 'M1', dir: join(root, 'm1') });
  const m2 = await startBlossom({ name: 'M2', dir: join(root, 'm2') });
  const pool = new RelayPool([a.url, b.url]);
  try {
    const { creator } = await loadOrCreateCreator(root, 'Test Creator', 'about me', 17201);
    await publishProfile(creator, pool, [m1.url, m2.url]);
    const pub = await publishVideo(creator, {
      generate: { source: 'testsrc2=size=320x180:rate=25', seconds: 8 },
      title: 'Discoverable test',
      summary: 'A short clip',
      hashtags: ['Testing'],
      pricePerSegment: 2,
      mint: 'http://127.0.0.1:3338',
      blossoms: [m1.url, m2.url],
      relays: pool,
      root,
    });
    assert.ok([...pub.relays.values()].every((r) => r.ok));

    // A viewer who knows nothing but the relay URLs:
    const viewer = new RelayPool([b.url]);
    const found = await viewer.query([{ kinds: [KIND.video], '#t': ['testing'] }]);
    viewer.close();
    assert.equal(found.events.length, 1);
    const v = parseVideo(found.events[0]!)!;
    assert.equal(v.title, 'Discoverable test');
    assert.equal(v.price.amount, 2);
    assert.equal(v.pubkey, pubkeyOf(creator.nostrSk));
    assert.deepEqual(v.manifestUrls.map((u) => new URL(u).origin), [m1.url, m2.url]);

    // The manifest from the second mirror is the one the announcement pins, and it is signed.
    const bytes = new Uint8Array(await (await fetch(v.manifestUrls[1]!)).arrayBuffer());
    assert.equal(sha256Hex(bytes), v.manifestSha256);
    const check = verifyManifest(JSON.parse(new TextDecoder().decode(bytes)) as SignedManifest);
    assert.ok(check.ok);
    if (!check.ok) return;
    assert.equal(check.manifest.keyServer, v.keyServer);
    for (const s of check.manifest.segments) {
      const seg = new Uint8Array(await (await fetch(`${m1.url}/${s.cipherSha256}`)).arrayBuffer());
      assert.equal(sha256Hex(seg), s.cipherSha256);
    }
    const thumb = await fetch(v.thumbnails[0]!);
    assert.equal(thumb.headers.get('content-type'), 'image/jpeg');
  } finally {
    pool.close();
    await Promise.all([a.close(), b.close(), m1.close(), m2.close()]);
    await rm(root, { recursive: true, force: true });
  }
});
