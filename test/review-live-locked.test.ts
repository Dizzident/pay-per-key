/**
 * Review (live): in locked mode a KeySession prepays a batch of proofs locked
 * to the creator: for a video, the rest of the video (as far as the budget
 * goes); for a stream, left() is Infinity, so the whole budget. Nothing in
 * the app or the session ever refunds what is left in the purse (it lives in
 * memory only), so a viewer who watches a few segments of a stream loses the
 * rest of the budget: the creator cannot redeem the unspent proofs either.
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
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { KeySession } from '../src/web/session.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('review: a live stream watched in locked mode (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-live-locked-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', locked: { privkey: newSecpKey().sk } });
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
  });
  after(async () => {
    await ks.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
  });

  it('three segments watched, then the viewer leaves: no more than those keys (and fees) leave the wallet', { timeout: 90_000 }, async () => {
    const creator = generateCreatorKeys();
    const streamId = randomBytes(16).toString('hex');
    const body: LiveStart = { version: 1, type: 'live-start', streamId, title: 'locked', creator: creator.publicKey, keyServer: ks.url, unit: 'sat', mints: [MINT], startedAt: new Date().toISOString(), segmentSeconds: 2, price: 1 };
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

    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(60);
    const before = wallet.balance;
    const m = liveManifest(body);
    const prepaid: number[] = [];
    // The app's default budget (tube app: store.get('budget', 40)).
    const s = new KeySession(m, `${files.url}/content/${streamId}/start.json`, wallet, { live: true, budget: 40, mode: 'locked', onEvent: (e) => void (e.type === 'prepaid' && prepaid.push(e.count)) });
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 150)); // segments are made seconds apart (the key server re-reads keys at most every 100 ms)
      s.extend(liveSegment(await make(i), body));
      await s.buyKey(i);
    }
    // The viewer leaves (in the app: cleanup -> settleViewing; with no channel, nothing else happens).
    await s.settleChannels();
    s.pageGone();
    const lost = before - wallet.balance;
    // Fixed: no batch is prepaid for a stream (each key is paid on its own, as in per-segment mode; the app
    // pays a stream by channel instead). Nothing is left locked to the creator.
    assert.deepEqual(prepaid, [], 'no locked batch prepaid for a stream');
    assert.equal(s.purse?.proofs.length ?? 0, 0, 'no locked proofs left behind');
    // Each key a payment of its own: its price and the mint's fee for that payment (at most 2 sat here).
    assert.ok(lost <= 3 * (1 + 2), `3 keys at 1 sat cost the wallet ${lost} sat (prepaid batches: ${prepaid.join(', ')}; ${s.purse?.proofs.length ?? 0} locked proofs left in a purse nothing refunds)`);
  });
});
