/**
 * Audit FS6: a key server that never answers a channel's close cannot hold
 * the viewing's settle, and so its lock, for the page's life. The payer
 * gives up on it after its timeout, asks the mint, and leaves what is left
 * for a later settle; the viewing's lock is let go. Needs the test mint.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { liveViewings } from '../src/lib/viewing-lock.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession } from '../src/web/session.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('a key server that never answers a close (audit FS6; needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-channel-timeout-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', ohttp: false, referralEpochSec: 0, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'fs6' });
  });
  after(async () => {
    await ks?.close();
    await files?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('the settle gives up on it after the timeout and lets the viewing’s lock go; a later settle closes the channel', async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(64);
    const payer = await ChannelPayer.load(wallet, undefined, { timeoutMs: 1000 });
    const s = new KeySession({ ...video.signed.manifest, keyServer: ks.url }, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined });
    await s.buyKey(0);
    assert.equal((await liveViewings())?.size, 1, 'the viewing holds its lock');

    // The key server takes the close and never answers (until the payer gives up).
    const native = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith(ks.url) || !url.endsWith('/close')) return native(input, init);
      asked++;
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    }) as typeof fetch;
    const t0 = Date.now();
    let r: Awaited<ReturnType<KeySession['settleChannels']>>;
    try {
      r = await s.settleChannels();
    } finally {
      globalThis.fetch = native;
    }
    const took = Date.now() - t0;
    assert.equal(asked, 2, 'the close, sent twice as a give-away is (audit S5), unanswered both times');
    assert.ok(took < 6000, `the settle ended ${took} ms later`);
    assert.equal(r.closed, 0, 'not closed: the key server never answered, and the mint has no close');
    assert.equal((await liveViewings())?.size, 0, 'the viewing’s lock is let go');

    // What is left is for a later settle ("Close all"): the key server answers now.
    // (Asked again if a busy test machine takes longer than this payer's one second to answer: the app's is 30 s.)
    let later = await payer.settle();
    for (let i = 0; i < 10 && !later.closed; i++) later = await payer.settle();
    assert.equal(later.closed, 1);
    assert.ok(later.returned > 0);
  });
});
