/**
 * Review of 82d76db (MAXREVIEW3.md): a stranger who keeps to what a watchtower takes (src/tube/watchtower.ts: 64 kB an
 * upload, 31 days ahead). The tower runs as a program of its own with a heap of 128 MB. Says what should hold. Needs a
 * test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { newSecpKey } from '../src/lib/locked.ts';
import { signTowerUpload, towerAccount } from '../src/tube/watchtower.ts';
import { Cleanup, MINT, noMint, sleep } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

describe('a watchtower as a program, to which a stranger sends 2,000 closes as large as it takes them', { skip: noMint, timeout: 150_000 }, () => {
  it('still runs, answers others at once, and starts again', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await dirFor(clean);
    const file = join(dir, 'tower.mts');
    await writeFile(file, `import { startWatchtower } from ${JSON.stringify(new URL('../src/tube/watchtower.ts', import.meta.url).href)};\nconst t = await startWatchtower({ name: 'T', dir: ${JSON.stringify(join(dir, 'state'))}, mintUrl: ${JSON.stringify(MINT)}, fee: 0, checkMs: 500 });\nconsole.log('URL ' + t.url);\n`);
    const start = async () => {
      const p = spawn(process.execPath, ['--max-old-space-size=128', '--import', 'tsx', file], { cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
      clean.add(async () => void p.kill('SIGKILL'));
      const s = { out: '', exit: undefined as string | undefined };
      for (const from of [p.stdout, p.stderr]) from.on('data', (x: Buffer) => (s.out += x.toString()));
      const ended = new Promise<void>((r) => p.once('exit', (code, signal) => ((s.exit = signal ?? String(code)), r())));
      const at = Date.now();
      while (Date.now() < at + 40_000 && !s.exit && !/URL \S+/.test(s.out)) await sleep(20);
      return { url: /URL (\S+)/.exec(s.out)?.[1], p, s, ended, ms: Date.now() - at };
    };
    /** The slowest of twenty questions. */
    const slowest = async (url: string) => {
      let ms = 0;
      for (let i = 0; i < 20; i++) {
        const at = performance.now();
        await fetch(`${url}/tower/info`).then((r) => r.text(), () => (ms = Infinity));
        ms = Math.max(ms, performance.now() - at);
        await sleep(60);
      }
      return Math.round(ms);
    };
    const tower = await start();
    assert.ok(tower.url, `control: it runs: ${tower.s.out.slice(-300)}`);
    const sk = newSecpKey().sk;
    const closeBy = Math.floor(Date.now() / 1000) + 30 * 86_400;
    const secret = 'x'.repeat(63_000);
    let taken = 0;
    const send = async () => {
      const channel = randomBytes(32).toString('hex');
      const body = JSON.stringify(signTowerUpload(sk, channel, { balance: 1, closeBy, swap: { inputs: [{ id: '00', amount: 1, secret, C: '02' }], outputs: [{ id: '00', amount: 1, B_: '02' }] } }));
      if ((await fetch(`${tower.url}/tower/${towerAccount(sk)}/${channel}`, { method: 'POST', body }).then((r) => r.status, () => 0)) === 200) taken++;
    };
    for (let i = 0; i < 250 && !tower.s.exit; i++) await Promise.all(Array.from({ length: 8 }, send));
    const slow = tower.s.exit ? Infinity : await slowest(tower.url);
    if (!tower.s.exit) (tower.p.kill('SIGTERM'), await tower.ended);
    const again = await start();
    const slowAfter = again.url ? await slowest(again.url) : Infinity;
    t.diagnostic(`${taken} uploads of 63 kB taken; its slowest answer then: ${slow} ms; its next start took ${(again.ms / 1000).toFixed(1)} s (the first ${(tower.ms / 1000).toFixed(1)} s), and its slowest answer after that ${slowAfter} ms`);
    assert.equal(taken, 2000, 'control: they are within its limits');
    assert.ok(slow < 1000 && again.url && slowAfter < 1000, 'what strangers leave there must not cost it more than room on its disk');
  });
});
