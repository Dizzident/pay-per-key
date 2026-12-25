/**
 * What one check costs a storage host, and whether the time an answer takes
 * could tell an honest host from one that stores nothing.
 *
 *   npx tsx scripts/backup-checks.ts
 *
 * A real storage host and its real, open challenge endpoint, with the piece
 * sizes an hour of video gives (375 MB at any 4 of 6 is 94 MB a piece). The
 * cheat keeps only the piece's leaf hashes and fetches the 16 chunks from a
 * mirror whose every answer is delayed as if it were `--rtt` ms away.
 */
import { parseArgs } from 'node:util';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { CHUNK, merkleRoot, randomIndices, verifyProof, chunkOf, type ChunkProof } from '../src/lib/merkle.ts';
import { startRelay } from '../src/tube/relay.ts';
import { challengeHost } from '../src/tube/backup.ts';
import { leafHashes, pathFrom, realHost, sha256 } from '../test/lib/cheating-hosts.ts';
import { mask, pieceKey } from '../test/lib/unique-pieces.ts';

const { values: a } = parseArgs({ options: { rtt: { type: 'string', default: '40' }, mint: { type: 'string', default: process.env.PPK_MINT ?? 'http://127.0.0.1:3338' } } });
const RTT = Number(a.rtt);
const median = (x: number[]) => [...x].sort((p, q) => p - q)[Math.floor(x.length / 2)]!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const root = await mkdtemp(join(tmpdir(), 'ppk-backup-checks-'));
const relay = await startRelay({ name: 'R' });
const host = await realHost({ root, name: 'host', mint: a.mint!, relay: relay.url, pricePerGBMonth: 10, periodSec: 86_400 });

console.log(`One check: 16 random 4 KiB chunks. The cheat's source is ${RTT} ms away.\n`);
console.log('| piece | request | answer | honest host: answers in | its CPU per check | cheat (stores nothing): answers in | cheat keeps |');
console.log('|---|---|---|---|---|---|---|');
let big: { sha256: string; root: string; size: number } | undefined;
let masking = '';
for (const mb of [1, 16, 94]) {
  const data = new Uint8Array(randomBytes(mb * 1_000_000));
  const piece = { sha256: sha256(data), root: merkleRoot(data), size: data.length };
  const put = await fetch(`${host.url}/storage/${piece.sha256}`, { method: 'PUT', body: data as unknown as BodyInit });
  if (!put.ok) throw new Error(`upload: ${put.status} ${await put.text()}`);
  const body = JSON.stringify({ indices: randomIndices(piece.size, 16) });
  const answer = (await (await fetch(`${host.url}/storage/${piece.sha256}/challenge`, { method: 'POST', body })).text()).length;
  const times: number[] = [];
  const cpu: number[] = [];
  for (let i = 0; i < 5; i++) {
    const c = process.cpuUsage();
    const t = performance.now();
    if ((await challengeHost(host.url, piece)) !== 'ok') throw new Error('an honest host failed');
    times.push(performance.now() - t);
    const u = process.cpuUsage(c);
    cpu.push((u.user + u.system) / 1000);
  }

  const m = performance.now();
  mask(pieceKey(new Uint8Array(32), piece.sha256, 0, 0), data);
  masking = `Encrypting a ${mb} MB piece once more (AES-256-CTR, the remedy in test/unique-pieces.test.ts): ${(performance.now() - m).toFixed(0)} ms.`;

  // The cheat: leaf hashes in memory, chunks from elsewhere.
  const leaves = leafHashes(data);
  // Its paths need the tree above the leaves too: 1.6% of the piece, or this, computed once.
  const paths = new Map<number, string[]>();
  const mirror = createServer((req, res) => void sleep(RTT).then(() => res.end(chunkOf(data, Number(req.url!.slice(1))))));
  await new Promise<void>((r) => mirror.listen(0, '127.0.0.1', r));
  const source = `http://127.0.0.1:${(mirror.address() as { port: number }).port}`;
  const cheat: number[] = [];
  for (let i = 0; i < 5; i++) {
    const indices = randomIndices(piece.size, 16);
    for (const x of indices) paths.set(x, pathFrom(leaves, x)); // (from its stored tree)
    const t = performance.now();
    const proofs: ChunkProof[] = await Promise.all(indices.map(async (x) => ({ index: x, chunk: Buffer.from(await (await fetch(`${source}/${x}`)).arrayBuffer()).toString('base64'), path: paths.get(x)! })));
    if (!proofs.every((p) => verifyProof(piece.root, piece.size, p))) throw new Error('the cheat failed');
    cheat.push(performance.now() - t);
  }
  mirror.closeAllConnections();
  mirror.close();
  console.log(`| ${mb} MB | ${body.length} bytes | ${(answer / 1000).toFixed(0)} KB | ${median(times).toFixed(0)} ms | ${median(cpu).toFixed(0)} ms | ${median(cheat).toFixed(0)} ms | ${((leaves.length * 64) / 1e6).toFixed(2)} MB (${((leaves.length * 6400) / piece.size).toFixed(1)}%) |`);
  big = piece;
}

// Anyone may ask, for free. While the host hashes it answers nobody else.
const N = 20;
const t = performance.now();
let flooding = true;
const flood = Promise.all(Array.from({ length: N }, () => fetch(`${host.url}/storage/${big!.sha256}/challenge`, { method: 'POST', body: JSON.stringify({ indices: [0] }) }).then((r) => r.arrayBuffer()))).then(() => (flooding = false));
let worst = 0;
while (flooding) {
  const at = performance.now();
  await (await fetch(`${host.url}/storage/info`)).arrayBuffer();
  worst = Math.max(worst, performance.now() - at);
  await sleep(20);
}
await flood;
console.log(`\n${masking}\n\n${N} free, unauthenticated requests of 14 bytes about the ${big!.size / 1e6} MB piece keep the host busy for ${((performance.now() - t) / 1000).toFixed(1)} s; meanwhile an ordinary request waited up to ${(worst / 1000).toFixed(1)} s. (${CHUNK}-byte chunks; checker, host and mirror share this machine.)`);

await host.close();
await relay.close();
await rm(root, { recursive: true, force: true });
process.exit(0);
