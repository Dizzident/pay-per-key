/**
 * An upload to a mirror by someone who may not upload. Says what should hold (docs/REVIEW-55: what strangers can ask for
 * without paying does not fill a program's memory): its authorization names the file's hash (BUD-11), so it can be looked
 * at before the body is taken, and a body need not be in memory as a whole. Needs no mint.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBlossom } from '../src/tube/blossom.ts';
import { Cleanup, sleep } from './reviewret-lib.ts';

const MB = 1 << 20;

describe('an upload that a mirror will refuse', { timeout: 60_000 }, () => {
  it('is not held in memory', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await mkdtemp(join(tmpdir(), 'ppk-review12-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    const mirror = await startBlossom({ name: 'M', dir });
    clean.add(() => (mirror.server.closeAllConnections(), mirror.close()));
    assert.equal((await fetch(`${mirror.url}/upload`, { method: 'PUT', body: 'x' })).status, 401, 'control: nobody may who does not say who they are');
    const body = Buffer.alloc(50 * MB, 1);
    const before = process.memoryUsage().arrayBuffers;
    const N = 6;
    let answered = 0;
    const clients = Array.from({ length: N }, () => {
      const s = connect(Number(new URL(mirror.url).port), '127.0.0.1');
      s.on('error', () => undefined);
      s.once('data', () => answered++);
      s.write(`PUT /upload HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length + 1}\r\n\r\n`);
      s.write(body);
      return s;
    });
    clean.add(() => void clients.forEach((s) => s.destroy()));
    let most = 0;
    for (let i = 0; i < 40; i++) (await sleep(100), (most = Math.max(most, process.memoryUsage().arrayBuffers - before)));
    t.diagnostic(`${N} uploads of 50 MB without any authorization: ${(most / MB).toFixed(0)} MB held, ${answered} answered`);
    assert.ok(most < 100 * MB, `${(most / MB).toFixed(0)} MB held for ${N} uploads that say nothing of who sends them`);
  });
});
