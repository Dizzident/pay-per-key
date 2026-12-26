/**
 * Review 55: search nodes (src/tube/dsearch/node.ts). Needs a test mint:
 * PPK_MINT (default http://127.0.0.1:3338). Each test fails on the current
 * code for the reason in its name, after checking its preconditions.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { KIND_INDEX, manifestBytes, type Manifest } from '../src/tube/dsearch/index.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const newSk = () => Buffer.from(generateSecretKey()).toString('hex');

let root: string;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'ppk-review55-dsearch-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

test('review55 Q1: anyone can read any file a search node can read, by asking it to serve a manifest of their own', { timeout: 60_000 }, async () => {
  const dir = join(root, 'q1');
  const n = await startSearchNode({ name: 'q1', dir, nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 1, pack: 1 }, storage: { pricePerGBMonth: 10, periodSec: 3600 } });
  try {
    // The node's OHTTP private key (a gateway is on by default): with it, a relay reads every request to this node.
    const secret = await readFile(join(dir, 'ohttp-gateway.key'));
    // A stranger's "index": any key signs it; its one "pack" is a path out of the node's pieces directory.
    const manifest = { v: 3, tokenizer: 'ppk-tokens-3', createdAt: 0, minPrefix: 1, docsPerShard: 1, piece: 1, answer: 1, segments: [], dead: [], packs: [['../../ohttp-gateway.key', 1, '']], docs: 0, terms: 0, sources: '' } as unknown as Manifest;
    const x = createHash('sha256').update(manifestBytes(manifest)).digest('hex');
    const event = finalizeEvent({ kind: KIND_INDEX, created_at: Math.floor(Date.now() / 1000), tags: [['d', 'anything'], ['x', x]], content: '' }, generateSecretKey());
    const serve = await fetch(`${n.url}/dsearch/serve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event, manifest }) });
    const pack = `${n.url}/dsearch/${x}/pack/0`;
    const unpaid = await fetch(pack);
    const missing = { ...manifest, packs: [['../../no-such-file', 1, '']] } as unknown as Manifest;
    const y = createHash('sha256').update(manifestBytes(missing)).digest('hex');
    await fetch(`${n.url}/dsearch/serve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: finalizeEvent({ kind: KIND_INDEX, created_at: Math.floor(Date.now() / 1000), tags: [['d', 'other'], ['x', y]], content: '' }, generateSecretKey()), manifest: missing }) });
    const absent = await fetch(`${n.url}/dsearch/${y}/pack/0`);
    // One pack's price.
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(8);
    const { token } = await wallet.pay(1);
    const res = await fetch(pack, { headers: { 'X-Cashu': token } });
    const got = Buffer.from(await res.arrayBuffer());
    assert.ok(
      !got.equals(secret),
      `a search node serves only packs it stores, yet a stranger's manifest (serve: ${serve.status}) read its OHTTP private key (${got.length} bytes, ${res.status}); for free it tells whether a file exists (${unpaid.status} for the key, ${absent.status} for a missing file)`,
    );
  } finally {
    await n.close();
  }
});
