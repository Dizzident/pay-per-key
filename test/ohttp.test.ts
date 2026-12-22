import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachOhttpGateway, startOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH, OhttpClient, installOhttp } from '../src/lib/ohttp.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { verifyManifest, type SignedManifest } from '../src/lib/manifest.ts';
import { KeySession } from '../src/web/session.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { RelayPool } from '../src/tube/nostr.ts';
import { creatorDir, loadOrCreateCreator, publishVideo } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

/** The viewer's own address in these tests: a loopback address no server uses, so it is recognisable wherever it turns up. */
const VIEWER_IP = '127.0.0.5';
/** What a browser (or a careless app) might attach to the request to the relay. None of it may reach a gateway. */
const IDENTIFYING = {
  'User-Agent': 'Mozilla/5.0 (viewer-fingerprint-7f3a)',
  Cookie: 'session=viewer-cookie-91c2',
  'X-Forwarded-For': '198.51.100.7',
  'Accept-Language': 'fr-CH-viewer',
  Origin: 'http://site-the-viewer-opened.example',
  Referer: 'http://site-the-viewer-opened.example/#/watch/secret-video',
};
const MARKERS = [VIEWER_IP, 'viewer-fingerprint', 'viewer-cookie', '198.51.100.7', 'fr-CH-viewer', 'site-the-viewer-opened'];

/** A fetch that connects from VIEWER_IP and adds the identifying headers: the viewer's side of the relay hop. */
const viewerFetch: typeof fetch = async (input, init) => {
  const req = new Request(input, init);
  const body = req.method === 'POST' ? Buffer.from(await req.arrayBuffer()) : undefined;
  const headers: Record<string, string> = { ...Object.fromEntries(req.headers), ...IDENTIFYING };
  return new Promise<Response>((resolve, reject) => {
    const r = httpRequest(req.url, { method: req.method, headers, localAddress: VIEWER_IP }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve(new Response(res.statusCode === 204 ? null : Buffer.concat(chunks), { status: res.statusCode, headers: res.headers as Record<string, string> })));
    });
    r.on('error', reject);
    r.end(body);
  });
};

const bytesInclude = (hay: Uint8Array, needle: string) => Buffer.from(hay).includes(Buffer.from(needle));

