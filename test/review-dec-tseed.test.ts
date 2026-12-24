/**
 * Adversarial review of token-paid seeders (branch tseed, merged in
 * review-dec). Each test asserts what should hold; a failure is a finding.
 *
 * A seeder is anyone who posts a seed offer on Nostr, so a viewer with
 * "In Per-segment mode too" on can be sent to a malicious one. In channel
 * mode a seeder that keeps a payment and serves nothing gets it once: the
 * next payment re-signs the same balance (ChannelPayer.buy). With tokens,
 * every attempt is a fresh token.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { PaymentRequest } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder as startFiles } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { busyMirror } from './lib/blobs.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
};
const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));

/**
 * A seeder that asks for a token like any other (a valid NUT-18 402 at its
 * offer's price) and then, for a paid request, either keeps the token
 * (redeems it, answers 503 as if busy) or turns it away without redeeming
 * (503). Counts what it got.
 */
function badSeeder(keep: boolean, thief: ViewerWallet) {
  const seen = { paidRequests: 0, redeemed: 0 };
  const server = createServer((req, res) => {
    const token = req.headers['x-cashu'];
    if (typeof token !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [MINT], undefined, true).toEncodedCreqA() }).end('payment required');
    seen.paidRequests++;
    if (!keep) return void res.writeHead(503, { 'X-Reason': 'busy: over upload capacity' }).end('busy');
    void thief.receive(token).then(
      () => (seen.redeemed++, res.writeHead(503, { 'X-Reason': 'busy: over upload capacity' }).end('busy')),
      () => res.writeHead(400).end('no'),
    );
  });
  return { server, seen };
}

describe('review-dec: token-paid seeders (needs the test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let busy: Awaited<ReturnType<typeof busyMirror>>;
  let video: PackageResult;
  let manifestUrl: string;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-rd-tseed-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'rd-tseed' });
    manifestUrl = `${files.url}/content/${video.contentId}/manifest.json`;
    busy = await busyMirror();
  });
  after(async () => {
    await busy?.close();
    await files?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('a seeder that keeps a token and answers busy is paid once per segment, not once per retry while the free mirrors are busy', { timeout: 120_000 }, async () => {
    const m = video.signed.manifest;
    const thief = await ViewerWallet.open(MINT);
    const bad = badSeeder(true, thief);
    const badUrl = await listen(bad.server);
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(60);
      const before = wallet.balance;
      const events: SessionEvent[] = [];
      // As the app: free mirrors busy (503), the one seeder offered is the thief. 8 s of patience by default (the app uses the 45 s default: RD_PATIENCE_MS=45000).
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: Number(process.env.RD_PATIENCE_MS ?? 8_000), onEvent: (e) => events.push(e),
        sources: (i) => [`${busy.url}/${m.segments[i]!.cipherSha256}`],
        seeders: () => [{ url: badUrl, price: 1 }],
      });
      await assert.rejects(s.buyKey(0));
      const lost = events.filter((e) => e.type === 'mirror' && /kept the token/.test(e.detail ?? '')).length;
      const cost = before - wallet.balance;
      console.log(`    one segment, free mirrors busy: the thief redeemed ${bad.seen.redeemed} tokens (${lost} "kept the token" events); viewer's wallet down ${cost} sat, session spent ${s.spent}, nothing served`);
      assert.ok(bad.seen.redeemed <= 1, `a seeder that kept one token and served nothing was paid again on every retry: ${bad.seen.redeemed} tokens for one segment (viewer down ${cost} sat, nothing served)`);
    } finally {
      await close(bad.server);
    }
  });

  it("a seeder that keeps a token is not paid again when the player retries the segment (as a channel's re-signed balance is not)", { timeout: 120_000 }, async () => {
    const m = video.signed.manifest;
    const thief = await ViewerWallet.open(MINT);
    const bad = badSeeder(true, thief);
    const badUrl = await listen(bad.server);
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(40);
      // Free mirrors unreachable (not busy): no patience loop; the player asks again, as hls.js retries a failed fragment.
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 0, onEvent: () => undefined,
        sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`],
        seeders: () => [{ url: badUrl, price: 1 }],
      });
      for (let r = 0; r < 4; r++) await assert.rejects(s.fetchCipher(0));
      assert.ok(bad.seen.redeemed <= 1, `four tries at one segment paid the seeder that kept the first token ${bad.seen.redeemed} times`);
    } finally {
      await close(bad.server);
    }
  });

  it("a seeder whose 402 invites a token and whose paid answer is always 503 (never redeeming) costs the viewer no more than one take-back's fees per segment", { timeout: 120_000 }, async () => {
    const m = video.signed.manifest;
    const thief = await ViewerWallet.open(MINT);
    const bad = badSeeder(false, thief);
    const badUrl = await listen(bad.server);
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(60);
      const before = wallet.balance;
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 8_000, onEvent: () => undefined,
        sources: (i) => [`${busy.url}/${m.segments[i]!.cipherSha256}`],
        seeders: () => [{ url: badUrl, price: 1 }],
      });
      await assert.rejects(s.buyKey(0));
      const cost = before - wallet.balance;
      console.log(`    one segment, 8 s of patience: ${bad.seen.paidRequests} tokens made and taken back; wallet down ${cost} sat in mint fees, session spent ${s.spent} (the budget never saw it)`);
      assert.equal(bad.seen.redeemed, 0);
      assert.ok(bad.seen.paidRequests <= 1, `the viewer made and took back a token ${bad.seen.paidRequests} times for one segment (${cost} sat of mint fees, uncounted by the budget: spent ${s.spent})`);
    } finally {
      await close(bad.server);
    }
  });
});
