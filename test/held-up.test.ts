/**
 * What a stranger can ask for without paying must neither keep a program from its other clients nor fill its memory
 * (findings 40 to 42 of the review of 2026-12-26): storage hosts, search nodes, mirrors, and the gateways in front.
 */
import { after, before, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { mkdir, mkdtemp, open, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Send } from '../src/lib/channel-receiver.ts';
import { FromDisk, endWith } from '../src/lib/from-disk.ts';
import { CHUNK, chunkCount, merkleRoot, prove, verifyProof, type ChunkProof } from '../src/lib/merkle.ts';
import { proveFromDisk, treeBytes, treeOfFile } from '../src/lib/merkle-disk.ts';
import { GATEWAY_PATH, OHTTP_MAX_MESSAGE, OhttpClient } from '../src/lib/ohttp.ts';
import { attachOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { startSearchNode } from '../src/tube/dsearch/node.ts';
import { startStorage } from '../src/tube/storage.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const MB = 1 << 20;
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
let root = '';
before(async () => void (root = await mkdtemp(join(tmpdir(), 'ppk-held-'))));
after(() => rm(root, { recursive: true, force: true }));

/** The longest that this process (the host runs in it) did nothing else while `run` went on (ms). */
async function longestStop(run: () => Promise<unknown>): Promise<number> {
  let [last, longest] = [performance.now(), 0];
  const look = () => ([longest, last] = [Math.max(longest, performance.now() - last), performance.now()]);
  const beat = setInterval(look, 2);
  await run();
  await new Promise((r) => setTimeout(r, 5));
  look();
  clearInterval(beat);
  return longest;
}
/** The best of three: the computer may be busy with other things. */
const best = async (run: () => Promise<unknown>) => Math.min(await longestStop(run), await longestStop(run), await longestStop(run));

async function host(t: TestContext, name: string, maxBytes = 64 * MB) {
  const dir = join(root, name);
  const st = await startStorage({ dir, unit: 'sat', mintUrl: MINT, pricePerGBMonth: 10, periodSec: 3600, maxBytes, pay: async () => ({ error: 'none here' }), log: () => undefined });
  const server = createServer((req, res) => {
    const send: Send = (status, body, h = {}) => void endWith(res, status, h, body);
    void st.route(req, new URL(req.url ?? '/', 'http://x').pathname, send).then((done) => done || send(404, 'not found'), (e: Error) => send(500, e.message));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => (server.close(() => r()), server.closeAllConnections())));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  const put = async (b: Uint8Array) => fetch(`${url}/storage/${sha(b)}`, { method: 'PUT', body: b as Uint8Array<ArrayBuffer> });
  const challenge = async (s: string, indices: number[]) => ((await (await fetch(`${url}/storage/${s}/challenge`, { method: 'POST', body: JSON.stringify({ indices }) })).json()) as { proofs: ChunkProof[] }).proofs;
  return { dir, st, url, port, put, challenge };
}
/** Asks for something, and reads nothing of the answer until told. */
async function asks(port: number, path: string): Promise<Socket> {
  const s = connect(port, '127.0.0.1');
  s.on('error', () => undefined);
  s.pause();
  await new Promise<void>((r) => s.once('connect', r));
  s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
  return s;
}

describe('a proof that is read from the disk', () => {
  it('is the one that the whole piece gives, for pieces of every shape', async () => {
    for (const size of [1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK, 5 * CHUNK + 7, 64 * CHUNK, 100_000, 777_777]) {
      const b = new Uint8Array(randomBytes(size));
      const [piece, tree] = [join(root, `p${size}`), join(root, `t${size}`)];
      await writeFile(piece, b);
      const of = await treeOfFile(piece);
      assert.deepEqual([of.sha256, of.root, of.tree.length], [sha(b), merkleRoot(b), treeBytes(size)], `${size} bytes`);
      await writeFile(tree, of.tree);
      const all = Array.from({ length: chunkCount(size) }, (_, i) => i);
      const got = await proveFromDisk(piece, tree, size, [...all, all.length, -1, 0.5]);
      assert.deepEqual(got, prove(b, all), `${size} bytes`);
      assert.ok(got.every((p) => verifyProof(of.root, size, p)));
    }
  });
});

describe('a storage host', { timeout: 120_000 }, () => {
  const large = new Uint8Array(randomBytes(64 * MB));
  const rootOf = merkleRoot(large);
  it('answers others while it takes in a large piece and proves that it has it', async (t) => {
    const h = await host(t, 'proves');
    const s = sha(large);
    const taking = await longestStop(async () => assert.equal((await h.put(large)).status, 200));
    const proving = await best(async () => {
      const got = await h.challenge(s, [0, 777, chunkCount(large.length) - 1]);
      assert.ok(got.length === 3 && got.every((p) => verifyProof(rootOf, large.length, p)), 'control: the proofs are good');
    });
    t.diagnostic(`it stood still for ${taking.toFixed(0)} ms at most as it took 64 MB in, and for ${proving.toFixed(0)} ms as it proved it`);
    assert.ok(proving < 150, `a few bytes from anyone stop it for ${proving.toFixed(0)} ms, with 64 MB; eight times that with the largest pieces`);
    assert.ok(taking < 400, `it stood still for ${taking.toFixed(0)} ms`);
    // One from before: it has no tree yet.
    await rm(join(h.dir, 'trees'), { recursive: true, force: true });
    await mkdir(join(h.dir, 'trees'));
    const [a, b] = await Promise.all([h.challenge(s, [5]), h.challenge(s, [6])]);
    assert.ok(verifyProof(rootOf, large.length, a[0]!) && verifyProof(rootOf, large.length, b[0]!), 'a piece from before there were trees');
  });

  it('does not hold a piece in memory for each client that asks for it and reads nothing', async (t) => {
    const h = await host(t, 'reads');
    assert.equal((await h.put(large)).status, 200);
    const before = process.memoryUsage().arrayBuffers;
    const idle = await Promise.all(Array.from({ length: 12 }, () => asks(h.port, `/storage/${sha(large)}`)));
    let most = 0;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      most = Math.max(most, process.memoryUsage().arrayBuffers - before);
    }
    t.diagnostic(`12 of them, of a piece of 64 MB: ${(most / MB).toFixed(0)} MB held`);
    assert.ok(most < 200 * MB, `${(most / MB).toFixed(0)} MB held for 12 clients who read nothing`);
    // One that is slow, but reads, has all of it.
    const slow = idle.pop()!;
    const hash = createHash('sha256');
    let [head, n] = [Buffer.alloc(0), 0];
    let body = false;
    await new Promise<void>((done, failed) => {
      slow.on('data', (d: Buffer) => {
        if (!body) {
          head = Buffer.concat([head, d]);
          const at = head.indexOf('\r\n\r\n');
          if (at < 0) return;
          body = true;
          d = head.subarray(at + 4);
        }
        hash.update(d);
        n += d.length;
        if (n % 7 === 0) (slow.pause(), setTimeout(() => slow.resume(), 5));
      });
      slow.on('close', () => done());
      slow.on('error', failed);
      slow.resume();
    });
    assert.deepEqual([n, hash.digest('hex')], [large.length, sha(large)], 'a slow client gets the whole piece');
    for (const s of idle) s.destroy();
  });

  it('finds by itself that a piece has gone bad on its disk, and fails its checks from then on', async (t) => {
    const h = await host(t, 'bad');
    const b = new Uint8Array(randomBytes(4_000_000));
    const s = sha(b);
    assert.equal((await h.put(b)).status, 200);
    const good = async (st: typeof h.st) => {
      let got: ChunkProof[] = [];
      await st.route(Object.assign(Readable.from([Buffer.from(JSON.stringify({ indices: [3, 900] }))]), { method: 'POST', headers: {} }) as unknown as IncomingMessage, `/storage/${s}/challenge`, (_, body) => void (got = (JSON.parse(body as string) as { proofs: ChunkProof[] }).proofs));
      return got.map((p) => verifyProof(merkleRoot(b), b.length, p));
    };
    assert.deepEqual(await good(h.st), [true, true], 'control');
    // As a disk does it: nothing says that the file was written to.
    const piece = join(h.dir, 'pieces', s);
    const { atime, mtime } = await stat(piece);
    const f = await open(piece, 'r+');
    await f.write(new Uint8Array(CHUNK), 0, CHUNK, 500 * CHUNK);
    await f.close();
    await utimes(piece, atime, mtime);
    const said: string[] = [];
    const again = await startStorage({ dir: h.dir, unit: 'sat', mintUrl: MINT, pricePerGBMonth: 10, periodSec: 3600, pay: async () => ({ error: 'none here' }), log: (m) => said.push(m) });
    await again.tick();
    for (let i = 0; i < 100 && !said.some((m) => /bad on the disk/.test(m)); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(said.some((m) => /bad on the disk/.test(m)), 'whoever runs it is told');
    assert.deepEqual(await good(again), [false, false], 'chunks 3 and 900 are whole, but the piece is not: its owner is to know at the next check');
  });

  it('keeps nothing of an upload that is wrong, too large or cut short', async (t) => {
    const h = await host(t, 'uploads', 1 * MB);
    const b = new Uint8Array(randomBytes(300_000));
    assert.equal((await fetch(`${h.url}/storage/${'0'.repeat(64)}`, { method: 'PUT', body: b })).status, 400);
    assert.equal((await h.put(new Uint8Array(randomBytes(1 * MB + 1)))).status, 413, 'too large: said, not cut off');
    const s = connect(h.port, '127.0.0.1');
    s.on('error', () => undefined);
    s.write(`PUT /storage/${sha(b)} HTTP/1.1\r\nHost: x\r\nContent-Length: ${b.length}\r\n\r\n`);
    s.write(b.subarray(0, 100_000));
    await new Promise((r) => setTimeout(r, 200));
    s.destroy();
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual([h.st.pieces().length, await readdir(join(h.dir, 'pieces')), await readdir(join(h.dir, 'uploads'))], [0, [], []]);
    // Twice at the same time: one piece, and both are told so.
    assert.deepEqual((await Promise.all([h.put(b), h.put(b)])).map((r) => r.status), [200, 200]);
    assert.equal(h.st.pieces().length, 1);
    assert.equal(sha(new Uint8Array(await (await fetch(`${h.url}/storage/${sha(b)}`)).arrayBuffer())), sha(b));
  });
});

describe('a search node', { skip: !mintUp && `no mint at ${MINT}`, timeout: 60_000 }, () => {
  it('says at once what it has, with thousands of small pieces and an index that names a hundred thousand packs', async (t) => {
    const dir = join(root, 'node');
    await mkdir(join(dir, 'storage'), { recursive: true });
    const shas = Array.from({ length: 3000 }, (_, i) => sha(Buffer.from(`piece ${i}`)));
    const now = Date.now();
    await writeFile(join(dir, 'storage', 'contracts.json'), JSON.stringify(shas.map((s) => ({ sha256: s, size: 25, root: s, price: 1, created: now, lastPaid: now, periodsPaid: 0, earned: 0, challenges: 0 }))));
    const packs = Array.from({ length: 100_000 }, (_, i) => [i === 99_999 ? shas[7] : sha(Buffer.from(`pack ${i}`)), 25, '0'.repeat(64)]);
    const x = 'ab'.repeat(32);
    await writeFile(join(dir, 'served.json'), JSON.stringify([{ manifestSha: x, manifest: { packs }, event: {} }]));
    const n = await startSearchNode({ name: 'many', dir, nostrSk: newSecpKey().sk, channelSk: newSecpKey().sk, mintUrl: MINT, prices: { lookup: 0, pack: 0 }, storage: { pricePerGBMonth: 10, periodSec: 3600 }, ohttp: false });
    t.after(() => n.close());
    const stop = await best(async () => {
      const { indexes } = (await (await fetch(`${n.url}/dsearch/info`)).json()) as { indexes: { x: string; packs: string[] }[] };
      assert.deepEqual(indexes, [{ x, packs: [shas[7]] }], 'control: it names the pack it has');
    });
    assert.ok(stop < 200, `it stood still for ${stop.toFixed(0)} ms at one question`);
  });
});

describe('a gateway for private requests', { timeout: 60_000 }, () => {
  it('reads no more of an answer than it can pass on, and does not call itself', async (t) => {
    await writeFile(join(root, 'huge'), new Uint8Array(OHTTP_MAX_MESSAGE * 6));
    let wrote = 0;
    const target = createServer((req, res) => {
      if (req.url !== '/huge') return void res.end('here');
      res.on('close', () => (wrote = res.socket?.bytesWritten ?? wrote));
      void FromDisk.open(join(root, 'huge')).then((f) => endWith(res, 200, {}, f!));
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
    const gw = await attachOhttpGateway(target);
    const relay = await startOhttpRelay();
    t.after(async () => {
      await relay.close();
      await new Promise<void>((r) => (target.close(() => r()), target.closeAllConnections()));
    });
    const client = new OhttpClient({ relay: relay.url, keys: { [`${base}${GATEWAY_PATH}`]: await gw.pins() }, check: 'off' });
    assert.equal(await (await client.fetch(`${base}/small`)).text(), 'here', 'control');
    const from = process.memoryUsage().arrayBuffers;
    let most = 0;
    const look = setInterval(() => (most = Math.max(most, process.memoryUsage().arrayBuffers - from)), 1);
    const res = await client.fetch(`${base}/huge`);
    clearInterval(look);
    assert.equal(res.status, 502, 'said, and nothing broken');
    assert.ok(most < OHTTP_MAX_MESSAGE * 4, `${(most / MB).toFixed(0)} MB held for an answer that nobody gets`);
    assert.equal((await client.fetch(`${base}${GATEWAY_PATH}`)).status, 403, 'its own address is no target');
  });
});
