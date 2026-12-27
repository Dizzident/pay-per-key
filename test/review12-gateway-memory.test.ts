/**
 * Clients who ask for a file through the gateway for private requests, and read nothing of the answer. Asked for directly,
 * it is read from the disk as they take it (87c5240, test/held-up.test.ts). Says what should hold: through the gateway,
 * too, a few clients who have paid nothing do not fill the memory. Needs no mint.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { GATEWAY_PATH, OhttpClient, fetchGatewayPins } from '../src/lib/ohttp.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { uploadBlob } from '../src/tube/nostr.ts';
import { Cleanup, bodyOf, listen, newSk, sha, sleep } from './reviewret-lib.ts';

const MB = 1 << 20;
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

describe('a mirror whose files are asked for through its gateway', { timeout: 60_000 }, () => {
  it('does not hold a file in memory for each client who reads nothing', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await mkdtemp(join(tmpdir(), 'ppk-review12-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    const mirror = await startBlossom({ name: 'M', dir });
    clean.add(() => (mirror.server.closeAllConnections(), mirror.close()));
    const file = new Uint8Array(randomBytes(12 * MB));
    await uploadBlob(mirror.url, file, 'video/mp2t', sha(file), newSk(), 'a segment');
    // What a viewer's program sends, one for each client (this relay only writes it down).
    const sent: Buffer[] = [];
    const relay = await listen(async (req, res) => (sent.push(await bodyOf(req)), res.writeHead(502).end()));
    clean.add(relay.close);
    const pins = await fetchGatewayPins(`${mirror.url}${GATEWAY_PATH}`);
    const viewer = new OhttpClient({ relay: relay.url, keys: { [`${mirror.url}${GATEWAY_PATH}`]: pins as never }, check: 'off' });
    const N = 40;
    while (sent.length < N) await viewer.fetch(`${mirror.url}/${sha(file)}`).catch(() => undefined);
    const port = Number(new URL(mirror.url).port);
    const held = async (ask: (i: number) => string | Buffer) => {
      gc();
      const before = process.memoryUsage().arrayBuffers;
      const clients = Array.from({ length: N }, (_, i) => {
        const s = connect(port, '127.0.0.1');
        s.on('error', () => undefined);
        s.pause();
        s.write(ask(i));
        return s;
      });
      // The most held at any time, so also while answers are being read and encrypted.
      let most = 0;
      for (const end = Date.now() + 6000; Date.now() < end; await sleep(10)) {
        gc(); // (what is held, not what has not been cleared away yet)
        most = Math.max(most, process.memoryUsage().arrayBuffers - before);
      }
      for (const s of clients) s.destroy();
      await sleep(500);
      return most / MB;
    };
    const directly = await held(() => `GET /${sha(file)} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    const through = await held((i) => Buffer.concat([Buffer.from(`POST ${GATEWAY_PATH} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Type: message/ohttp-req\r\nContent-Length: ${sent[i]!.length}\r\n\r\n`), sent[i]!]));
    t.diagnostic(`${N} clients who read nothing of a file of 12 MB: ${directly.toFixed(0)} MB held if they ask directly, ${through.toFixed(0)} MB through the gateway`);
    assert.ok(directly < 100, 'control');
    // (256 MB at most, for all of them together.)
    assert.ok(through < 290, `${through.toFixed(0)} MB held for ${N} clients who have paid nothing, and as much more for each other one`);
    // Whoever does read is still served, once those are gone.
    const through2 = await listen(async (req, res) => {
      const r = await fetch(`${mirror.url}${GATEWAY_PATH}`, { method: 'POST', headers: { 'Content-Type': 'message/ohttp-req' }, body: await bodyOf(req) });
      res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') ?? '' }).end(Buffer.from(await r.arrayBuffer()));
    });
    clean.add(through2.close);
    const reader = new OhttpClient({ relay: through2.url, keys: { [`${mirror.url}${GATEWAY_PATH}`]: pins as never }, check: 'off' });
    const got = await reader.fetch(`${mirror.url}/${sha(file)}`);
    assert.equal((await got.arrayBuffer()).byteLength, file.length);
  });
});
