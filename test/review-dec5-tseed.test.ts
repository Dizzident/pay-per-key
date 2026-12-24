/**
 * Adversarial review, round 5: the token seeders' blame rules (00eb72a). A
 * seeder whose time ran out is backed off the first time, not blamed: its
 * bytes may still have been coming (review-dec3 6). That rule is in the
 * path where the first take-back finds the token spent; this looks at the
 * path where a retry does. Fails while the finding stands.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PaymentRequest } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { blobHost, busyMirror } from './lib/blobs.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
const close = (s: Server) => new Promise<void>((r) => (s.closeAllConnections(), s.close(() => r())));

describe('review-dec5: a slow seeder, and a mint that misses one question (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let blobs: Awaited<ReturnType<typeof blobHost>>;
  let busy: Awaited<ReturnType<typeof busyMirror>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-rd5-tseed-'));
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'rd5-tseed' });
    blobs = await blobHost([video]);
    busy = await busyMirror();
  });
  after(async () => {
    await busy?.close();
    await blobs?.close();
    await rm(root, { recursive: true, force: true });
  });

  for (const miss of [false, true])
    it(`${miss ? 'the mint not answering the NUT-07 question of the first take-back' : 'control: the mint answering'}: a seeder too slow for the first time is backed off, not blamed`, { timeout: 60_000 }, async () => {
      const m = video.signed.manifest;
      const st = { miss: 0, missed: 0 };
      const mintSrv = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', async () => {
          if (st.miss > 0 && req.url === '/v1/checkstate') return void (st.miss--, st.missed++, res.writeHead(502).end());
          const r = await fetch(`${MINT}${req.url}`, { method: req.method, headers: { 'Content-Type': 'application/json' }, body: req.method === 'POST' ? new Uint8Array(Buffer.concat(chunks)) : undefined });
          res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(Buffer.from(await r.arrayBuffer()));
        });
      });
      const mint = await listen(mintSrv);
      const till = await ViewerWallet.open(mint);
      // Honest and slow (its uplink stalled): it redeems, answers 200, and its bytes trickle.
      const seeder = createServer(async (req, res) => {
        const token = req.headers['x-cashu'];
        if (typeof token !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [mint], undefined, true).toEncodedCreqA() }).end('payment required');
        await till.receive(token).catch(() => 0);
        if (miss) st.miss = 1;
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '2000000' });
        const timer = setInterval(() => res.write(Buffer.alloc(1024)), 1_000);
        res.on('close', () => clearInterval(timer));
      });
      const url = await listen(seeder);
      try {
        const wallet = await ViewerWallet.open(mint);
        await wallet.topUp(20);
        const told: string[] = [];
        const s = new KeySession(m, `${blobs.url}/manifest.json`, wallet, {
          budget: 100, mode: 'online', seedTokens: true, patienceMs: 0,
          onEvent: (e: SessionEvent) => void (e.type === 'mirror' && e.url.startsWith(url) && e.detail && told.push(e.detail)),
          sources: (i) => [`${busy.url}/${m.segments[i]!.cipherSha256}`],
          seeders: () => [{ url, price: 1 }],
        });
        await assert.rejects(s.fetchCipher(0));
        const inner = s as unknown as { badSeeders: Set<string>; lostTo: Set<string> };
        const end = Date.now() + 20_000;
        while (!inner.lostTo.has(url) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
        assert.deepEqual({ missed: st.missed, lostTo: inner.lostTo.has(url) }, { missed: miss ? 1 : 0, lostTo: true }, `(precondition) counted as having kept the token: ${told.join(' | ')}`);
        assert.match(told[0]!, /the bytes came too slowly/, '(precondition) its time ran out');
        assert.equal(inner.badSeeders.has(url), false, `blamed the first time: ${told.join(' | ')}`);
      } finally {
        await close(seeder);
        await close(mintSrv);
      }
    });
});
