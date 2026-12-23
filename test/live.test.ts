/**
 * Live streams, Phase 1 (docs/plans/LIVE_PLAN.md): the signed records, the
 * live packager, and the key server's handling of a stream (keys made after
 * it first loaded the stream; the window of entries).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson } from '../src/lib/canonical.ts';
import { decryptSegment, generateCreatorKeys, sha256Hex, signEd25519 } from '../src/lib/crypto.ts';
import { LIVE_TAIL, livePlaylist, liveManifest, liveSegment, verifyLiveEnd, verifyLiveEntry, verifyLiveStart, type LiveEntry, type LiveStart, type LiveWindow, type Signed } from '../src/lib/live.ts';
import { startLive } from '../src/lib/live-packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

const creator = generateCreatorKeys();
const sign = <T>(body: T, k = creator): Signed<T> => ({ body, signature: signEd25519(canonicalJson(body), k.privateKeyPem) });
const start: LiveStart = {
  version: 1,
  type: 'live-start',
  streamId: 'ab'.repeat(16),
  title: 'test stream',
  creator: creator.publicKey,
  keyServer: 'http://127.0.0.1:1',
  unit: 'sat',
  mints: [MINT],
  startedAt: new Date().toISOString(),
  segmentSeconds: 2,
  price: 1,
};
const entry = (index: number): LiveEntry => ({ type: 'live-entry', streamId: start.streamId, index, duration: 2, iv: '0'.repeat(32), cipherSha256: 'c'.repeat(64), plainSha256: 'd'.repeat(64), madeAt: Math.floor(Date.now() / 1000) });

describe('live records', () => {
  it('a start, its entries and its end check out when the creator signed them', () => {
    assert.ok(verifyLiveStart(sign(start), creator.publicKey).ok);
    assert.ok(verifyLiveEntry(sign(entry(0)), start).ok);
    assert.ok(verifyLiveEnd(sign({ type: 'live-end' as const, streamId: start.streamId, segments: 1, endedAt: start.startedAt }), start).ok);
  });

  it('an altered entry, one signed by another key, or one of another stream is refused', () => {
    const altered = sign(entry(0));
    altered.body = { ...altered.body, cipherSha256: 'e'.repeat(64) };
    assert.deepEqual(verifyLiveEntry(altered, start), { ok: false, reason: 'bad signature' });
    assert.deepEqual(verifyLiveEntry(sign(entry(0), generateCreatorKeys()), start), { ok: false, reason: 'bad signature' });
    assert.deepEqual(verifyLiveEntry(sign({ ...entry(0), streamId: 'cd'.repeat(16) }), start), { ok: false, reason: 'entry of another stream' });
  });

  it("a signature over one kind of record does not pass for another", () => {
    const e = sign(entry(0));
    assert.equal(verifyLiveStart(e as unknown as Signed<LiveStart>).ok, false);
    assert.equal(verifyLiveEnd(e as unknown as Signed<never>, start).ok, false);
    assert.equal(verifyLiveEntry(sign(start) as unknown as Signed<LiveEntry>, start).ok, false);
    assert.equal(verifyLiveStart(sign(start), generateCreatorKeys().publicKey).ok, false, 'pinned to another creator');
  });

  it('the playlist grows from the first entry the viewer has, and ends only once the end record is in', () => {
    const m = liveManifest(start);
    for (const i of [5, 6, 7]) m.segments[i] = liveSegment(entry(i), start);
    const open = livePlaylist(m, start, 5, false);
    assert.match(open, /#EXT-X-MEDIA-SEQUENCE:5\n/);
    assert.equal(open.match(/#EXTINF/g)?.length, 3);
    assert.doesNotMatch(open, /ENDLIST/);
    assert.match(open, new RegExp(`/content/${start.streamId}/key/7"`));
    assert.match(livePlaylist(m, start, 5, true), /#EXT-X-ENDLIST\n$/);
  });
});

describe('the live packager', () => {
  let root: string;
  before(async () => void (root = await mkdtemp(join(tmpdir(), 'ppk-live-'))));
  after(() => rm(root, { recursive: true, force: true }));

  it('cuts, keys and signs each segment as it is made, then ends the stream', { timeout: 60_000 }, async () => {
    const uploaded: number[] = [];
    const live = await startLive({ generateSeconds: 4, segmentSeconds: 1, title: 't', pricePerSegment: 1, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [MINT], creator, outDir: root, onSegment: async (s) => void uploaded.push(s.entry.index) });
    const t0 = Date.now();
    await live.firstSegment;
    const firstAt = Date.now() - t0;
    const end = await live.done;
    const tookMs = Date.now() - t0;
    assert.ok(firstAt < tookMs - 1000, `the first segment was out (${firstAt} ms) well before the stream ended (${tookMs} ms): it is live`);
    const w = JSON.parse(await readFile(join(live.publicDir, 'live.json'), 'utf8')) as LiveWindow;
    const s = verifyLiveStart(w.start, creator.publicKey);
    assert.ok(s.ok);
    assert.ok(w.entries.length >= 3, `${w.entries.length} segments`);
    assert.deepEqual(uploaded, w.entries.map((e) => e.body.index), 'every segment went to the uploader before its entry was shown');
    assert.equal(verifyLiveEnd(end, s.value).ok, true);
    assert.equal(end.body.segments, w.entries.length);
    const { keys } = JSON.parse(await readFile(join(live.privateDir, 'keys.json'), 'utf8')) as { keys: string[] };
    assert.equal(keys.length, w.entries.length);
    for (const [i, e] of w.entries.entries()) {
      const ok = verifyLiveEntry(e, s.value);
      assert.ok(ok.ok, `entry ${i}`);
      assert.equal(e.body.index, i);
      const cipher = await readFile(join(live.publicDir, `seg${String(i).padStart(5, '0')}.ts`));
      assert.equal(sha256Hex(cipher), e.body.cipherSha256);
      assert.equal(sha256Hex(decryptSegment(cipher, Buffer.from(keys[i]!, 'hex'), Buffer.from(e.body.iv, 'hex'))), e.body.plainSha256, `key ${i} decrypts segment ${i}`);
    }
  });

  it('stops when told, finishing the segment it is on', { timeout: 60_000 }, async () => {
    const live = await startLive({ segmentSeconds: 1, title: 't', pricePerSegment: 1, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [MINT], creator, outDir: root });
    await live.firstSegment;
    await live.stop();
    const end = await live.done;
    const w = JSON.parse(await readFile(join(live.publicDir, 'live.json'), 'utf8')) as LiveWindow;
    assert.ok(end.body.segments >= 1 && end.body.segments === w.entries.length && w.end, `ended after ${end.body.segments} segments`);
  });
});

describe('a key server selling a stream (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-live-ks-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:' });
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });

  it('sells keys made after it first loaded the stream, not those not made yet; serves the window by pages', { timeout: 60_000 }, async () => {
    const live = await startLive({ generateSeconds: 5, segmentSeconds: 1, title: 'on air', pricePerSegment: 2, unit: 'sat', keyServer: ks.url, mints: [MINT], creator, outDir: root });
    await live.firstSegment;
    const key = (i: number) => fetch(`${ks.url}/content/${live.streamId}/key/${i}`);
    assert.equal((await key(0)).status, 402, 'the first key is for sale (the stream is loaded now)');
    assert.equal((await key(50)).status, 404, 'a segment not made yet has no key');
    const end = await live.done;
    const last = end.body.segments - 1;
    await new Promise((r) => setTimeout(r, 150));
    const res = await key(last);
    assert.equal(res.status, 402, `key ${last}, made after the first sale, is for sale too`);
    assert.match(res.headers.get('X-Cashu') ?? '', /^creqA/);

    const all = (await (await fetch(`${ks.url}/live/${live.streamId}?from=0`)).json()) as LiveWindow;
    assert.deepEqual(all.entries.map((e) => e.body.index), [...Array(end.body.segments).keys()]);
    assert.equal(all.end?.body.segments, end.body.segments);
    const from2 = (await (await fetch(`${ks.url}/live/${live.streamId}?from=2`)).json()) as LiveWindow;
    assert.equal(from2.entries[0]?.body.index, 2);
    const tail = (await (await fetch(`${ks.url}/live/${live.streamId}`)).json()) as LiveWindow;
    assert.deepEqual(tail.entries.map((e) => e.body.index), all.entries.slice(-LIVE_TAIL).map((e) => e.body.index), 'without from: the newest few');
    assert.equal((await fetch(`${ks.url}/live/${'00'.repeat(16)}`)).status, 404);
  });
});

describe('going live on a relay and a mirror (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('announces the stream once its first segment can be watched, every segment on the mirror, then marks it ended', { timeout: 90_000 }, async () => {
    const { startBlossom } = await import('../src/tube/blossom.ts');
    const { startRelay } = await import('../src/tube/relay.ts');
    const { KIND, RelayPool, parseLive, pubkeyOf } = await import('../src/tube/nostr.ts');
    const { creatorDir, loadOrCreateCreator } = await import('../src/tube/publish.ts');
    const { goLive } = await import('../src/tube/live.ts');
    const root = await mkdtemp(join(tmpdir(), 'ppk-golive-'));
    const relay = await startRelay({ name: 'open relay' });
    const pool = new RelayPool([relay.url]);
    const mirror = await startBlossom({ name: 'Creator mirror', dir: join(root, 'mirror') });
    const { creator } = await loadOrCreateCreator(root, 'Live Test', '', 17621);
    const ks = await startKeyServer({ outDir: creatorDir(root, creator.slug), mintUrl: MINT, stateFile: ':memory:', port: creator.keyServerPort });
    try {
      const live = await goLive(creator, { generate: { seconds: 4 }, segmentSeconds: 1, title: 'Live test', summary: 'on air', hashtags: ['test'], pricePerSegment: 1, mint: MINT, blossoms: [mirror.url], relays: pool, root });
      const announcement = async () => {
        const evs = (await pool.query([{ kinds: [KIND.live], authors: [pubkeyOf(creator.nostrSk)] }])).events;
        assert.equal(evs.length, 1, 'one announcement per stream (replaceable)');
        return parseLive(evs[0]!)!;
      };
      await live.announced;
      const on = await announcement();
      assert.equal(on.status, 'live');
      assert.equal(on.d, live.streamId);
      assert.equal(on.keyServer, ks.url);
      assert.ok(on.image, 'a preview frame');
      const startBytes = new Uint8Array(await (await fetch(on.startUrls[0]!)).arrayBuffer());
      assert.equal(sha256Hex(startBytes), on.startSha256, 'the mirror serves the start record the announcement pins');
      const start = verifyLiveStart(JSON.parse(new TextDecoder().decode(startBytes)) as Signed<LiveStart>, creator.manifestKeys.publicKey);
      assert.ok(start.ok && start.value.streamId === live.streamId);

      const { segments } = await live.done;
      const off = await announcement();
      assert.equal(off.status, 'ended');
      assert.ok(off.ends && off.ends >= off.starts);
      const w = (await (await fetch(`${ks.url}/live/${live.streamId}?from=0`)).json()) as LiveWindow;
      assert.equal(w.entries.length, segments);
      for (const e of w.entries) {
        const bytes = new Uint8Array(await (await fetch(`${mirror.url}/${e.body.cipherSha256}.ts`)).arrayBuffer());
        assert.equal(sha256Hex(bytes), e.body.cipherSha256, `segment ${e.body.index} is on the mirror`);
      }
    } finally {
      await ks.close();
      await mirror.close();
      pool.close();
      await relay.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