describe('Oblivious HTTP (offline)', () => {
  it('a request through the relay reaches the gateway with no client address or identifying headers', async () => {
    const seenByTarget: { headers: IncomingHttpHeaders; address?: string }[] = [];
    const target = createServer((req, res) => {
      seenByTarget.push({ headers: req.headers, address: req.socket.remoteAddress });
      res.writeHead(402, { 'X-Cashu': 'creqA-terms', 'Set-Cookie': 'track=1' }).end('pay me');
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    const seenByGateway: { headers: IncomingHttpHeaders; remoteAddress?: string; inner: Request }[] = [];
    await attachOhttpGateway(target, { inspect: (outer, inner) => seenByGateway.push({ ...outer, inner }) });
    let relayClient: string | undefined;
    const relay = await startOhttpRelay({ inspect: (e) => (relayClient = e.remoteAddress) });
    try {
      const client = new OhttpClient({ relay: relay.url, fetch: viewerFetch });
      // The app's own request even carries a cookie: the client drops it before encrypting.
      const res = await client.fetch(`${base}/content/0123/key/3`, { headers: { 'X-Cashu': 'cashuBtoken', Cookie: 'app=leak' } });
      assert.equal(res.status, 402);
      assert.equal(res.headers.get('X-Cashu'), 'creqA-terms', 'the target answer arrives intact');
      assert.equal(res.headers.get('Set-Cookie'), null, 'no cookie comes back either');
      assert.equal(await res.text(), 'pay me');

      assert.equal(relayClient, VIEWER_IP, 'the relay saw the viewer (so the test is real)');
      assert.equal(seenByGateway.length, 1);
      const g = seenByGateway[0]!;
      assert.notEqual(g.remoteAddress, VIEWER_IP, 'the gateway sees the relay, not the viewer');
      const outerText = JSON.stringify(g.headers);
      for (const m of MARKERS) assert.ok(!outerText.includes(m), `outer request to the gateway carries no "${m}": ${outerText}`);
      for (const h of ['cookie', 'x-forwarded-for', 'forwarded', 'via', 'origin', 'referer', 'x-real-ip']) assert.equal(g.headers[h], undefined, `no ${h} header`);
      assert.deepEqual(Object.keys(g.headers).filter((h) => !['host', 'connection', 'content-type', 'content-length', 'user-agent', 'accept', 'accept-language', 'accept-encoding', 'sec-fetch-mode'].includes(h)), [], 'only generic headers from the relay');
      assert.equal(g.headers['content-type'], 'message/ohttp-req');
      // The inner request, as decrypted: only what the target needs.
      assert.equal(g.inner.url, `${base}/content/0123/key/3`);
      assert.equal(g.inner.headers.get('x-cashu'), 'cashuBtoken');
      assert.equal(g.inner.headers.get('cookie'), null);
      // And what the target's own handler finally got.
      const t = seenByTarget[0]!;
      assert.equal(t.address, '127.0.0.1');
      const targetText = JSON.stringify(t.headers);
      for (const m of MARKERS) assert.ok(!targetText.includes(m), `target sees no "${m}"`);
      assert.equal(t.headers['x-cashu'], 'cashuBtoken');
    } finally {
      await relay.close();
      await new Promise<void>((r) => target.close(() => r()));
    }
  });

  it('the relay cannot read requests or answers, and cannot alter them unnoticed', async () => {
    const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const target = createServer((req, res) => {
      if (req.url?.includes('/key/')) return void res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(key);
      res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end(Buffer.alloc(200_000 + (req.url?.length ?? 0), 0x47));
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    await attachOhttpGateway(target);
    const handled: { gateway: string; request: Uint8Array; response: Uint8Array }[] = [];
    const relay = await startOhttpRelay({ inspect: (e) => handled.push(e) });
    try {
      const client = new OhttpClient({ relay: relay.url });
      const token = 'cashuBo2FteBVodHRwOi8vMTI3LjAuMC4xOjMzMzhhdWNzYXRhdIGiYWlIAJr-secret-token';
      const got = new Uint8Array(await (await client.fetch(`${base}/content/feedface/key/7`, { headers: { 'X-Cashu': token } })).arrayBuffer());
      assert.deepEqual(Buffer.from(got), key);
      const seg = await (await client.fetch(`${base}/aaaa${'b'.repeat(60)}`)).arrayBuffer();
      assert.equal(seg.byteLength, 200_000 + 65);

      assert.equal(handled.length, 2);
      const [k, s] = handled as [(typeof handled)[0], (typeof handled)[0]];
      assert.equal(k.gateway, `${base}${GATEWAY_PATH}`, 'the relay knows which gateway, and that is all');
      for (const secret of [token, 'feedface', '/key/7', 'x-cashu', 'X-Cashu', '127.0.0.1']) assert.ok(!bytesInclude(k.request, secret), `relay cannot see "${secret}" in the request`);
      assert.ok(!Buffer.from(k.response).includes(key), 'relay cannot see the key in the answer');
      assert.ok(!bytesInclude(s.response, 'G'.repeat(64)), 'relay cannot see the segment bytes');
      // Padded: a key request and its answer look like any other small exchange (Padmé, at least 1 KiB).
      assert.ok(k.request.length >= 1024 && k.response.length >= 1024, `padded: ${k.request.length} / ${k.response.length}`);
      assert.ok(s.response.length >= seg.byteLength, 'answers are padded, never shortened');

      // Any change on the way is caught: the gateway cannot decrypt a tampered request.
      const tampered = new Uint8Array(k.request);
      tampered[tampered.length - 5]! ^= 1;
      const r = await fetch(`${base}${GATEWAY_PATH}`, { method: 'POST', headers: { 'Content-Type': 'message/ohttp-req' }, body: tampered });
      assert.equal(r.status, 400);
    } finally {
      await relay.close();
      await new Promise<void>((r) => target.close(() => r()));
    }
  });

  it('gateways forward only to their own target; key rotation is picked up; "require" never goes direct', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ppk-ohttp-'));
    const hits: string[] = [];
    const target = createServer((req, res) => (hits.push(req.url ?? ''), res.end('ok')));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    const other = createServer((req, res) => (hits.push(`other ${req.url}`), res.end('other')));
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    const otherBase = `http://127.0.0.1:${(other.address() as { port: number }).port}`;
    const gw = await startOhttpGateway({ targets: [base], keyFile: join(dir, 'k1') });
    const relay = await startOhttpRelay({ keysTtlMs: 1 });
    try {
      const client = new OhttpClient({ relay: relay.url, gateways: { [base]: gw.gateway, [otherBase]: gw.gateway } });
      assert.equal(await (await client.fetch(`${base}/a`)).text(), 'ok');
      const refused = await client.fetch(`${otherBase}/b`);
      assert.equal(refused.status, 403, 'not an open proxy');
      assert.ok(!hits.some((h) => h.startsWith('other')));

      // The gateway restarts with a new key: the client's next request fails to decrypt (400), it refetches and retries.
      await gw.close();
      const gw2 = await startOhttpGateway({ targets: [base], keyFile: join(dir, 'k2'), port: Number(new URL(gw.url).port) });
      try {
        assert.equal(await (await client.fetch(`${base}/c`)).text(), 'ok');
        assert.deepEqual(hits, ['/a', '/c']);
      } finally {
        await gw2.close();
      }

      // Installed as the global fetch: an origin with no gateway is refused in 'require' mode, sent direct in 'prefer'.
      const noGateway = createServer((_, res) => res.end('direct'));
      await new Promise<void>((r) => noGateway.listen(0, '127.0.0.1', r));
      const ngBase = `http://127.0.0.1:${(noGateway.address() as { port: number }).port}`;
      const events: string[] = [];
      let inst = installOhttp({ relay: relay.url, mode: 'require', onEvent: (e) => events.push(`${e.route} ${e.reason ?? ''}`) });
      try {
        await assert.rejects(fetch(`${ngBase}/x`), /no OHTTP gateway/);
      } finally {
        inst.uninstall();
      }
      inst = installOhttp({ relay: relay.url, mode: 'prefer' });
      try {
        assert.equal(await (await fetch(`${ngBase}/x`)).text(), 'direct');
        assert.equal(inst.client.stats.direct, 1);
      } finally {
        inst.uninstall();
      }
      assert.match(events[0]!, /^direct refused/);
      noGateway.close();
    } finally {
      await relay.close();
      target.close();
      other.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Oblivious HTTP end to end (needs a local test mint)', { skip: mintUp ? false : `no mint at ${MINT}` }, () => {
  it('buys keys and fetches segments through the relay; the key server, mirror and mint never see the viewer', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ppk-ohttp-e2e-'));
    const nostr = await startRelay({ name: 'R' });
    const pool = new RelayPool([nostr.url]);
    const mirror = await startBlossom({ name: 'Mirror', dir: join(root, 'mirror') });
    const { creator } = await loadOrCreateCreator(root, 'OHTTP Test', '', 17461);
    const ks = await startKeyServer({ outDir: creatorDir(root, creator.slug), mintUrl: MINT, port: creator.keyServerPort, locked: { privkey: creator.lockSk }, stateFile: ':memory:' });
    const mintGw = await startOhttpGateway({ targets: [MINT] });
    const relay = await startOhttpRelay();
    let inst: ReturnType<typeof installOhttp> | undefined;
    try {
      const pub = await publishVideo(creator, {
        generate: { source: 'testsrc2=size=160x90:rate=10', seconds: 8 }, title: 'Private viewing', summary: '', hashtags: ['test'],
        pricePerSegment: 1, mint: MINT, blossoms: [mirror.url], relays: pool, root,
      });
      const manifestUrl = `${mirror.url}/${pub.manifestSha256}.json`;
      const check = verifyManifest((await (await fetch(manifestUrl)).json()) as SignedManifest);
      assert.ok(check.ok);
      const m = check.manifest;

      // From here on this process is the viewer: every request to the mint, key server and mirror goes through the relay.
      const routes = new Map<string, string>();
      inst = installOhttp({ relay: relay.url, gateways: { [new URL(MINT).origin]: mintGw.gateway }, mode: 'require', onEvent: (e) => routes.set(e.origin, e.route) });
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(20);
      const s = new KeySession(m, manifestUrl, wallet, { budget: 10, mode: 'online', onEvent: () => {}, sources: (i) => [`${mirror.url}/${m.segments[i]!.cipherSha256}`] });
      for (let i = 0; i < m.segments.length; i++) await s.buyKey(i);
      assert.equal(s.keys.size, m.segments.length, 'every key bought and checked against the manifest');
      assert.equal(ks.stats.keysSold, m.segments.length);
      assert.equal(inst.client.stats.direct, 0, 'nothing went direct');
      for (const o of [new URL(MINT).origin, new URL(ks.url).origin, new URL(mirror.url).origin]) assert.equal(routes.get(o), 'ohttp', `${o} reached through the relay`);
      assert.ok(mintGw.stats.requests > 0, 'the mint saw only its gateway');
      assert.ok(inst.client.stats.bytesDown > [...s.ciphers.values()].reduce((t, b) => t + b.byteLength, 0), 'segments came through the relay');
    } finally {
      inst?.uninstall();
      await relay.close();
      await mintGw.close();
      await ks.close();
      await mirror.close();
      pool.close();
      await nostr.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
