/**
 * Review of dac8852 (MAXREVIEW3.md): what a stranger can leave with a watchtower (src/tube/watchtower.ts: an upload may be
 * 1 MB, for a time as far ahead as it says, and every look at what is due reads all of them). Says what should hold. The
 * tower runs as a program of its own, with a heap of 200 MB in place of Node's 2 to 4 GB, so that 100 uploads do here
 * what 1,000 to 2,000 do there. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { newSecpKey } from '../src/lib/locked.ts';
import { signTowerUpload, startWatchtower, towerAccount } from '../src/tube/watchtower.ts';
import { bodyOf, Cleanup, listen, MINT, noMint, sleep } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

describe('a watchtower as a program, to which a stranger sends 150 closes', { skip: noMint, timeout: 100_000 }, () => {
  for (const [title, bytes, days] of [['still runs, and starts again (control: closes of an ordinary size)', 4_000, 7], ['still runs, and starts again', 990_000, 7], ['takes none for the year 3000', 4_000, 0]] as [string, number, number][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const dir = await dirFor(clean);
      const file = join(dir, 'tower.mts');
      await writeFile(file, `import { startWatchtower } from ${JSON.stringify(new URL('../src/tube/watchtower.ts', import.meta.url).href)};\nconst t = await startWatchtower({ name: 'T', dir: ${JSON.stringify(join(dir, 'state'))}, mintUrl: ${JSON.stringify(MINT)}, fee: 0, checkMs: 1000 });\nconsole.log('URL ' + t.url);\n`);
      /** Starts it; its address, or undefined if it ended before it had one. */
      const start = async () => {
        const p = spawn(process.execPath, ['--max-old-space-size=200', '--import', 'tsx', file], { cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
        clean.add(async () => void p.kill('SIGKILL'));
        const s = { out: '', exit: undefined as string | undefined };
        for (const from of [p.stdout, p.stderr]) from.on('data', (x: Buffer) => (s.out += x.toString()));
        const ended = new Promise<void>((r) => p.once('exit', (code, signal) => ((s.exit = signal ?? String(code)), r())));
        for (const until = Date.now() + 20_000; Date.now() < until && !s.exit && !/URL \S+/.test(s.out); ) await sleep(50);
        return { url: /URL (\S+)/.exec(s.out)?.[1], p, s, ended };
      };
      const answers = (url?: string) => (url ? fetch(`${url}/tower/info`, { signal: AbortSignal.timeout(5000) }).then((r) => r.status, () => 'no answer') : 'not started');
      let tower = await start();
      assert.equal(await answers(tower.url), 200, `control: it runs: ${tower.s.out.slice(-300)}`);
      const sk = newSecpKey().sk;
      const secret = 'x'.repeat(bytes);
      let [taken, ended] = [0, 0];
      for (let i = 0; i < 150; i++) {
        if (tower.s.exit) (ended++, (tower = await start())); // (its operator's service manager starts it again)
        if (!tower.url) break;
        const channel = randomBytes(32).toString('hex');
        const body = JSON.stringify(signTowerUpload(sk, channel, { balance: 1, closeBy: days ? Math.floor(Date.now() / 1000) + days * 86_400 : 32_503_680_000, swap: { inputs: [{ id: '00', amount: 1, secret, C: '02' }], outputs: [{ id: '00', amount: 1, B_: '02' }] } }));
        if ((await fetch(`${tower.url}/tower/${towerAccount(sk)}/${channel}`, { method: 'POST', body }).then((r) => r.status, () => 0)) === 200) taken++;
      }
      await sleep(2000);
      if (!tower.s.exit) (tower.p.kill('SIGTERM'), await tower.ended);
      // The stranger has gone. It is started twice more.
      const later: unknown[] = [];
      for (let i = 0; i < 2; i++) {
        const again = await start();
        await sleep(2000);
        later.push(again.s.exit ? (/heap out of memory/.test(again.s.out) ? 'heap out of memory' : 'ended') : await answers(again.url));
        if (!again.s.exit) (again.p.kill('SIGTERM'), await again.ended);
      }
      t.diagnostic(`${taken} uploads of ${bytes} bytes taken, to be handed in ${days ? `in ${days} days` : 'in the year 3000'}; meanwhile it ended by itself ${ended} times; started twice after that: ${later.join(', ')}`);
      assert.equal(taken, bytes < 64_000 && days ? 150 : 0, 'an upload has the size of a close, and the time of one');
      assert.deepEqual([ended, ...later], [0, 200, 200], 'it keeps them for good, and reads all of them at its start and every five seconds: once they are too many, it ends each time that it is started, until its operator empties the database by hand');
    });
});

describe('a watchtower whose mint takes longer than its looks are apart', { skip: noMint, timeout: 30_000 }, () => {
  it('hands a close in once, and not again before it has the answer', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    let swaps = 0;
    const mint = await listen(async (req, res) => {
      const body = (await bodyOf(req)).toString();
      if (req.url === '/v1/swap') return void swaps++, await sleep(1500), void res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"signatures":[]}');
      const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body }) });
      res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text());
    });
    clean.add(mint.close);
    const tower = await startWatchtower({ name: 'T', dir: await dirFor(clean), mintUrl: mint.url, fee: 0, checkMs: 200 });
    clean.add(() => tower.close());
    const sk = newSecpKey().sk;
    const channel = randomBytes(32).toString('hex');
    const swap = { inputs: [{ id: '00', amount: 1, secret: 's', C: '02' }], outputs: [{ id: '00', amount: 1, B_: '02' }] };
    const body = JSON.stringify(signTowerUpload(sk, channel, { balance: 1, closeBy: Math.floor(Date.now() / 1000) - 1, swap }));
    assert.equal((await fetch(`${tower.url}/tower/${towerAccount(sk)}/${channel}`, { method: 'POST', body })).status, 200);
    await sleep(2500);
    assert.deepEqual([swaps, tower.stats.submitted], [1, 1], 'each look handed it in anew, at a mint that may count its requests');
  });
});
