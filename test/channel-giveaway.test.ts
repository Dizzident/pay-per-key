/**
 * Leftover channels (docs/CHANNELS.md, "Leftover channels"): a viewing's
 * channel holds at most CHANNEL_SEGMENTS keys, and a viewing cut short gives
 * what is left in it to the creator at pagehide, through the same OHTTP path
 * as all key-server traffic (prepared in advance: nothing async can run as
 * the page goes).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { attachOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH, installOhttp } from '../src/lib/ohttp.ts';
import { CHANNEL_SEGMENTS, channelCapacity } from '../src/web/session.ts';

describe('leftover channels', () => {
  it('a channel holds at most 16 keys, so a tab closed mid-video leaves at most 16 keys’ worth (scripts/bench-channel-size.ts: no rebuffering added)', () => {
    assert.equal(CHANNEL_SEGMENTS, 16);
    assert.equal(channelCapacity(1000, 3), 16 * 3, 'a long video: 16 keys per channel');
    assert.equal(channelCapacity(5, 3), 5 * 3, 'the rest of a short video');
    assert.equal(channelCapacity(0, 3), 3, 'at least one key');
  });

  it('the give-away goes through the OHTTP relay as a request encapsulated in advance, sent at once with keepalive and no credentials', async () => {
    const seen: { method?: string; url?: string; body: string }[] = [];
    const target = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString() });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    const gw = await attachOhttpGateway(target);
    const relay = await startOhttpRelay({});
    const sent: { url: string; init?: RequestInit }[] = [];
    const native = globalThis.fetch;
    const spy: typeof fetch = (input, init) => (sent.push({ url: String(input), init }), native(input, init));
    const inst = installOhttp({ relay: relay.url, keys: { [`${base}${GATEWAY_PATH}`]: await gw.pins() }, check: 'off', mode: 'require', fetch: spy });
    try {
      const body = JSON.stringify({ sig: 'ab', final: { channel_id: 'cd', balance: 16, signature: 'ef' } });
      const ready = await inst.prepare(`${base}/channel/${'c'.repeat(64)}/close`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      assert.ok(ready, 'prepared');
      assert.equal(sent.length, 0, 'nothing sent while preparing (the key is pinned: no fetch)');
      ready.send(); // at pagehide: synchronous
      assert.equal(sent.length, 1, 'sent at once, not after an await');
      assert.ok(sent[0]!.url.startsWith(`${relay.url}/relay?gateway=`), `to the relay, not to the key server: ${sent[0]!.url}`);
      assert.equal(sent[0]!.init?.keepalive, true);
      assert.equal(sent[0]!.init?.credentials, 'omit');
      assert.ok(!new TextDecoder().decode(sent[0]!.init?.body as ArrayBuffer).includes('"final"'), 'the relay cannot read it');
      for (let i = 0; i < 50 && !seen.length; i++) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(seen, [{ method: 'POST', url: `/channel/${'c'.repeat(64)}/close`, body }], 'the key server gets the close, through the gateway');

      // Required OHTTP and no gateway for the server: nothing is prepared, so nothing goes out directly.
      assert.equal(await inst.prepare('http://127.0.0.1:9/channel/x/close', { method: 'POST', body: '{}' }), undefined);
    } finally {
      inst.uninstall();
      await relay.close();
      await new Promise((r) => target.close(r));
    }
  });
});
