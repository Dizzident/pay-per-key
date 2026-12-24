/**
 * Review (live): the app passes its per-viewing budget (default 40 sat,
 * app.ts `store.get('budget', 40)`) to a stream's KeySession. A stream has no
 * end to bound it, so every live viewing that lasts long enough stops at
 * budget / price keys: at the demo's 1 sat per 2-s segment, 80 s after
 * joining. Nothing in docs/LIVE.md or the watch page says so. (And the
 * point where it stops shows the key server the viewer's budget, a lasting
 * setting, whenever it is not the default.)
 *
 * Fixed (C1): the budget still bounds a viewing (it is the viewer's cap),
 * but the page says how long it lasts, and at the budget offers to keep
 * watching, as a new viewing (scripts/live-smoke.ts checks the page). Here:
 * the session stops exactly at the budget, spends nothing past it, and its
 * channel settles with the change back.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { canonicalJson } from '../src/lib/canonical.ts';
import { encryptSegment, generateCreatorKeys, sha256Hex, signEd25519 } from '../src/lib/crypto.ts';
import { liveManifest, liveSegment, type LiveEntry, type LiveStart } from '../src/lib/live.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer, type ChannelPayerOptions } from '../src/lib/channel-payer.ts';
import { KeySession } from '../src/web/session.ts';
/** Change swept at the close: these tests check the wallet right after a settle (the default sweeps later: review 2026-12-23, item 6). */
const SWEEP_NOW: ChannelPayerOptions = { changeDelaySec: [0, 0] };

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const memoryStore = (): ProofStore => {
  const items = new Map<string, string>();
  let single: string | null = null;
  return {
    load: async () => single,
    save: async (d) => void (single = d || null),
    entries: { all: () => new Map(items), get: (id) => items.get(id) ?? null, set: (id, d) => void items.set(id, d), remove: (id) => void items.delete(id) },
  };
};

describe('review: a long live viewing at the default budget (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-live-budget-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
  });
  after(async () => {
    await ks.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
  });

  it('stops at the budget, spends nothing past it, and settles with the change back', { timeout: 120_000 }, async () => {
    const creator = generateCreatorKeys();
    const streamId = randomBytes(16).toString('hex');
    const body: LiveStart = { version: 1, type: 'live-start', streamId, title: 'long', creator: creator.publicKey, keyServer: ks.url, unit: 'sat', mints: [MINT], startedAt: new Date().toISOString(), segmentSeconds: 2, price: 1 };
    await mkdir(join(root, 'public', streamId), { recursive: true });
    await mkdir(join(root, 'private', streamId), { recursive: true });
    await writeFile(join(root, 'public', streamId, 'start.json'), JSON.stringify({ body, signature: signEd25519(canonicalJson(body), creator.privateKeyPem) }));
    // 41 segments made already (the viewer is a minute and a half into the stream).
    const keys: string[] = [];
    const entries: LiveEntry[] = [];
    for (let index = 0; index < 41; index++) {
      const plain = randomBytes(500);
      const k = randomBytes(16);
      const iv = randomBytes(16);
      const cipher = encryptSegment(plain, k, iv);
      await writeFile(join(root, 'public', streamId, `seg${String(index).padStart(5, '0')}.ts`), cipher);
      keys.push(k.toString('hex'));
      entries.push({ type: 'live-entry', streamId, index, duration: 2, iv: iv.toString('hex'), cipherSha256: sha256Hex(cipher), plainSha256: sha256Hex(plain), madeAt: Math.floor(Date.now() / 1000) });
    }
    await writeFile(join(root, 'private', streamId, 'keys.json'), JSON.stringify({ contentId: streamId, keys }));

    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(150);
    const payer = await ChannelPayer.load(wallet, memoryStore(), SWEEP_NOW);
    const m = liveManifest(body);
    let stopped: string | undefined;
    const s = new KeySession(m, `${files.url}/content/${streamId}/start.json`, wallet, { live: true, budget: 40, mode: 'channel', channels: payer, onEvent: (e) => void (e.type === 'stopped' && (stopped = e.reason)) });
    for (const e of entries) {
      s.extend(liveSegment(e, body));
      await s.buyKey(e.index).catch(() => undefined);
      if (stopped) break;
    }
    const before = 150;
    const settled = await s.settleChannels();
    assert.match(stopped ?? '', /\bbudget of 40 sat reached/, `stopped: ${stopped}`); // (as app.ts recognises it)
    assert.equal(s.keys.size, 40, 'every key the budget covers, and no more');
    assert.equal(s.spent, 40);
    assert.equal(settled.closed, 3, 'its three channels closed (16 + 16 + 8 keys)');
    assert.deepEqual(payer.list(), []);
    const paid = before - wallet.balance;
    assert.ok(paid >= 40 && paid <= 40 + 3 * 4, `paid ${paid} sat for 40 keys and the fees of 3 channels: the change came back`);
  });
});
