/**
 * Review 55: OHTTP gateways attached to project servers
 * (src/lib/ohttp-gateway.ts) and the relay they share (src/tube/relay.ts).
 * No mint needed. Each test fails on the current code for the reason in its
 * name, after checking its preconditions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { KeyConfig, OHTTPClient } from 'ohttp-ts';
import { attachOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { GATEWAY_PATH, OHTTP_SUITE, directFetch } from '../src/lib/ohttp.ts';

const listen = (s: Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`)));
const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));

test('review55 O1: a gateway attached to a server fetches any address an inner request names in its path, and hands back the answer', async () => {
  // A service only this machine can reach (a mint's or database's local port, cloud metadata at 169.254.169.254).
  const internal = createServer((req, res) => res.end(`internal only: ${req.method} ${req.url}`));
  const internalUrl = await listen(internal);
  // A project server (a stand-in for a key server, seeder, mirror or search node) with its gateway attached, as each has by default.
  const app = createServer((req, res) => res.end(`app: ${req.url}`));
  const appUrl = await listen(app);
  await attachOhttpGateway(app);
  try {
    // Anyone may do this: the key configuration is public, and the gateway takes requests from anywhere, not only via a relay.
    const keys = KeyConfig.select(OHTTP_SUITE, KeyConfig.parseMultiple(new Uint8Array(await (await directFetch(`${appUrl}${GATEWAY_PATH}`)).arrayBuffer())));
    const ask = async (url: string) => {
      const { init, context } = await new OHTTPClient(OHTTP_SUITE, keys).encapsulateRequest(new Request(url));
      return (await context.decapsulateResponse(await directFetch(`${appUrl}${GATEWAY_PATH}`, init))).text();
    };
    assert.equal(await ask(`${appUrl}/hello`), 'app: /hello', 'control: the server itself is served');
    assert.match(await ask(`http://127.0.0.1:${new URL(internalUrl).port}/x`), /does not serve that origin/, 'control: another origin is refused');
    // The server's own origin, with a path that begins with two slashes: resolved against the server's address, it names another host.
    const got = await ask(`${appUrl}//127.0.0.1:${new URL(internalUrl).port}/admin?all`);
    assert.ok(!got.startsWith('internal only'), `the gateway serves only its own server, yet it fetched another address and returned "${got}"`);
  } finally {
    await close(app);
    await close(internal);
  }
});
