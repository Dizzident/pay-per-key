/**
 * Review (live): the key server re-reads a stream's keys.json when a key it
 * does not know yet is asked for, at most every 100 ms. Requests that arrive
 * while that re-read is in flight see the old keys and get a 404 for a key
 * that exists. A viewer's KeySession treats a 404 as fatal (stop), so every
 * viewer who asks for a new segment's key at the same moment as another
 * viewer loses the stream.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { canonicalJson } from '../src/lib/canonical.ts';
import { generateCreatorKeys, signEd25519 } from '../src/lib/crypto.ts';
import type { LiveStart, Signed } from '../src/lib/live.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { encryptSegment, sha256Hex } from '../src/lib/crypto.ts';
import { liveManifest, liveSegment, type LiveEntry } from '../src/lib/live.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { KeySession } from '../src/web/session.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('review: concurrent requests for a just-made live key (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-live-race-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:' });
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });

  it('every viewer asking for a key that is in keys.json gets the 402, not a 404', async () => {
    const creator = generateCreatorKeys();
    const streamId = randomBytes(16).toString('hex');
    const body: LiveStart = { version: 1, type: 'live-start', streamId, title: 'race', creator: creator.publicKey, keyServer: ks.url, unit: 'sat', mints: [MINT], startedAt: new Date().toISOString(), segmentSeconds: 2, price: 1 };
    const start: Signed<LiveStart> = { body, signature: signEd25519(canonicalJson(body), creator.privateKeyPem) };
    await mkdir(join(root, 'public', streamId), { recursive: true });
    await mkdir(join(root, 'private', streamId), { recursive: true });
    await writeFile(join(root, 'public', streamId, 'start.json'), JSON.stringify(start));
    const keys = [randomBytes(16).toString('hex')];
    await writeFile(join(root, 'private', streamId, 'keys.json'), JSON.stringify({ contentId: streamId, keys }));
    const key = (i: number) => fetch(`${ks.url}/content/${streamId}/key/${i}`).then(async (r) => (await r.arrayBuffer(), r.status));

    // The stream is loaded (as on its first sale).
    assert.equal(await key(0), 402);
    // The packager makes segment 1: its key is stored before its entry is shown, as live-packager.ts does.
    await new Promise((r) => setTimeout(r, 150));
    keys.push(randomBytes(16).toString('hex'));
    await writeFile(join(root, 'private', streamId, 'keys.json'), JSON.stringify({ contentId: streamId, keys }));

    // Several viewers see entry 1 in the window and ask for its key at about the same time.
    const statuses = await Promise.all(Array.from({ length: 20 }, () => key(1)));
    const counts = statuses.reduce<Record<number, number>>((a, s) => ((a[s] = (a[s] ?? 0) + 1), a), {});
    assert.deepEqual(counts, { 402: 20 }, `statuses for a key that exists: ${JSON.stringify(counts)}`);
  });

  it('viewers of one stream buying the newest key at the same moment: none of them is stopped', { timeout: 90_000 }, async () => {
    const files = await startSeeder({ roots: { '/content': join(root, 'public') } });
    try {
      const creator = generateCreatorKeys();
      const streamId = randomBytes(16).toString('hex');
      const body: LiveStart = { version: 1, type: 'live-start', streamId, title: 'race', creator: creator.publicKey, keyServer: ks.url, unit: 'sat', mints: [MINT], startedAt: new Date().toISOString(), segmentSeconds: 2, price: 1 };
      await mkdir(join(root, 'public', streamId), { recursive: true });
      await mkdir(join(root, 'private', streamId), { recursive: true });
      await writeFile(join(root, 'public', streamId, 'start.json'), JSON.stringify({ body, signature: signEd25519(canonicalJson(body), creator.privateKeyPem) }));
      const keys: string[] = [];
      const make = async (index: number): Promise<LiveEntry> => {
        const plain = randomBytes(1000);
        const k = randomBytes(16);
        const iv = randomBytes(16);
        const cipher = encryptSegment(plain, k, iv);
        await writeFile(join(root, 'public', streamId, `seg${String(index).padStart(5, '0')}.ts`), cipher);
        keys.push(k.toString('hex'));
        await writeFile(join(root, 'private', streamId, 'keys.json'), JSON.stringify({ contentId: streamId, keys }));
        return { type: 'live-entry', streamId, index, duration: 2, iv: iv.toString('hex'), cipherSha256: sha256Hex(cipher), plainSha256: sha256Hex(plain), madeAt: Math.floor(Date.now() / 1000) };
      };
      const e0 = await make(0);
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(40);
      const viewers = Array.from({ length: 12 }, () => {
        const m = liveManifest(body);
        m.segments[0] = liveSegment(e0, body);
        const stops: string[] = [];
        const s = new KeySession(m, `${files.url}/content/${streamId}/start.json`, wallet, { live: true, budget: 5, mode: 'online', onEvent: (e) => void (e.type === 'stopped' && stops.push(e.reason)) });
        return { s, stops };
      });
      // Each has key 0 (the stream is loaded at the key server).
      for (const v of viewers) await v.s.buyKey(0);
      await new Promise((r) => setTimeout(r, 150));
      const e1 = await make(1);
      for (const v of viewers) v.s.extend(liveSegment(e1, body));
      await Promise.allSettled(viewers.map((v) => v.s.buyKey(1)));
      const stopped = viewers.flatMap((v) => v.stops);
      assert.deepEqual(stopped, [], `${stopped.length} of ${viewers.length} viewers stopped: ${stopped[0] ?? ''}`);
    } finally {
      await files.close();
    }
  });
});
