/**
 * Review 55: a paid seeder copies a video from the sources an anonymous
 * "wanted" note names (src/tube/seeder.ts `onWant` → `seed` → `fetchBlob`).
 * The note costs its author about a second of proof of work. Each test fails
 * on the current code for the reason in its name. Needs a test mint: PPK_MINT.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { RelayPool, wantEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder } from '../src/tube/seeder.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const newSk = () => bytesToHex(generateSecretKey());

/** Any address the seeder can reach: here, the note author's own server. Records what it was asked and what it sent. */
async function source(answer: (res: ServerResponse, sent: { bytes: number }) => void) {
  const seen: string[] = [];
  const sent = { bytes: 0, closed: false };
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.on('close', () => (sent.closed = true));
    answer(res, sent);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen, sent, close: () => (server.closeAllConnections(), new Promise<void>((r) => server.close(() => r()))) };
}

async function setup(fetchTimeoutSec: number) {
  const root = await mkdtemp(join(tmpdir(), 'ppk-review55-seeder-'));
  const relay = await startRelay({ name: 'open relay' });
  const pool = new RelayPool([relay.url]);
  // A seeder as the demo runs one: default proof of work (18 bits), threshold 2.
  const seeder = await startSeeder({ name: 'Seeder', dir: join(root, 'seeder'), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, price: 1, relays: new RelayPool([relay.url]), checkMs: 3_600_000, fetchTimeoutSec });
  return {
    pool, seeder,
    close: async () => {
      await seeder.close();
      pool.close();
      await relay.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('review55 D1: one wanted note makes a seeder read an unbounded body from any address the note names, for a manifest of a few KB', { timeout: 120_000 }, async () => {
  const total = 48 << 20;
  const src = await source((res, sent) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const chunk = Buffer.alloc(1 << 20, 0x20);
    const more = () => {
      while (sent.bytes < total) {
        sent.bytes += chunk.length;
        if (!res.write(chunk)) return void res.once('drain', more);
      }
      res.end();
    };
    more();
  });
  const s = await setup(60);
  try {
    // One note, 19 bits of work (weight 2, the default threshold): a second or two of one CPU core.
    const sha = randomBytes(32).toString('hex');
    await s.pool.publish(wantEvent(sha, [`${src.url}/any/path/the/author/likes?x=`, `${src.url}/plain`], newSk(), 19));
    for (let i = 0; i < 60 && !(src.sent.closed || src.sent.bytes >= total); i++) await sleep(250);
    await sleep(1_000);
    assert.ok(src.seen.length > 0, 'precondition: the seeder fetched from the address the note named');
    console.log(`# the seeder asked: ${src.seen.join(', ')}`);
    assert.ok(!src.seen.some((x) => x.includes('?')), 'an address with a query is not asked: whoever wrote the note would choose the whole request');
    const mib = (src.sent.bytes / 1048576).toFixed(0);
    assert.ok(src.sent.bytes <= 16 << 20, `a manifest is a few KB, yet the seeder took ${mib} MiB from a source an anonymous note named (all of it into memory: res.arrayBuffer(), no limit)`);
  } finally {
    await s.close();
    await src.close();
  }
});

test('review55 D2: a source that drips its answer holds the copy past the seeder’s own fetch deadline', { timeout: 120_000 }, async () => {
  const src = await source((res, sent) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const t = setInterval(() => {
      if (res.destroyed) return clearInterval(t);
      sent.bytes++;
      res.write(' ');
    }, 1_000);
    res.on('close', () => clearInterval(t));
  });
  const deadline = 3;
  const s = await setup(deadline);
  try {
    await s.pool.publish(wantEvent(randomBytes(32).toString('hex'), [src.url], newSk(), 19));
    for (let i = 0; i < 40 && !src.seen.length; i++) await sleep(250);
    assert.ok(src.seen.length > 0, 'precondition: the seeder is fetching from the dripping source');
    await sleep((deadline + 7) * 1000);
    assert.ok(src.sent.closed, `the seeder's fetch deadline is ${deadline} s, but ${deadline + 7} s later it is still taking one byte a second from the source (fetch has no signal; the deadline is looked at only between rounds)`);
  } finally {
    await s.close();
    await src.close();
  }
});
