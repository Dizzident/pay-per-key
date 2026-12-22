/** Audit 2026-12-22, S7: the demo's probe of a service's port never hangs (src/cli/probe.ts). */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { answersOk, probe } from '../src/cli/probe.ts';

const listen = (s: Server | ReturnType<typeof httpServer>) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)));

it('a process that takes the connection and never answers is reported, within the time given', async () => {
  const silent = createServer(() => undefined); // accepts, says nothing
  const port = await listen(silent);
  try {
    const t = Date.now();
    assert.equal(await probe(`http://127.0.0.1:${port}/stats`, 300), 'silent');
    assert.equal(await answersOk(`http://127.0.0.1:${port}/stats`, 300), false);
    assert.ok(Date.now() - t < 3000, `gave up in ${Date.now() - t} ms`);
  } finally {
    silent.close();
  }
});

it('a service that answers, and a free port', async () => {
  const ok = httpServer((_q, r) => r.end('ok'));
  const port = await listen(ok);
  assert.equal(await probe(`http://127.0.0.1:${port}/`, 1000), 'answers');
  assert.equal(await answersOk(`http://127.0.0.1:${port}/`, 1000), true);
  await new Promise((r) => ok.close(r));
  assert.equal(await probe(`http://127.0.0.1:${port}/`, 1000), 'free');
});
