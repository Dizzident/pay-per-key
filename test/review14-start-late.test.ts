/** REVIEW14: of two mints one hangs, and the other comes up two seconds after the program (openEach). Needs no mint. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { StateDb } from '../src/lib/state-db.ts';
import { mintTables, openEach } from '../src/lib/mint-tables.ts';
import { sleep } from './reviewret-lib.ts';

for (const hangs of [false, true])
  it(`starts soon after the second is up (the first ${hangs ? 'hangs' : 'refuses: control'})`, { timeout: 90_000 }, async (t) => {
    const began = Date.now();
    const db = new StateDb(':memory:');
    // (A hanging mint: one request, ended after the 60 s of mint-manners.ts.)
    const open = async (url: string) => {
      if (url.includes('a')) await sleep(hangs ? 60_000 : 0);
      if (url.includes('a') || Date.now() - began < 2000) throw new Error('away');
      return url;
    };
    await openEach(mintTables(db, ['http://a', 'http://b']), open, () => true, () => undefined);
    t.diagnostic(`started after ${((Date.now() - began) / 1000).toFixed(1)} s`);
    assert.ok(Date.now() - began < 30_000);
  });
