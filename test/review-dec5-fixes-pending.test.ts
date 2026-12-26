/**
 * Adversarial review of 2026344 (the round 5 fixes). A slow seeder is no
 * longer blamed the first time a retry finds its token spent. That also
 * covers a seeder that put the token into a Lightning payment (PENDING), which
 * no honest one does: it drips its bytes, and is then paid a second time
 * (review-dec4 1 had it paid once). Passes on 3a8a5f8.
 *
 * The mint's part is played by the wallet's answers (TakeBack), as
 * ViewerWallet gives them for a melt held open, then settled.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PaymentRequest } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent } from '../src/lib/packager.ts';
import type { TakeBack, ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { blobHost, busyMirror } from './lib/blobs.ts';

const MINT = 'http://mint.invalid';

it('a seeder that drips its bytes while it holds the token PENDING, then lets the payment settle, is paid once in the viewing', { timeout: 90_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ppk-rd5-pend-'));
  const video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'rd5-pend' });
  const m = video.signed.manifest;
  const blobs = await blobHost([video]);
  const busy = await busyMirror();
  const tokens: string[] = [];
  const thief = createServer((req, res) => {
    const token = req.headers['x-cashu'];
    if (typeof token !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [MINT], undefined, true).toEncodedCreqA() }).end();
    tokens.push(token);
    res.writeHead(200, { 'Content-Length': '2000000' });
    const timer = setInterval(() => res.write(Buffer.alloc(1024)), 1_000);
    res.on('close', () => clearInterval(timer));
  });
  await new Promise<void>((r) => thief.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(thief.address() as AddressInfo).port}`;
  let made = 0;
  const wallet = {
    mintUrl: MINT, unit: 'sat', balance: 100,
    pay: async () => {
      let asked = 0;
      return { token: `token-${made++}`, cost: 2, refund: async () => false, takeBack: async (): Promise<TakeBack> => (asked++ ? { spent: true } : { unsure: 'proofs are pending', idle: true, pending: true }) };
    },
  } as unknown as ViewerWallet;
  try {
    const told: string[] = [];
    const s = new KeySession(m, `${blobs.url}/manifest.json`, wallet, {
      budget: 100, mode: 'online', seedTokens: true, patienceMs: 0,
      onEvent: (e: SessionEvent) => void (e.type === 'mirror' && e.url.startsWith(url) && e.detail && told.push(e.detail)),
      sources: (i) => [`${busy.url}/${m.segments[i]!.cipherSha256}`],
      seeders: () => [{ url, price: 1 }],
    });
    await assert.rejects(s.fetchCipher(0));
    assert.match(told[0]!, /too slowly.*PENDING/, '(precondition) slow, and its token PENDING');
    // The retry finds it spent (2 s after), and the back-off (30 s) passes.
    await new Promise((r) => setTimeout(r, 31_000));
    assert.equal(told.length, 2, `(precondition) found spent: ${told.join(' | ')}`);
    await s.fetchCipher(1).catch(() => undefined);
    // (Asked again once with the same token, in case only the line was down: that is not another payment.)
    const paid = new Set(tokens).size;
    assert.equal(paid, 1, `paid ${paid} times for nothing: ${told.join(' | ')}`);
  } finally {
    thief.closeAllConnections();
    await new Promise<void>((r) => thief.close(() => r()));
    await busy.close();
    await blobs.close();
    await rm(root, { recursive: true, force: true });
  }
});
