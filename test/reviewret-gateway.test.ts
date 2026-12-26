/**
 * One malformed request line must not end the process of a
 * server that has an OHTTP gateway (key server, seeder, mirror: all have one
 * by default). Run in a child process, since the failure is that it exits.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Send this request line as it is (fetch would tidy the path) and wait for the answer or the end of the connection. */
const raw = (port: number, line: string) =>
  new Promise<string>((resolve) => {
    const s = connect(port, '127.0.0.1', () => s.write(`${line}\r\nHost: x\r\nConnection: close\r\n\r\n`));
    let got = '';
    s.on('data', (d) => (got += String(d)));
    s.on('error', () => resolve(got));
    s.on('close', () => resolve(got));
  });

test('a mirror (and so any server with an OHTTP gateway) survives "GET //"', { timeout: 60_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-reviewret-gw-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const code = `
    import { startBlossom } from ${JSON.stringify(new URL('../src/tube/blossom.ts', import.meta.url).href)};
    const m = await startBlossom({ name: 'M', dir: ${JSON.stringify(join(dir, 'blobs'))} });
    console.log(m.url);`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  let err = '';
  child.stderr.on('data', (d) => (err += String(d)));
  const exited = new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
  const port = await new Promise<number>((resolve) => child.stdout.on('data', (d) => resolve(Number(new URL(String(d).trim()).port))));
  assert.match(await raw(port, 'GET / HTTP/1.1'), /^HTTP\/1\.1 /, 'control: it answers');
  await raw(port, 'GET // HTTP/1.1');
  const alive = await Promise.race([exited.then((c) => `exited with code ${c}: ${/\n(\w*Error[^\n]*)/.exec(err)?.[1] ?? err.slice(0, 300)}`), new Promise((r) => setTimeout(() => r('alive'), 1500))]);
  assert.equal(alive, 'alive');
});
