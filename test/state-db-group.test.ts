/**
 * Group commit keeps the key server's guarantee: nothing that durable()
 * released can be lost in a crash, writes inside atomic() are all-or-nothing,
 * and a crash before the commit loses only writes nobody was told about.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StateDb } from '../src/lib/state-db.ts';

const peek = (file: string, k: string) => {
  const other = new DatabaseSync(file, { readOnly: true });
  try {
    return (other.prepare("SELECT v FROM state WHERE ns = 't' AND k = ?").get(k) as { v: string } | undefined)?.v;
  } finally {
    other.close();
  }
};

describe('StateDb group commit', () => {
  it('a write is visible at once to its own process, on disk only once durable() resolves', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'ppk-gc-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 's.db');
    const db = new StateDb(file, { groupCommitMs: 50 });
    const tab = db.table<number>('t');
    tab.put('a', 1);
    assert.equal(tab.get('a'), 1, 'readers in this process see it immediately');
    assert.equal(peek(file, 'a'), undefined, 'not committed yet');
    let done = false;
    const p = db.durable().then(() => (done = true));
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(done, false, 'durable() waits for the group commit');
    await p;
    assert.equal(peek(file, 'a'), '1', 'committed once durable() resolved');
    db.close();
  });

  it('atomic() inside a group is all-or-nothing', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'ppk-gc-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 's.db');
    const db = new StateDb(file, { groupCommitMs: 5 });
    const tab = db.table<number>('t');
    tab.put('keep', 1);
    assert.throws(() =>
      db.atomic(() => {
        tab.put('x', 1);
        tab.put('y', 2);
        throw new Error('boom');
      }),
    );
    assert.equal(tab.get('x'), undefined);
    assert.equal(tab.get('y'), undefined);
    assert.equal(tab.get('keep'), 1, 'the rest of the group survives');
    await db.durable();
    assert.equal(peek(file, 'keep'), '1');
    assert.equal(peek(file, 'x'), undefined);
    db.close();
  });

  it('a process killed right after durable() resolved keeps the write; one killed before the commit loses only the unannounced write', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'ppk-gc-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, 's.db');
    // The child writes 'sold', waits for durable(), says so, writes 'pending', and is SIGKILLed before that commits.
    const code = `
      import { StateDb } from ${JSON.stringify(new URL('../src/lib/state-db.ts', import.meta.url).pathname)};
      const db = new StateDb(${JSON.stringify(file)}, { groupCommitMs: 60_000 });
      const t = db.table('t');
      for (let i = 0; i < 100; i++) t.put('sold' + i, i);
      const p = db.durable();
      db.commitGroup(); // what the timer would do
      await p;
      t.put('pending', 1);
      process.stdout.write('durable\\n');
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((resolve) => child.stdout.on('data', (d: Buffer) => d.toString().includes('durable') && resolve()));
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
    const db = new StateDb(file);
    const tab = db.table<number>('t');
    for (let i = 0; i < 100; i++) assert.equal(tab.get('sold' + i), i, `sold${i} survived the kill`);
    assert.equal(tab.get('pending'), undefined, 'the uncommitted write is gone, and nobody was told it was stored');
    db.close();
  });
});
