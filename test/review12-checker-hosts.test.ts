/**
 * Review 12 (REVIEW12.md): the checker program (`npm run tube:checker`) and a backup whose pieces are at several hosts,
 * as all are. No mint needed.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RelayPool, pubkeyOf, storageOfferEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup, listen, newSk, now, sleep, until } from './reviewret-lib.ts';

describe('the checker program', { timeout: 120_000 }, () => {
  it('takes a job whose pieces are at three storage hosts that all announce themselves', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const root = await mkdtemp(join(tmpdir(), 'ppk-review12-'));
    clean.add(() => rm(root, { recursive: true, force: true }));
    const relay = await startRelay({ name: 'R', port: 0 });
    clean.add(() => relay.close());
    const pool = new RelayPool([relay.url]);
    clean.add(() => pool.close());
    const hosts: string[] = [];
    for (let i = 0; i < 3; i++) {
      const sk = newSk();
      const h = await listen((req, res) => void res.end(req.url === '/storage/info' ? JSON.stringify({ pubkey: pubkeyOf(sk) }) : ''));
      clean.add(h.close);
      hosts.push(h.url);
      const took = await pool.publish(storageOfferEvent({ url: h.url, pricePerGBMonth: 10, unit: 'sat', mint: 'http://127.0.0.1:1', periodSec: 60, maxBytes: 1e9 }, sk));
      assert.ok([...took.values()].every((x) => x.ok));
    }
    await writeFile(join(root, 'network.json'), JSON.stringify({ relays: [{ url: relay.url }] }));
    const p = spawn(process.execPath, ['--import', 'tsx', 'src/cli/tube-checker.ts', '--root', root, '--name', 'T', '--port', '0'], { cwd: new URL('..', import.meta.url).pathname });
    clean.add(() => p.kill());
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    const url = () => /backup checker at (\S+)/.exec(out)?.[1];
    assert.ok(await until(() => !!url(), 60_000), out);
    const hex = () => randomBytes(32).toString('hex');
    const job = { token: hex(), until: now() + 86_400, pieces: hosts.map((h) => ({ url: h, sha256: hex(), root: hex(), size: 100_000, chunkSize: 1024, everySec: 3600, pay: [] })) };
    const put = async () => {
      const r = await fetch(`${url()}/checker/job`, { method: 'PUT', body: JSON.stringify(job) });
      return `${r.status} ${await r.text()}`;
    };
    const answers = [await put()];
    // (`tube:backup --leave` gives up at the first refusal, and says "already left to checkers" the next time.)
    for (let i = 0; i < 2; i++) {
      await sleep(10_500);
      answers.push(await put());
    }
    t.diagnostic(`the same job three times, 10 s apart: ${answers.join(' | ')}`);
    assert.match(answers[0]!, /^200 /, 'it learns of one host at a time, 10 s apart: a job for several is refused');
  });
});
