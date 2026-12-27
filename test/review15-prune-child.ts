/** For review15-prune.test.ts: a release agent or a key server, an hour on, while another program writes to its database. */
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newSecpKey } from '../src/lib/locked.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startReleaseAgent } from '../src/tube/release-agent.ts';
const dir = mkdtempSync(join(tmpdir(), 'ppk-review15-'));
const mintUrl = process.env.PPK_MINT!;
if (process.argv[2] === 'agent') await startReleaseAgent({ name: 'A', dir, mintUrl, sk: newSecpKey().sk, fee: 1, flushMs: 1000, ohttp: false });
else await startKeyServer({ outDir: dir, mintUrl, stateFile: join(dir, 'ks.db'), log: () => undefined });
const other = new DatabaseSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.db'))!));
const wait = Number(process.argv[3]);
const real = Date.now;
if (process.argv[4] === 'hour') Date.now = () => real() + 3_700_000;
other.exec('BEGIN IMMEDIATE'); // (as a copy being made, or a look with the sqlite program)
setTimeout(() => (other.exec('ROLLBACK'), console.log('still running'), process.exit(0)), wait);
