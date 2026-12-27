/** REVIEW13: strangers' offers that name a real storage host's address must not keep the checker from knowing it. Needs no mint. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RelayPool, pubkeyOf, storageOfferEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup, listen, newSk, now, until } from './reviewret-lib.ts';

for (const strangers of [0, 20])
  it(`a host is known although ${strangers} strangers announce its address too`, { timeout: 60_000 }, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const root = await mkdtemp(join(tmpdir(), 'ppk-review13-'));
    clean.add(() => rm(root, { recursive: true, force: true }));
    const relay = await startRelay({ name: 'R', port: 0 });
    clean.add(() => relay.close());
    const pool = new RelayPool([relay.url]);
    clean.add(() => pool.close());
    const sk = newSk();
    const h = await listen((req, res) => void res.end(req.url === '/storage/info' ? JSON.stringify({ pubkey: pubkeyOf(sk) }) : ''));
    clean.add(h.close);
    const offer = async (key: string) => assert.ok([...(await pool.publish(storageOfferEvent({ url: h.url, pricePerGBMonth: 10, unit: 'sat', mint: 'http://127.0.0.1:1', periodSec: 60, maxBytes: 1e9 }, key))).values()].every((x) => x.ok), 'control: the relay takes it');
    await offer(sk);
    if (strangers) await new Promise((r) => setTimeout(r, 1100)); // (later than the host's own)
    for (let i = 0; i < strangers; i++) await offer(newSk());
    await writeFile(join(root, 'network.json'), JSON.stringify({ relays: [{ url: relay.url }] }));
    const p = spawn(process.execPath, ['--import', 'tsx', 'src/cli/tube-checker.ts', '--root', root, '--name', 'T', '--port', '0'], { cwd: new URL('..', import.meta.url).pathname });
    clean.add(() => p.kill());
    let out = '';
    for (const s of [p.stdout, p.stderr]) s.on('data', (d) => (out += d));
    const url = () => /backup checker at (\S+)/.exec(out)?.[1];
    assert.ok(await until(() => !!url(), 30_000), out);
    const hex = () => randomBytes(32).toString('hex');
    const job = { token: hex(), until: now() + 86_400, pieces: [{ url: h.url, sha256: hex(), root: hex(), size: 100_000, chunkSize: 1024, everySec: 3600, pay: [] }] };
    const r = await fetch(`${url()}/checker/job`, { method: 'PUT', body: JSON.stringify(job) });
    assert.equal(r.status, 200, await r.text());
  });
