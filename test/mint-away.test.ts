/**
 * A service started while its mint is away (after a power cut, say, when all
 * of them start at once) waits for it, and needs nobody to start it again.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { startAuditor } from '../src/tube/endowment.ts';
import { RelayPool } from '../src/tube/nostr.ts';
import { startReleaseAgent } from '../src/tube/release-agent.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { startWatchtower } from '../src/tube/watchtower.ts';
import { Cleanup, MINT, bodyOf, newSk, noMint } from './reviewret-lib.ts';

/** A mint at an address where nobody answers yet. */
async function away(clean: Cleanup) {
  const s = createServer(async (req, res) => {
    const body = (await bodyOf(req)).toString();
    const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body }) });
    res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(Buffer.from(await r.arrayBuffer()));
  });
  const listen = (port: number) => new Promise<number>((r) => s.listen(port, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
  const port = await listen(0);
  await new Promise((r) => s.close(r));
  clean.add(() => (s.closeAllConnections(), s.close()));
  return { url: `http://127.0.0.1:${port}`, start: () => listen(port) };
}

const services: [string, (mintUrl: string, dir: string) => Promise<{ close(): unknown }>][] = [
  ['a seeder', (mintUrl, dir) => startSeeder({ name: 'S', dir, nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl, price: 1, relays: new RelayPool([]), seedOnDemand: false, checkMs: 3_600_000, ohttp: false })],
  ['a key server', (mintUrl, dir) => startKeyServer({ outDir: dir, mintUrl, port: 0, ohttp: false })],
  ['a release agent', (mintUrl, dir) => startReleaseAgent({ dir, mintUrl, sk: newSecpKey().sk, name: 'R', fee: 1 })],
  ['a watchtower', (mintUrl, dir) => startWatchtower({ dir, mintUrl, name: 'W', fee: 1 })],
  ['an auditor', (mintUrl, dir) => startAuditor({ dir, mintUrl, sk: newSecpKey().sk, name: 'A' })],
  ['a search node', (mintUrl, dir) => startSearchNode({ name: 'N', dir, mintUrl, nostrSk: newSk(), channelSk: newSecpKey().sk, prices: { lookup: 1, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600 } })],
];

describe('started while its mint is away', { skip: noMint, timeout: 60_000, concurrency: true }, () => {
  for (const [name, start] of services)
    it(`${name} waits, and runs when the mint is back`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const dir = await mkdtemp(join(tmpdir(), 'ppk-away-'));
      clean.add(() => rm(dir, { recursive: true, force: true }));
      const mint = await away(clean);
      let up = false;
      const s = start(mint.url, dir).then((x) => (clean.add(() => x.close() as Promise<void>), up));
      s.catch(() => undefined);
      const early = await Promise.race([s.then(() => 'runs', (e: Error) => `ended: ${e.message}`), new Promise((r) => setTimeout(r, 1500, 'waits'))]);
      assert.equal(early, 'waits');
      up = true;
      await mint.start();
      assert.equal(await s, true);
    });
});
