/**
 * Adversarial review of 2026344 (the round 5 fixes). OhttpClient now asks a
 * key "its gateway could not read last time" after the others, for as long as
 * the page lives. The relay says so (a plain 400), and each encapsulated
 * request names its key (RFC 9458 §4.1: the key id is its first byte), so the
 * relay can set an order on one session and read it later. Passes on 3a8a5f8.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
const close = (s: Server) => new Promise<void>((r) => (s.closeAllConnections(), s.close(() => r())));

it('one 400 from the relay does not change which of a gateway’s two pinned keys this session’s later requests name (a mark the relay could read again from another address)', { timeout: 30_000 }, async () => {
  const target = createServer((_req, res) => void res.end('ok'));
  const base = await listen(target);
  const dir = await mkdtemp(join(tmpdir(), 'ppk-rd5-keys-'));
  // Two valid keys, as every gateway has from 30 days before a key's end (KEY_RENEW_DAYS).
  const exp = Math.floor(Date.now() / 1000) + 60 * 86_400;
  await writeFile(join(dir, 'k'), JSON.stringify({ keys: [1, 2].map((id) => ({ id, seed: randomBytes(32).toString('hex'), expires: exp + id })) }));
  const gw = await startOhttpGateway({ targets: [base], keyFile: join(dir, 'k') });
  const honest = await startOhttpRelay();
  const st = { lie: 0, ids: [] as number[] };
  const relay = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    if (req.method === 'POST') {
      st.ids.push(body[0]!); // all the relay needs: the key id, in clear
      if (st.lie > 0) return void (st.lie--, res.writeHead(400).end());
    }
    const r = await fetch(`${honest.url}${req.url}`, { method: req.method, headers: { 'Content-Type': req.headers['content-type'] ?? '' }, body: req.method === 'POST' ? new Uint8Array(body) : undefined });
    res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') ?? '' }).end(Buffer.from(await r.arrayBuffer()));
  });
  const url = await listen(relay);
  try {
    // The default check ('first'), the relay's /keys honest.
    const pins = await gw.pins();
    const session = async (lie: number) => {
      const c = new OhttpClient({ relay: url, gateways: { [base]: gw.gateway }, keys: { [gw.gateway]: pins } });
      st.lie = lie;
      await c.fetch(`${base}/first`).then((r) => r.text(), () => undefined);
      st.lie = 0;
      st.ids = [];
      for (let i = 0; i < 4; i++) assert.equal(await (await c.fetch(`${base}/later${i}`, { headers: { 'X-Cashu': `t${i}` } })).text(), 'ok');
      return [...st.ids];
    };
    const others = await session(0);
    const marked = await session(1);
    assert.deepEqual(marked, others, `after one 400 of the relay's own, this session's requests name key ${[...new Set(marked)]}, every other session's key ${[...new Set(others)]}`);
  } finally {
    await close(relay);
    await honest.close();
    await gw.close();
    await close(target);
    await rm(dir, { recursive: true, force: true });
  }
});
