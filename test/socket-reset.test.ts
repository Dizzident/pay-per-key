/**
 * The mint's server closing a kept-alive socket just as the wallet reuses
 * it (a keep-alive timeout running out: Node's fetch fails with
 * UND_ERR_SOCKET; a browser sends such a request again itself). Loading the
 * mint, GETs only (info, keysets, keys), is tried once more, on a new
 * connection: the same requests again, nothing new for the mint to link.
 * A POST is never sent again by the wallet (one may have been carried out).
 * The linkability tests met this as a flake on ViewerWallet.open (item 7).
 * Needs the test mint.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

/**
 * A server in front of the mint that, once armed, closes the first socket
 * reused for a request (its second request on that socket) without
 * answering. Records every request: method, path, socket.
 */
async function resettingMint() {
  const seen: { method: string; path: string; socket: number }[] = [];
  const ids = new WeakMap<Socket, number>();
  const count = new Map<number, number>();
  let sockets = 0;
  const reset = { armed: false, at: -1 };
  const server: Server = createServer(async (req, res) => {
    const socket = ids.get(req.socket)!;
    const n = (count.get(socket) ?? 0) + 1;
    count.set(socket, n);
    seen.push({ method: req.method!, path: req.url!, socket });
    if (reset.armed && n > 1) {
      reset.armed = false;
      reset.at = seen.length - 1;
      return void req.socket.destroy();
    }
    const body = await new Promise<Buffer>((r) => {
      const parts: Buffer[] = [];
      req.on('data', (c: Buffer) => parts.push(c)).on('end', () => r(Buffer.concat(parts)));
    });
    const r = await fetch(MINT + req.url, { method: req.method, headers: { 'content-type': 'application/json' }, ...(body.length && { body: new Uint8Array(body) }) });
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' }).end(Buffer.from(await r.arrayBuffer()));
  });
  server.on('connection', (s: Socket) => ids.set(s, ++sockets));
  const url = await new Promise<string>((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(server.address() as { port: number }).port}`)));
  /** One request answered and its socket kept alive, idle (back in Node's pool a moment after): the next request reuses it. */
  const idleSocket = async () => {
    await (await fetch(`${url}/v1/info`)).arrayBuffer();
    await new Promise((r) => setTimeout(r, 50));
  };
  return { url, seen, reset, idleSocket, close: () => new Promise((r) => server.close(r)) };
}

describe('a kept-alive socket closed as it is reused (item 7; needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  it('loading the mint: the GET that met it is sent once more, on a new connection, and the wallet opens', async () => {
    const m = await resettingMint();
    try {
      await m.idleSocket();
      m.reset.armed = true;
      const w = await ViewerWallet.open(m.url);
      assert.ok(m.reset.at >= 0, 'precondition: a reused socket was closed');
      const met = m.seen[m.reset.at]!;
      const again = m.seen.slice(m.reset.at + 1).filter((x) => x.path === met.path);
      assert.equal(again.length, 1, `${met.path} sent once more`);
      assert.notEqual(again[0]!.socket, met.socket, 'on a new connection');
      assert.deepEqual(new Set(m.seen.map((x) => x.method)), new Set(['GET']), 'GETs only');
      assert.ok(w.wallet.keyChain.getAllKeysetIds().length > 0, 'the mint loaded');
    } finally {
      await m.close();
    }
  });

  it('a POST that meets it is not sent again: the request fails', async () => {
    const m = await resettingMint();
    try {
      const w = await ViewerWallet.open(m.url);
      await m.idleSocket();
      m.reset.armed = true;
      const before = m.seen.length;
      await assert.rejects(w.topUp(8));
      const met = m.seen[m.reset.at]!;
      assert.equal(met.method, 'POST', 'precondition: the POST met the reset');
      assert.equal(m.seen.slice(before).filter((x) => x.path === met.path).length, 1, 'sent once');
    } finally {
      await m.close();
    }
  });
});
