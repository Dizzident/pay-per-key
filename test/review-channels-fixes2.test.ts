/**
 * Check of round 2 of the channel fixes (d165983): docs/REVIEW-CHANNELS-2026-12-23.md, "Round 2 check".
 *
 * Fails on d165983. Needs the test mint at :3338; a proxy in front of it slows some swaps.
 *
 *   node --import tsx --test test/review-channels-fixes2.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startSeeder as startFiles } from '../src/lib/seeder.ts';
import { KeySession } from '../src/web/session.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const skip = !mintUp && `no mint at ${MINT}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const memoryStore = (): ProofStore => {
  const items = new Map<string, string>();
  let single: string | null = null;
  return {
    load: async () => single,
    save: async (d) => void (single = d || null),
    entries: { all: () => new Map(items), get: (id) => items.get(id) ?? null, set: (id, d) => void items.set(id, d), remove: (id) => void items.delete(id) },
  };
};

const readBody = (req: IncomingMessage) =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

/** A transparent HTTP proxy to `target`; `delay` may hold a request back (ms) before it is forwarded. */
async function proxy(target: string, delay: (req: IncomingMessage, path: string, body: Buffer) => number) {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const body = await readBody(req);
      const ms = delay(req, path, body);
      if (ms) await sleep(ms);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !['host', 'connection', 'content-length', 'transfer-encoding'].includes(k)) headers[k] = v;
      const r = await fetch(target + (req.url ?? '/'), { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : new Uint8Array(body) });
      const out: Record<string, string> = {};
      r.headers.forEach((v, k) => {
        if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) out[k] = v;
      });
      res.writeHead(r.status, out);
      res.end(Buffer.from(await r.arrayBuffer()));
    })().catch((e: Error) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(e.message);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

describe('D1: after a channel is closed under the viewing, the next key waits on the old change (the C5 fix) (needs the test mint)', { skip }, () => {
  let root: string;
  let mint: Awaited<ReturnType<typeof proxy>>;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let video: PackageResult;
  let slow = false;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-fixcheck2-d1-'));
    // A slow mint for swaps of locked proofs (a close, a sweep: inputs with witnesses), once switched on: 8 s, standing
    // for a mint that is slow or not answering (cashu-ts waits up to its request timeout). A channel's funding (plain
    // proofs) is not slowed, and paying a key on an open channel needs no mint at all.
    mint = await proxy(MINT, (req, path, body) => {
      if (!slow || req.method !== 'POST' || path !== '/v1/swap') return 0;
      const inputs = (JSON.parse(body.toString('utf8')) as { inputs?: { witness?: unknown }[] }).inputs ?? [];
      return inputs.some((p) => p.witness !== undefined) ? 8000 : 0;
    });
    ks = await startKeyServer({ outDir: root, mintUrl: mint.url, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, closeMarginSec: 4000 } });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [mint.url], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'd1' });
  });
  after(async () => {
    await files?.close();
    await ks?.close();
    await mint?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('a key paid on the new, open channel is not held back by the mint', { timeout: 90_000, todo: "liveness, not money or privacy: the collection runs on the payer's one queue; the fix (the queue held for record updates only, not network calls) is its own round (team-lead, at the merge)" }, async () => {
    const wallet = await ViewerWallet.open(mint.url);
    await wallet.topUp(80);
    const payer = await ChannelPayer.load(wallet, memoryStore());
    const s = new KeySession(video.signed.manifest, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined });
    await s.buyKey(0);
    await s.buyKey(1);
    // The key server closes the viewing's channel under it (closeIdle at a site's claim after a pause; here the expiry margin).
    await ks.closeExpiringChannels();
    slow = true;
    const t2 = Date.now();
    await s.buyKey(2); // refused on the closed channel; a new channel; the old change is collected (1 s at most, then in the background)
    const key2 = Date.now() - t2;
    await sleep(1000);
    // The next key, on the new channel: a signature, no mint call.
    const t3 = Date.now();
    await s.buyKey(3);
    const key3 = Date.now() - t3;
    assert.ok(
      key3 < 1500,
      `key 2 took ${key2} ms (held 1 s at most, as the fix intends), but key 3, paid on the open channel with no mint call, took ${key3} ms: ` +
        `it waited behind the old channel's collection on the payer's queue, still at the slow mint`,
    );
    slow = false;
    await s.settleChannels();
  });
});
