/**
 * Review round 2 (17b5ac4, M3): the key server's single-flight, stat-versioned re-read of a stream's
 * keys.json (keyserver.ts refreshKeys/load). Stress it harder than a stream does: each new key is written the
 * way the packager writes it (a temporary file renamed into place), and asked for at once by many viewers,
 * with no pause between keys, while other requests ask for keys that do not exist yet (the next one, and a
 * made-up one) and so keep a re-read in flight. A key that is in keys.json must never get a 404.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { canonicalJson } from '../src/lib/canonical.ts';
import { generateCreatorKeys, signEd25519 } from '../src/lib/crypto.ts';
import type { LiveStart, Signed } from '../src/lib/live.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('review round 2: re-reading a stream\'s keys (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-live2-keys-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:' });
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });

  it('a key just renamed into keys.json is sold to every viewer asking for it, under a flood of unknown indexes', { timeout: 120_000 }, async () => {
    const creator = generateCreatorKeys();
    const streamId = randomBytes(16).toString('hex');
    const body: LiveStart = { version: 1, type: 'live-start', streamId, title: 'race2', creator: creator.publicKey, keyServer: ks.url, unit: 'sat', mints: [MINT], startedAt: new Date().toISOString(), segmentSeconds: 2, price: 1 };
    const start: Signed<LiveStart> = { body, signature: signEd25519(canonicalJson(body), creator.privateKeyPem) };
    await mkdir(join(root, 'public', streamId), { recursive: true });
    await mkdir(join(root, 'private', streamId), { recursive: true });
    await writeFile(join(root, 'public', streamId, 'start.json'), JSON.stringify(start));
    const keys: string[] = [];
    const file = join(root, 'private', streamId, 'keys.json');
    const store = async () => {
      const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`; // as live-packager.ts writeAtomic
      await writeFile(tmp, JSON.stringify({ contentId: streamId, keys }), { mode: 0o600 });
      await rename(tmp, file);
    };
    keys.push(randomBytes(16).toString('hex'));
    await store();
    const key = (i: number) => fetch(`${ks.url}/content/${streamId}/key/${i}`).then(async (r) => (await r.arrayBuffer(), r.status));
    assert.equal(await key(0), 402);

    // Unknown indexes asked for all along: each keeps a re-read of keys.json in flight.
    let flooding = true;
    let junk = 0;
    const flood = (async () => {
      while (flooding) {
        await Promise.all([key(999_999), key(keys.length), key(keys.length + 1)]);
        junk += 3;
      }
    })();
    const bad: string[] = [];
    for (let i = 1; i <= 80; i++) {
      keys.push(randomBytes(16).toString('hex'));
      await store();
      const statuses = await Promise.all(Array.from({ length: 25 }, () => key(i)));
      const counts = statuses.reduce<Record<number, number>>((a, s) => ((a[s] = (a[s] ?? 0) + 1), a), {});
      if (counts[402] !== 25) bad.push(`key ${i}: ${JSON.stringify(counts)}`);
    }
    flooding = false;
    await flood;
    assert.deepEqual(bad, [], `requests for keys that are in keys.json answered otherwise (${junk} requests for unknown keys meanwhile)`);
  });
});
