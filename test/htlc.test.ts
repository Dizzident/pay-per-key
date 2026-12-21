import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

it('HTLC fair-exchange experiment: all scenarios hold', { skip: mintUp ? false : `no mint at ${MINT}`, timeout: 120_000 }, async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/experiments/htlc-fair-exchange.ts']);
  assert.equal((stdout.match(/^✔/gm) ?? []).length, 4, stdout);
  assert.doesNotMatch(stdout, /^✘/m);
});
