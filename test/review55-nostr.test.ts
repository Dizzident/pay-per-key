/**
 * Review 55: the project's Nostr relay (src/tube/relay.ts) and relay client
 * (RelayPool, src/tube/nostr.ts). Each runs in a child process here, so that a
 * crash shows as the process exiting. No mint needed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { generateSecretKey } from 'nostr-tools/pure';
import { sign } from '../src/tube/nostr.ts';

const src = (p: string) => pathToFileURL(resolve(p)).href;
const newSk = () => Buffer.from(generateSecretKey()).toString('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run `code` (an ES module) in a child Node with tsx; resolves once it prints its first line. */
function child(code: string) {
  const p = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  const exited = new Promise<number | null>((r) => p.on('exit', (c) => r(c)));
  p.stderr!.on('data', (d) => (err += String(d)));
  const first = new Promise<string>((r, j) => {
    p.stdout!.on('data', (d) => {
      out += String(d);
      if (out.includes('\n')) r(out.split('\n')[0]!);
    });
    void exited.then((c) => j(new Error(`child exited (${c}) before answering: ${err.slice(-300)}`)));
  });
  first.catch(() => undefined); // (awaited where it matters)
  return { p, first, exited, output: () => out, errors: () => err };
}
const alive = (p: ChildProcess) => p.exitCode === null && p.signalCode === null;

/** One message to a relay, and what it sends back within `ms`. */
async function talk(url: string, msgs: unknown[], ms = 500) {
  const ws = new WebSocket(url);
  const got: unknown[] = [];
  ws.onmessage = (m) => got.push(JSON.parse(String(m.data)));
  await new Promise<void>((r, j) => ((ws.onopen = () => r()), (ws.onerror = () => j(new Error('cannot connect')))));
  for (const m of msgs) ws.send(JSON.stringify(m));
  await sleep(ms);
  ws.close();
  return got;
}

test('review55 N1: one malformed filter from anyone kills the relay process (the site runs its relay in-process)', { timeout: 30_000 }, async () => {
  const relay = child(`import { startRelay } from ${JSON.stringify(src('src/tube/relay.ts'))}; const r = await startRelay({ name: 'N1' }); console.log(r.url);`);
  try {
    const url = await relay.first;
    const ev = sign({ kind: 1, content: 'hello', tags: [] }, newSk());
    const control = await talk(url, [['EVENT', ev], ['REQ', 'a', { kinds: [1] }]]);
    assert.ok(control.some((m) => Array.isArray(m) && m[0] === 'EOSE'), `control: the relay answers a well-formed request (${JSON.stringify(control)})`);
    await talk(url, [['REQ', 'b', { ids: 1 }]]).catch(() => []);
    await Promise.race([relay.exited, sleep(1_000)]);
    assert.ok(alive(relay.p), `a relay should refuse a malformed filter, yet its process exited (${relay.p.exitCode}): ${relay.errors().split('\n').find((l) => /Error/.test(l)) ?? ''}`);
  } finally {
    relay.p.kill();
  }
});

test('review55 N2: any relay can kill a Node process that reads it (backup agents, auditors, checkers, seeders) with one "null" message', { timeout: 30_000 }, async () => {
  // A relay of its own: answers every request with `answer`.
  const relayAnswering = async (answer: (sub: string) => string) => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss.on('listening', () => r()));
    wss.on('connection', (ws) => ws.on('message', (d) => {
      const m = JSON.parse(String(d)) as unknown[];
      if (m[0] === 'REQ') ws.send(answer(String(m[1])));
    }));
    return { url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`, close: () => new Promise<void>((r) => wss.close(() => r())) };
  };
  const reader = (url: string) =>
    child(`import { RelayPool } from ${JSON.stringify(src('src/tube/nostr.ts'))}; const r = await new RelayPool([${JSON.stringify(url)}]).query([{ kinds: [1] }]).then((x) => 'events: ' + x.events.length, (e) => 'error: ' + e.message); console.log(r); process.exit(0);`);
  const honest = await relayAnswering((sub) => JSON.stringify(['EOSE', sub]));
  const hostile = await relayAnswering(() => 'null');
  try {
    const a = reader(honest.url);
    assert.equal(await a.first, 'events: 0', 'control: a query of an honest relay ends');
    const b = reader(hostile.url);
    const code = await Promise.race([b.exited, sleep(5_000).then(() => 'still running')]);
    assert.ok(b.output().length > 0 && code === 0, `a relay's bad answer should be ignored, yet the reading process exited (${code}) without an answer: ${b.errors().split('\n').find((l) => /Error/.test(l)) ?? ''}`);
  } finally {
    await honest.close();
    await hostile.close();
  }
});
