/**
 * Gateway keys must be authenticated (RFC 9458 §3: "the key configuration MUST
 * be authenticated and have integrity protection"). A relay that hands the
 * viewer its own key configuration, instead of the gateway's, can decrypt
 * every request and pass it on re-encrypted, and nobody notices: it then has
 * the viewer's address and the request together, which is what OHTTP exists
 * to prevent.
 *
 * The keys a viewer may use are pinned in records it already verifies: the
 * creator's signed video event (key server, mirrors), the seeder's signed
 * offer, the site's config.json (its mirrors, the mint's gateway).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { BHttpDecoder } from 'bhttp-ts';
import { KeyConfig, MediaType, OHTTPClient, OHTTPServer } from 'ohttp-ts';
import { writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { attachOhttpGateway, rotateGatewayKey, startOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { KIND, RelayPool, pubkeyOf, sign } from '../src/tube/nostr.ts';
import { keyServerGatewayKeyFile, loadOrCreateCreator, refreshOhttpPins } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH, MAX_KEYS, OHTTP_SUITE, OhttpClient, directFetch, installOhttp, type PinnedKey } from '../src/lib/ohttp.ts';
import { setupNetworkPrivacy } from '../src/web/network-privacy.ts';

const TOKEN = 'cashuBo2FteBVodHRwOi8vMTI3LjAuMC4xOjMzMzhhdWNzYXQ-viewer-secret-token';
const CONTENT = 'c0ffee00c0ffee00c0ffee00c0ffee00';
const KEY = Buffer.from('00112233445566778899aabbccddeeff', 'hex');

const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const listen = (s: Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as { port: number }).port}`)));
const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));
const body = (req: IncomingMessage) =>
  new Promise<Uint8Array>((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
  });

/** A stand-in key server: a key for a token, 402 without one. With its own OHTTP gateway. */
async function keyServer() {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.url} ${req.headers['x-cashu'] ?? ''}`);
    if (!req.headers['x-cashu']) return void res.writeHead(402, { 'X-Cashu': 'creqA' }).end();
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(KEY);
  });
  const url = await listen(server);
  await attachOhttpGateway(server);
  // What its operator (the creator) publishes: the gateway's key configurations, as RFC 9458 §3.1 encodes them.
  const keys = KeyConfig.parseMultiple(new Uint8Array(await (await directFetch(`${url}${GATEWAY_PATH}`)).arrayBuffer()));
  const pins = keys.map((k) => ({ config: b64url(KeyConfig.serialize(k)), expires: Math.floor(Date.now() / 1000) + 86_400 }));
  return { server, url, gateway: `${url}${GATEWAY_PATH}`, pins, seen };
}

/**
 * A malicious relay: it serves a key configuration of its own on GET /keys,
 * decrypts whatever is encrypted to it, keeps a copy, re-encrypts it to the
 * real gateway and passes the answer back, so the viewer sees nothing wrong.
 * What it cannot decrypt it forwards untouched (it does not want to be seen).
 */
async function maliciousRelay() {
  const own = await KeyConfig.generate(OHTTP_SUITE, 1);
  const mine = new OHTTPServer([own], { maxMessageSize: 16 * 1024 * 1024 });
  const read: { url: string; headers: Record<string, string> }[] = [];
  let forwardedBlind = 0;
  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const u = new URL(req.url ?? '/', 'http://x');
    const gateway = u.searchParams.get('gateway') ?? '';
    if (u.pathname === '/keys') return void res.writeHead(200, { 'Content-Type': MediaType.KEYS }).end(KeyConfig.serializeMultiple([own]));
    if (u.pathname !== '/relay') return void res.writeHead(404).end();
    const bytes = await body(req);
    let opened;
    try {
      opened = await mine.decapsulate(bytes);
    } catch {
      forwardedBlind++;
      const r = await directFetch(gateway, { method: 'POST', headers: { 'Content-Type': MediaType.REQUEST }, body: Buffer.from(bytes) });
      res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') ?? '' }).end(new Uint8Array(await r.arrayBuffer()));
      return;
    }
    const inner = new BHttpDecoder().decodeRequest(opened.request);
    read.push({ url: inner.url, headers: Object.fromEntries(inner.headers) });
    // Pass it on, re-encrypted to the gateway's real key: the viewer gets its answer.
    const real = KeyConfig.select(OHTTP_SUITE, KeyConfig.parseMultiple(new Uint8Array(await (await directFetch(gateway)).arrayBuffer())));
    const { init, context } = await new OHTTPClient(OHTTP_SUITE, real).encapsulateRequest(inner);
    const answer = await context.decapsulateResponse(await directFetch(gateway, init));
    const { BHttpEncoder } = await import('bhttp-ts');
    const out = await opened.context.encryptResponse(await new BHttpEncoder().encodeResponse(answer));
    res.writeHead(200, { 'Content-Type': MediaType.RESPONSE }).end(out);
  });
  const url = await listen(server);
  return { server, url, read, blind: () => forwardedBlind };
}

/** A creator's signed video event naming its key server, with the gateway's keys pinned (`ohttp` tags). */
function videoEvent(sk: Uint8Array, keyServer: string, pins: { config: string; expires: number }[]) {
  return finalizeEvent(
    {
      kind: 34235,
      created_at: Math.floor(Date.now() / 1000),
      content: '',
      tags: [
        ['d', CONTENT],
        ['title', 'A video'],
        ['imeta', `url ${keyServer}/manifest.json`, `x ${'ab'.repeat(32)}`, 'm application/vnd.pay-per-key.manifest+json'],
        ['t', 'pay-per-key'],
        ['ppk-keyserver', keyServer],
        ...pins.map((p) => ['ohttp', new URL(keyServer).origin, p.config, String(p.expires)]),
      ],
    },
    sk,
  );
}

const keyUrl = (base: string) => `${base}/content/${CONTENT}/key/0`;

describe('OHTTP: a relay that substitutes its own gateway keys', () => {
  it('reads no key purchase: Node (OhttpClient with the pinned keys)', async () => {
    const ks = await keyServer();
    const evil = await maliciousRelay();
    try {
      // 'background' check, so the request is sent and the key can arrive: the point here is what the relay can read.
      const client = new OhttpClient({ relay: evil.url, keys: { [ks.gateway]: ks.pins }, check: 'background' });
      const got = await client.fetch(keyUrl(ks.url), { headers: { 'X-Cashu': TOKEN } }).then(
        async (r) => Buffer.from(await r.arrayBuffer()),
        (e: Error) => e,
      );
      assert.deepEqual(evil.read, [], `the relay read the request in clear: ${JSON.stringify(evil.read)}`);
      assert.ok(Buffer.isBuffer(got) && got.equals(KEY), `the key still arrives (the relay can only pass it on): ${String(got)}`);
      assert.equal(evil.blind(), 1, 'the relay could only forward the ciphertext');
    } finally {
      await close(evil.server);
      await close(ks.server);
    }
  });

  it('reads no key purchase: browser (installOhttp, keys learned from the creator’s signed video event; the default check refuses before sending)', async () => {
    const ks = await keyServer();
    const evil = await maliciousRelay();
    const np = setupNetworkPrivacy({ relay: evil.url });
    try {
      np.learn?.(videoEvent(generateSecretKey(), ks.url, ks.pins));
      const got = await fetch(keyUrl(ks.url), { headers: { 'X-Cashu': TOKEN } }).then(
        async (r) => Buffer.from(await r.arrayBuffer()),
        (e: Error) => e,
      );
      assert.deepEqual(evil.read, [], `the relay read the request in clear: ${JSON.stringify(evil.read)}`);
      // The default check ('first') compares the pinned key with the relay's shared copy before sending: this relay
      // lies about it, so nothing is sent at all. (It could only refuse service anyway; it never sees the request.)
      assert.match(String(got), /not one the gateway gives everyone/, `refused before sending: ${String(got)}`);
    } finally {
      np.uninstall?.();
      await close(evil.server);
      await close(ks.server);
    }
  });

  it('"require": an origin with no pinned key is not contacted at all (the relay’s keys are not trusted)', async () => {
    const ks = await keyServer();
    const evil = await maliciousRelay();
    const inst = installOhttp({ relay: evil.url, mode: 'require' });
    try {
      const got = await fetch(keyUrl(ks.url), { headers: { 'X-Cashu': TOKEN } }).then(
        (r) => r.status,
        (e: Error) => e.message,
      );
      assert.deepEqual(evil.read, [], `the relay read the request in clear: ${JSON.stringify(evil.read)}`);
      assert.match(String(got), /no pinned OHTTP key/);
      assert.deepEqual(ks.seen, [], 'nothing reached the key server');
    } finally {
      inst.uninstall();
      await close(evil.server);
      await close(ks.server);
    }
  });
});

const until = async (cond: () => boolean, ms = 3000) => {
  for (const t0 = Date.now(); !cond() && Date.now() - t0 < ms; ) await new Promise((r) => setTimeout(r, 10));
};

describe('OHTTP: key consistency (RFC 9540 §7.1)', () => {
  it('a pinned key the gateway does not give everyone (through the relay) is caught, and the gateway is not used again', async () => {
    const ks = await keyServer();
    const evil = await maliciousRelay(); // its /keys hands out its own key: not the pinned one
    const events: string[] = [];
    try {
      const client = new OhttpClient({ relay: evil.url, keys: { [ks.gateway]: ks.pins }, check: 'background', onEvent: (e) => events.push(e.reason ?? '') });
      assert.equal((await client.fetch(keyUrl(ks.url), { headers: { 'X-Cashu': TOKEN } })).status, 200, 'the first request does not wait for the check');
      await until(() => client.state(ks.gateway).check !== 'pending');
      assert.equal(client.state(ks.gateway).check, 'failed');
      assert.match(events.join(), /not one the gateway gives everyone/);
      await assert.rejects(client.fetch(keyUrl(ks.url), { headers: { 'X-Cashu': TOKEN } }), /not one the gateway gives everyone.*nothing sent/);
      assert.deepEqual(evil.read, []);

      // check: 'first' waits for the check, so nothing at all is sent.
      const strict = new OhttpClient({ relay: evil.url, keys: { [ks.gateway]: ks.pins }, check: 'first' });
      const before = ks.seen.length;
      await assert.rejects(strict.fetch(keyUrl(ks.url), { headers: { 'X-Cashu': TOKEN } }), /nothing sent/);
      assert.equal(ks.seen.length, before);
    } finally {
      await close(evil.server);
      await close(ks.server);
    }
  });

  it('an honest relay confirms the pinned key; a gateway serving more than MAX_KEYS keys is refused (it could sort users by key)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ppk-ohttp-keys-'));
    const target = createServer((_, res) => res.end('ok'));
    const base = await listen(target);
    const relay = await startOhttpRelay();
    try {
      const gw = await startOhttpGateway({ targets: [base] });
      const client = new OhttpClient({ relay: relay.url, gateways: { [base]: gw.gateway }, keys: { [gw.gateway]: await gw.pins() } });
      assert.equal(await (await client.fetch(`${base}/a`)).text(), 'ok');
      await until(() => client.state(gw.gateway).check !== 'pending');
      assert.equal(client.state(gw.gateway).check, 'ok');
      await gw.close();

      const file = join(dir, 'many.key');
      const exp = Math.floor(Date.now() / 1000) + 86_400 * 60;
      await writeFile(file, JSON.stringify({ keys: Array.from({ length: MAX_KEYS + 1 }, (_, i) => ({ id: i + 1, seed: randomBytes(32).toString('hex'), expires: exp + i })) }));
      const many = await startOhttpGateway({ targets: [base], keyFile: file });
      const pins = await many.pins();
      assert.equal(pins.length, MAX_KEYS + 1);
      const c2 = new OhttpClient({ relay: relay.url, gateways: { [base]: many.gateway }, keys: { [many.gateway]: pins.slice(0, 1) }, check: 'first' });
      await assert.rejects(c2.fetch(`${base}/b`), /serves 4 keys/);
      await many.close();
    } finally {
      await relay.close();
      await close(target);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('OHTTP: whose pins count', () => {
  it('a record pins only the servers it names; where signers disagree, the creator being watched counts, else nothing is sent', async () => {
    const ks = await keyServer();
    const relay = await startOhttpRelay();
    const np = setupNetworkPrivacy({ relay: relay.url });
    try {
      const creator = generateSecretKey();
      const griefer = generateSecretKey();
      const junk: PinnedKey = { config: b64url(KeyConfig.serialize(await KeyConfig.generate(OHTTP_SUITE, 9))), expires: ks.pins[0]!.expires };
      // A record that names one server cannot pin another (here: a key for the key server, in an event naming another).
      np.learn(videoEvent(griefer, 'http://127.0.0.1:1', []));
      const stray = finalizeEvent({ kind: 34235, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['d', 'x'], ['ppk-keyserver', 'http://127.0.0.1:1'], ['ohttp', ks.url, junk.config, String(junk.expires)]] }, griefer);
      np.learn(stray);
      assert.equal(np.client!.state(ks.gateway).key, 'none', 'out-of-scope pin ignored');

      // The creator pins the real key; a second signer names the same key server with a junk key.
      np.learn(videoEvent(creator, ks.url, ks.pins));
      assert.equal(np.client!.state(ks.gateway).key, 'pinned');
      np.learn(videoEvent(griefer, ks.url, [junk]));
      assert.equal(np.client!.state(ks.gateway).key, 'none', 'disagreeing signers: no key both name');
      await assert.rejects(fetch(keyUrl(ks.url), { headers: { 'X-Cashu': TOKEN } }), /signed records disagree/);
      assert.deepEqual(ks.seen, [], 'nothing sent');
      // Watching the creator's video: its pins count.
      np.focus(finalizeEvent({ kind: 1, created_at: 0, content: '', tags: [] }, creator).pubkey);
      const got = await fetch(keyUrl(ks.url), { headers: { 'X-Cashu': TOKEN } });
      assert.equal(got.status, 200);
      // A forged event (bad signature, as it would arrive from a relay) pins nothing.
      const forged = { ...JSON.parse(JSON.stringify(videoEvent(creator, 'http://127.0.0.1:2', ks.pins))), sig: '00'.repeat(64) };
      np.learn(forged);
      assert.equal(np.client!.state('http://127.0.0.1:2' + GATEWAY_PATH).key, 'none');
    } finally {
      np.uninstall();
      await relay.close();
      await close(ks.server);
    }
  });
});

describe('OHTTP: key rotation', () => {
  it('a rotated gateway serves old and new keys; the creator re-signs its records with both; expired pins are dropped', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ppk-ohttp-rot-'));
    const nostr = await startRelay({ name: 'R' });
    const pool = new RelayPool([nostr.url]);
    const relay = await startOhttpRelay({ keysTtlMs: 1 });
    const { creator } = await loadOrCreateCreator(root, 'Rotating Creator', '', 17471);
    // The creator's key server (a stand-in), with its gateway keys where the real one keeps them.
    const server = createServer((_, res) => res.end('key'));
    await new Promise<void>((r) => server.listen(creator.keyServerPort, '127.0.0.1', r));
    const ksUrl = `http://127.0.0.1:${creator.keyServerPort}`;
    const gateway = `${ksUrl}${GATEWAY_PATH}`;
    const keyFile = keyServerGatewayKeyFile(root, creator);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(keyFile, '..'), { recursive: true });
    const gw = await attachOhttpGateway(server, { keyFile });
    try {
      // An old video event, from before keys were pinned: refreshOhttpPins re-signs it with the gateway's key.
      const tmpl = videoEvent(generateSecretKey(), ksUrl, []);
      await pool.publish(sign({ kind: tmpl.kind, content: tmpl.content, tags: tmpl.tags }, creator.nostrSk));
      assert.equal(await refreshOhttpPins(root, creator, pool), 1);
      assert.equal(await refreshOhttpPins(root, creator, pool), 0, 'nothing to do when the pins are current');
      const v1 = (await pool.query([{ kinds: [KIND.video], authors: [pubkeyOf(creator.nostrSk)] }])).events[0]!;
      const k1 = v1.tags.filter((t) => t[0] === 'ohttp').map((t) => t[2]);
      assert.deepEqual(k1, (await gw.pins()).map((p) => p.config));

      // Rotate: a new key; the old one is kept for a week at most.
      await rotateGatewayKey(keyFile, { retireAfterDays: 7 });
      await gw.reload();
      assert.equal((await gw.pins()).length, 2);
      const viewerOld = new OhttpClient({ relay: relay.url, keys: { [gateway]: k1.map((config) => ({ config: config!, expires: Number(v1.tags.find((t) => t[2] === config)![3]) })) } });
      assert.equal(await (await viewerOld.fetch(`${ksUrl}/x`)).text(), 'key', 'a viewer with the old record still gets through');
      await until(() => viewerOld.state(gateway).check !== 'pending');
      assert.equal(viewerOld.state(gateway).check, 'ok', 'the old key is still among those the gateway serves');

      assert.equal(await refreshOhttpPins(root, creator, pool), 1);
      const v2 = (await pool.query([{ kinds: [KIND.video], authors: [pubkeyOf(creator.nostrSk)] }])).events[0]!;
      const pins2 = v2.tags.filter((t) => t[0] === 'ohttp').map((t) => ({ config: t[2]!, expires: Number(t[3]) }));
      assert.equal(pins2.length, 2, 'both keys pinned during the overlap');
      const newest = pins2.sort((a, b) => b.expires - a.expires)[0]!;
      assert.ok(!k1.includes(newest.config));
      const viewerNew = new OhttpClient({ relay: relay.url, keys: { [gateway]: pins2 } });
      assert.equal(await (await viewerNew.fetch(`${ksUrl}/y`)).text(), 'key', 'the newest key is used');

      // An expired pin is not used, whoever signed it.
      const expired = new OhttpClient({ relay: relay.url, keys: { [gateway]: [{ config: newest.config, expires: Math.floor(Date.now() / 1000) - 1 }] } });
      await assert.rejects(expired.fetch(`${ksUrl}/z`), /no pinned OHTTP key/);
    } finally {
      await relay.close();
      await close(server);
      pool.close();
      await nostr.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('OHTTP: a request carrying a token is never sent twice (review 2026-12-24 round 5)', () => {
  for (const pinned of [true, false])
    it(`a relay that forwards it and answers 400 itself does not get the token sent again (${pinned ? 'two pinned keys' : 'keys from the relay'})`, async () => {
      const tokens: string[] = [];
      const target = createServer((req, res) => (req.headers['x-cashu'] ? void (tokens.push(String(req.headers['x-cashu'])), res.end('taken')) : void res.end('free')));
      const base = await listen(target);
      const dir = await mkdtemp(join(tmpdir(), 'ppk-ohttp-400-'));
      const file = join(dir, 'two.key');
      const exp = Math.floor(Date.now() / 1000) + 86_400 * 60;
      await writeFile(file, JSON.stringify({ keys: [1, 2].map((id) => ({ id, seed: randomBytes(32).toString('hex'), expires: exp + id })) }));
      const gw = await startOhttpGateway({ targets: [base], keyFile: file });
      const honest = await startOhttpRelay();
      const st = { lie: true };
      const relay = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const r = await fetch(`${honest.url}${req.url}`, { method: req.method, headers: { 'Content-Type': req.headers['content-type'] ?? '' }, body: req.method === 'POST' ? new Uint8Array(Buffer.concat(chunks)) : undefined });
        const body = Buffer.from(await r.arrayBuffer());
        if (st.lie && req.method === 'POST') return void res.writeHead(400).end();
        res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') ?? '' }).end(body);
      });
      const url = await listen(relay);
      try {
        const client = new OhttpClient({ relay: url, gateways: { [base]: gw.gateway }, check: 'off', ...(pinned ? { keys: { [gw.gateway]: await gw.pins() } } : { unpinned: 'relay' as const }) });
        await client.fetch(`${base}/a`, { headers: { 'X-Cashu': 'token-1' } }).then((r) => r.text(), () => 'no answer');
        assert.deepEqual(tokens, ['token-1'], 'the token reached the server once');
        st.lie = false;
        assert.equal(await (await client.fetch(`${base}/a`, { headers: { 'X-Cashu': 'token-2' } })).text(), 'taken', 'the next request goes through');
      } finally {
        relay.closeAllConnections();
        await close(relay);
        await honest.close();
        await gw.close();
        await close(target);
        await rm(dir, { recursive: true, force: true });
      }
    });

  it('a key its gateway retires during the session costs one token request, not every one: the next uses the other pinned key', async () => {
    const target = createServer((req, res) => void res.end(String(req.headers['x-cashu'])));
    const base = await listen(target);
    const dir = await mkdtemp(join(tmpdir(), 'ppk-ohttp-retired-'));
    const file = join(dir, 'two.key');
    const exp = Math.floor(Date.now() / 1000) + 86_400 * 60;
    const keys = [1, 2].map((id) => ({ id, seed: randomBytes(32).toString('hex'), expires: exp + id }));
    await writeFile(file, JSON.stringify({ keys }));
    const relay = await startOhttpRelay({ keysTtlMs: 1 });
    const gw = await startOhttpGateway({ targets: [base], keyFile: file });
    try {
      const client = new OhttpClient({ relay: relay.url, gateways: { [base]: gw.gateway }, keys: { [gw.gateway]: await gw.pins() }, check: 'first' });
      const buy = (t: string) => client.fetch(`${base}/a`, { headers: { 'X-Cashu': t } }).then((r) => r.text(), () => 'no answer');
      assert.equal(await buy('t0'), 't0');
      await writeFile(file, JSON.stringify({ keys: keys.slice(0, 1) })); // the newest, the one used, is gone
      await gw.reload();
      assert.deepEqual([await buy('t1'), await buy('t2'), await buy('t3')], ['no answer', 't2', 't3']);
    } finally {
      await relay.close();
      await gw.close();
      await close(target);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
