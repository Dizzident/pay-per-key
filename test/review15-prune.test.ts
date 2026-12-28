/** REVIEW15: db.prune() in a bare timer (keyserver.ts, release-agent.ts). Needs PPK_MINT. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { MINT, noMint } from './reviewret-lib.ts';
const run = (...args: string[]) => new Promise<{ code: number | null; out: string }>((done) => {
  const p = spawn(process.execPath, ['--import', 'tsx', new URL('./review15-prune-child.ts', import.meta.url).pathname, ...args], { env: { ...process.env, PPK_MINT: MINT } });
  let out = '';
  p.stdout.on('data', (d) => (out += d)), p.stderr.on('data', (d) => (out += d));
  p.on('exit', (code) => done({ code, out }));
});
for (const [who, ms] of [['agent', '5000'], ['keyserver', '18000']] as const)
  for (const when of ['now', 'hour'])
    it(`${who}: a database that is busy at the hourly clean-up does not end the program (${when === 'now' ? 'control: no clean-up due' : 'due'})`, { skip: noMint, timeout: 50_000 }, async (t) => {
      const r = await run(who, ms, when);
      t.diagnostic(`exit ${r.code}: ${r.out.replace(/\s+/g, ' ').slice(0, 500)}`);
      assert.equal(r.code, 0);
    });
