/**
 * A segment paid for whose answer is lost (docs/SEEDING.md, "Asking again"):
 * the seeder has redeemed the token, so the viewer, who cannot take it back,
 * asks once more with the same token, and an honest seeder serves what was
 * paid for. No second token is ever sent for it.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { generateSecretKey } from 'nostr-tools/pure';
import { PaymentRequest } from '@cashu/cashu-ts';
import { bytesToHex, sha256Hex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder as startFiles } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { RelayPool } from '../src/tube/nostr.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { blobHost } from './lib/blobs.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('a paid segment whose answer is lost (needs the test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let blobs: Awaited<ReturnType<typeof blobHost>>;
  let seeder: Awaited<ReturnType<typeof startSeeder>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-retry-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:' });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'retry' });
    blobs = await blobHost([video]);
    seeder = await startSeeder({ name: 'Honest', dir: join(root, 'seeder'), nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, mintUrl: MINT, price: 1, relays: new RelayPool([]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000, ohttp: false });
    await seeder.seed(blobs.manifestSha(video), [blobs.url]);
    for (let i = 0; i < 100 && seeder.stats.fetched < 1; i++) await sleep(100);
  });
  after(async () => {
    await seeder?.close();
    await blobs?.close();
    await files?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  /** The way to the seeder: `lose` says how to spoil an answer to a paid request (its number, from 1). */
  async function way(lose: (n: number, res: ServerResponse, body: Buffer, req: IncomingMessage) => boolean) {
    const tokens: string[] = [];
    const server = createServer(async (req, res) => {
      const token = req.headers['x-cashu'];
      const r = await fetch(`${seeder.url}${req.url}`, { headers: typeof token === 'string' ? { 'X-Cashu': token } : {} });
      const body = Buffer.from(await r.arrayBuffer());
      if (typeof token === 'string' && lose(tokens.push(token), res, body, req)) return;
      const h: Record<string, string> = { 'Content-Length': String(body.length) };
      for (const k of ['X-Cashu', 'X-Reason']) if (r.headers.get(k)) h[k] = r.headers.get(k)!;
      res.writeHead(r.status, h).end(body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, tokens, close: () => (server.closeAllConnections(), new Promise<void>((r) => server.close(() => r()))) };
  }
  async function viewing(url: string) {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(40);
    const events: SessionEvent[] = [];
    const m = video.signed.manifest;
    const s = new KeySession(m, `${files.url}/content/${video.contentId}/manifest.json`, wallet, {
      budget: 100, mode: 'online', seedTokens: true, onEvent: (e) => events.push(e),
      sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`], seeders: () => [{ url, price: 1 }],
    });
    const told = () => events.flatMap((e) => (e.type === 'mirror' && e.detail ? [e.detail] : [])).join('; ');
    return { s, told, wallet };
  }

  for (const [how, spoil] of [
    ['the connection drops', (res: ServerResponse) => void res.socket!.destroy()],
    ['the bytes stop half way', (res: ServerResponse, body: Buffer) => (res.writeHead(200, { 'Content-Length': String(body.length) }), res.write(body.subarray(0, body.length / 2)), void setTimeout(() => res.socket!.destroy(), 50))],
  ] as const)
    it(`${how}: the viewer asks again with the same token and gets what it paid for, once`, { timeout: 60_000 }, async () => {
      const w = await way((n, res, body) => n === 1 && (spoil(res, body), true));
      const at = { sold: seeder.stats.segmentsSold, earned: seeder.stats.earned };
      try {
        const { s, told } = await viewing(w.url);
        await s.buyKey(0);
        assert.equal(w.tokens.length, 2, told());
        assert.equal(w.tokens[0], w.tokens[1], 'the same token, not another');
        assert.equal(s.bandwidth, 1, 'one price');
        assert.deepEqual({ sold: seeder.stats.segmentsSold - at.sold, earned: seeder.stats.earned - at.earned }, { sold: 1, earned: 1 }, 'one sale');
        await s.buyKey(1);
        assert.equal(w.tokens.length, 3, `the seeder is not blamed: it sells the next one too (${told()})`);
        assert.equal(s.bandwidth, 2);
      } finally {
        await w.close();
      }
    });

  it('every answer lost: asked again once, no more, and never paid a second time', { timeout: 60_000 }, async () => {
    const w = await way((_, res) => (res.socket!.destroy(), true));
    try {
      const { s, told } = await viewing(w.url);
      await assert.rejects(s.buyKey(0));
      await assert.rejects(s.buyKey(0));
      assert.equal(w.tokens.length, 2);
      assert.equal(new Set(w.tokens).size, 1);
      assert.equal(s.bandwidth, 1);
      assert.match(told(), /not paying it again in this viewing/);
    } finally {
      await w.close();
    }
  });

  it('a seeder that kept the token and says no is asked again once; one that never took it is not (the token comes back)', { timeout: 60_000 }, async () => {
    const thief = await ViewerWallet.open(MINT);
    for (const keep of [true, false]) {
      let asked = 0;
      const bad = createServer((req, res) => {
        const token = req.headers['x-cashu'];
        if (typeof token !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [MINT], undefined, true).toEncodedCreqA() }).end();
        asked++;
        if (!keep) return void res.socket!.destroy();
        void thief.receive(token).catch(() => undefined).then(() => res.writeHead(500).end('oops'));
      });
      await new Promise<void>((r) => bad.listen(0, '127.0.0.1', r));
      try {
        const { s, told } = await viewing(`http://127.0.0.1:${(bad.address() as { port: number }).port}`);
        await assert.rejects(s.buyKey(0));
        assert.equal(asked, keep ? 2 : 1, told());
        assert.equal(s.bandwidth, keep ? 1 : 0);
      } finally {
        bad.closeAllConnections();
        await new Promise<void>((r) => bad.close(() => r()));
      }
    }
  });

  it('the seeder: a repeat buys the same segment only, twice at most, and is not a sale', { timeout: 60_000 }, async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(20);
    const { token } = await wallet.pay(1);
    const seg = (i: number) => fetch(`${seeder.url}/${video.signed.manifest.segments[i]!.cipherSha256}`, { headers: { 'X-Cashu': token } });
    const at = { ...seeder.stats };
    assert.equal((await seg(0)).status, 200);
    assert.equal((await seg(1)).status, 400, 'another segment: the token is spent');
    for (const _ of [1, 2]) {
      const r = await seg(0);
      assert.equal(r.status, 200);
      assert.equal(sha256Hex(Buffer.from(await r.arrayBuffer())), video.signed.manifest.segments[0]!.cipherSha256);
    }
    assert.equal((await seg(0)).status, 400, 'no more: one token is not a free pass to pass around');
    assert.deepEqual({ sold: seeder.stats.segmentsSold - at.segmentsSold, tokens: seeder.stats.tokenPayments - at.tokenPayments }, { sold: 1, tokens: 1 });
  });

  it('the seeder: busy, it still serves what was already paid for', { timeout: 60_000 }, async () => {
    const small = await startSeeder({ name: 'Small', dir: join(root, 'small'), nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, mintUrl: MINT, price: 1, relays: new RelayPool([]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000, ohttp: false, perSecond: 1 });
    try {
      await small.seed(blobs.manifestSha(video), [blobs.url]);
      for (let i = 0; i < 100 && small.stats.fetched < 1; i++) await sleep(100);
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(20);
      const [paid, other] = [(await wallet.pay(1)).token, (await wallet.pay(1)).token];
      const seg = (token: string) => fetch(`${small.url}/${video.signed.manifest.segments[0]!.cipherSha256}`, { headers: { 'X-Cashu': token } }).then((r) => r.status);
      assert.equal(await seg(paid), 200);
      await sleep(1000 - (Date.now() % 1000) + 20); // a fresh second
      assert.deepEqual([await seg('cashuBfiller'), await seg(other), await seg(paid)], [400, 503, 200]);
    } finally {
      await small.close();
    }
  });
});
