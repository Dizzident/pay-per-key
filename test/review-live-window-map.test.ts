/**
 * Review (live): the key server's window cache (`windows` in keyserver.ts)
 * keeps an entry for every stream ID ever asked for, including IDs of no
 * stream, and never drops one. Anyone can grow it without limit, for free:
 * GET /live/<any 32 hex digits>. (Asking for unknown video IDs, by contrast,
 * caches nothing.) Run with --expose-gc for a stable measurement.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Agent, request } from 'node:http';
import { startKeyServer } from '../src/lib/keyserver.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const gc = (globalThis as { gc?: () => void }).gc;

describe('review: the live window cache under requests for made-up stream IDs (needs the test mint)', { skip: (!mintUp && `no mint at ${MINT}`) || (!gc && 'run with --expose-gc') }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-live-map-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:' });
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });

  const agent = new Agent({ keepAlive: true, maxSockets: 64 });
  const get = (path: string) =>
    new Promise<number>((resolve, reject) => {
      const req = request(`${ks.url}${path}`, { agent }, (res) => (res.resume(), res.on('end', () => resolve(res.statusCode ?? 0))));
      req.on('error', reject);
      req.end();
    });
  const flood = async (n: number, path: () => string) => {
    for (let i = 0; i < n; i += 500) await Promise.all(Array.from({ length: Math.min(500, n - i) }, () => get(path())));
  };
  const heap = () => (gc!(), gc!(), process.memoryUsage().heapUsed);

  it('does not grow with every made-up ID asked for', { timeout: 300_000 }, async () => {
    const N = 60_000;
    await flood(2000, () => `/live/${randomBytes(16).toString('hex')}`); // warm up
    const h0 = heap();
    await flood(N, () => `/content/${randomBytes(16).toString('hex')}/key/0`);
    const h1 = heap();
    await flood(N, () => `/live/${randomBytes(16).toString('hex')}`);
    const h2 = heap();
    const mb = (b: number) => (b / 1e6).toFixed(1);
    assert.ok(h2 - h1 < 3e6, `${N} unknown video IDs: heap +${mb(h1 - h0)} MB; ${N} unknown stream IDs: heap +${mb(h2 - h1)} MB, kept for the server's lifetime`);
  });
});
