/**
 * Adversarial review, round 3: the token-seeder fixes of c54fd92 (one token
 * at a time in the viewing, 15 s / 30 s limits, take-back retries,
 * `mintDidNothing`). Each test asserts what should hold; a failure is a
 * finding.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { generateSecretKey } from 'nostr-tools/pure';
import { PaymentRequest, Wallet, getDecodedToken, type Proof } from '@cashu/cashu-ts';
import type { AddressInfo } from 'node:net';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession } from '../src/web/session.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startChannelReceiver } from '../src/lib/channel-receiver.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { memoryStore } from './linkability-model.ts';
import { RelayPool } from '../src/tube/nostr.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { blobHost, busyMirror } from './lib/blobs.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(100);
  }
}
const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
};
const close = (s: Server) => new Promise<void>((r) => (s.closeAllConnections(), s.close(() => r())));
const keysets = await fetch(`${MINT}/v1/keysets`).then(async (r) => ((await r.json()) as { keysets: { id: string }[] }).keysets.map((k) => k.id), () => [] as string[]);
const proofsOf = (token: string) => getDecodedToken(token, keysets).proofs as Proof[];

/**
 * The mint behind a proxy. `failNextSwap` answers the next /v1/swap, without
 * forwarding it, as a mint that cannot carry it out right now does:
 * - 400 with code 0: Nutshell's answer to any exception (a locked database
 *   under load, say), which the wallet reads as "unknown" and settles by
 *   asking the mint for the swap's outputs (NUT-09);
 * - 500: a mint or proxy error;
 * - 429: a rate limit.
 * Everything else (restore, checkstate) goes through.
 */
function mintProxy() {
  const st = { failNextSwap: undefined as undefined | 400 | 500 | 429, failed: 0 };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      if (st.failNextSwap && req.url === '/v1/swap') {
        const status = st.failNextSwap;
        st.failNextSwap = undefined;
        st.failed++;
        const body = status === 429 ? { detail: 'rate limit exceeded', code: 0 } : { detail: status === 400 ? 'database is locked' : 'internal server error', code: 0 };
        return void res.writeHead(status, { 'Content-Type': 'application/json', ...(status === 429 && { 'Retry-After': '1' }) }).end(JSON.stringify(body));
      }
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks);
      const r = await fetch(`${MINT}${req.url}`, { method: req.method, headers: { 'Content-Type': 'application/json' }, body }).catch(() => undefined);
      if (!r) return void res.writeHead(502).end();
      res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(Buffer.from(await r.arrayBuffer()));
    });
  });
  return { server, st };
}

describe('review-dec3: token-seeder fixes (needs the test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  let blobs: Awaited<ReturnType<typeof blobHost>>;
  let busy: Awaited<ReturnType<typeof busyMirror>>;
  let video: PackageResult;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-rd3-tseed-'));
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'rd3-tseed' });
    blobs = await blobHost([video]);
    busy = await busyMirror();
  });
  after(async () => {
    await busy?.close();
    await blobs?.close();
    await rm(root, { recursive: true, force: true });
  });

  for (const status of [400, 500, 429] as const) {
    it(`a take-back the mint could not carry out just then (${status}${status === 400 ? ', code 0' : ''}) is not counted as the seeder keeping the token: the token, still unspent, is not abandoned to the seeder`, { timeout: 120_000 }, async () => {
      const m = video.signed.manifest;
      const proxy = mintProxy();
      const mint = await listen(proxy.server);
      // An honest seeder that, like src/tube/seeder.ts over its capacity, answers 503 to the paid request without
      // redeeming the token ("refused before the payment is looked at: the payer takes it back"). It keeps the token
      // string it was sent, as any server receiving the header can.
      let received: string | undefined;
      const seeder = createServer((req, res) => {
        const token = req.headers['x-cashu'];
        if (typeof token !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [mint], undefined, true).toEncodedCreqA() }).end('payment required');
        received = token;
        proxy.st.failNextSwap = status; // the viewer's take-back is the next swap at the mint
        res.writeHead(503, { 'X-Reason': 'busy' }).end('busy: over upload capacity');
      });
      const seederUrl = await listen(seeder);
      try {
        const wallet = await ViewerWallet.open(mint);
        await wallet.topUp(20);
        const details: string[] = [];
        const s = new KeySession(m, `${blobs.url}/manifest.json`, wallet, {
          budget: 100, mode: 'online', seedTokens: true, patienceMs: 0,
          onEvent: (e) => void (e.type === 'mirror' && e.url.startsWith(seederUrl) && e.detail && details.push(e.detail)),
          sources: (i) => [`${busy.url}/${m.segments[i]!.cipherSha256}`],
          seeders: () => [{ url: seederUrl, price: 1 }],
        });
        await assert.rejects(s.fetchCipher(0));
        assert.ok(received, 'the seeder was sent a token');
        assert.equal(proxy.st.failed, 1, 'and the viewer\'s take-back met the mint\'s error');
        // Give the page's take-back retries (2 s, 10 s, ...) their first chance, had any been scheduled.
        await sleep(3_000);
        const states = await wallet.wallet.checkProofsStates(proofsOf(received!));
        const unspent = states.every((x) => x.state === 'UNSPENT');
        console.log(`    take-back answered ${status}: viewer says ${JSON.stringify(details.at(-1))}; the token at the mint: ${states.map((x) => x.state).join(',')}; spent ${s.spent}, bandwidth ${s.bandwidth}`);
        // What the seeder can do with the token the viewer gave up on: redeem it, though it served nothing.
        const later = unspent ? await (await ViewerWallet.open(mint)).receive(received!).catch(() => 0) : 0;
        assert.ok(
          !unspent,
          `the viewer counted the token as kept by the seeder ("${details.at(-1)}") and gave up on it, though the mint had done nothing and it was still unspent: ` +
            `the seeder that refused it redeemed it afterwards for ${later} sat (viewer down ${s.spent} sat, an honest seeder blamed)`,
        );
      } finally {
        await close(seeder);
        await close(proxy.server);
      }
    });
  }

  it('an honest seeder whose segment takes 20 s to arrive (through OHTTP the answer comes only once the whole segment is relayed: about 2.5 MB at 1 Mbit/s) does not cost the viewer the price for nothing', { timeout: 120_000 }, async () => {
    const m = video.signed.manifest;
    const sd = await startSeeder({ name: 'Slow link', dir: join(root, 'slow'), nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, mintUrl: MINT, price: 1, relays: new RelayPool([]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000, ohttp: false });
    // The path between the viewer and the seeder: the request goes at once (the seeder redeems the token and answers
    // 200 with the segment at once), and the answer reaches the viewer 20 s later.
    const link = createServer((req, res) => {
      const paid = typeof req.headers['x-cashu'] === 'string';
      const out = httpRequest(`${sd.url}${req.url}`, { method: req.method, headers: req.headers }, (r) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => {
          const deliver = () => {
            if (res.destroyed) return;
            res.writeHead(r.statusCode ?? 502, r.headers).end(Buffer.concat(chunks));
          };
          if (paid) setTimeout(deliver, 20_000).unref();
          else deliver();
        });
      });
      out.on('error', () => res.writeHead(502).end());
      req.pipe(out);
    });
    const linkUrl = await listen(link);
    try {
      await sd.seed(blobs.manifestSha(video), [blobs.url]);
      await until(() => sd.stats.fetched === 1);
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(20);
      const before = wallet.balance;
      const details: string[] = [];
      const s = new KeySession(m, `${blobs.url}/manifest.json`, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 0,
        onEvent: (e) => void (e.type === 'mirror' && e.url.startsWith(linkUrl) && e.detail && details.push(e.detail)),
        sources: (i) => [`${busy.url}/${m.segments[i]!.cipherSha256}`],
        seeders: () => [{ url: linkUrl, price: 1 }],
      });
      const got = await s.fetchCipher(0).then(
        () => true,
        () => false,
      );
      console.log(`    slow link: segment ${got ? 'received' : 'not received'}; seeder tokenPayments ${sd.stats.tokenPayments}, segmentsSold ${sd.stats.segmentsSold}; viewer: ${JSON.stringify(details.at(-1))}; wallet down ${before - wallet.balance} sat`);
      assert.ok(
        got || sd.stats.tokenPayments === 0,
        `the honest seeder was paid (tokenPayments ${sd.stats.tokenPayments}) and served the segment (segmentsSold ${sd.stats.segmentsSold}), but the viewer gave up after 15 s ("${details.at(-1)}"): ` +
          `wallet down ${before - wallet.balance} sat for nothing, and the seeder blamed for the viewing`,
      );
    } finally {
      await close(link);
      await sd.close();
    }
  });
});

describe('review-dec3: the watchtower fee token kept in the channel\'s row (needs the test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-rd3-tower-'));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('a kept fee token is taken back, not deleted with its channel\'s row when the channel is pruned (the row is said to have no expiry while a token is kept)', { timeout: 120_000 }, async () => {
    // A tower that quotes 1 sat; `drop`: a paid upload gets no answer (the tower went down between the quote and
    // the upload); `down`: nothing gets an answer.
    const tower = { fee: 1, drop: false, down: false, tokens: [] as string[] };
    const towerServer: Server = createServer(async (req, res) => {
      for await (const _ of req) void _;
      if (tower.down) return void req.socket.destroy();
      const token = req.headers['x-cashu'];
      if (typeof token !== 'string') return void res.writeHead(402, { 'Content-Type': 'application/json' }).end(JSON.stringify({ fee: tower.fee }));
      if (tower.drop) return void req.socket.destroy();
      tower.tokens.push(token);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
    });
    const towerUrl = await listen(towerServer);
    // The service's float (as the key server's purse): pays fees, takes tokens back.
    const fund = await ViewerWallet.open(MINT);
    await fund.topUp(20);
    const made: string[] = [];
    const back: string[] = [];
    const SELLER_SK = newSecpKey().sk;
    const w = new Wallet(MINT, { unit: 'sat' });
    await w.loadMint();
    const db = new StateDb(join(root, 'tower.db'));
    const rcv = startChannelReceiver({
      wallet: w, mintUrl: MINT, unit: 'sat', privkey: SELLER_SK, db,
      stats: { channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintRedemptions: 0, rejected: 0 },
      minLifetime: 1, closeMarginSec: 2, checkMs: 3_600_000, checkOutputsMs: 3_600_000, sweepDelaySec: [0, 0],
      watchtower: {
        url: towerUrl, accountSk: SELLER_SK, everyMs: 3_600_000, idleSec: 0, leadSec: 1,
        payFee: async (fee) => {
          const { token } = await fund.pay(fee);
          made.push(token);
          return token;
        },
        takeBack: async (token) => {
          back.push(token);
          await fund.receive(token).catch(async (e) => {
            const st = await fund.wallet.checkProofsStates(proofsOf(token));
            if (!st.every((x) => x.state === 'SPENT')) throw e;
          });
        },
      },
      collect: async (proofs, privkey) => (await w.receive(proofs as never, { privkey })).reduce((t, p) => t + p.amount.toNumber(), 0),
      log: () => undefined,
    });
    const shop = createServer(async (req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const send = (status: number, body: string | Uint8Array, headers: Record<string, string> = {}) => void (res.writeHead(status, headers), res.end(body));
      if (path.startsWith('/channel/') && (await rcv.route(req, path, send))) return;
      const m = /^\/item\/(\w+)$/.exec(path);
      const header = req.headers['x-ppk-channel'];
      if (!m || typeof header !== 'string') return send(402, 'payment required');
      const paid = await rcv.pay(header, path, m[1]!, 1);
      send(paid.error === undefined ? 200 : 400, paid.error ?? 'ok');
    });
    const url = `http://127.0.0.1:${((await listen(shop), shop.address()) as AddressInfo).port}`;
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(100);
      const payer = await ChannelPayer.load(wallet, memoryStore(), { changeDelaySec: [0, 0] });
      const buy = async (scope: string, item: string, lifetime: number) => {
        const p = await payer.pay(url, 1, { capacity: 16, lifetime, scope }, `/item/${item}`);
        assert.equal((await fetch(`${url}/item/${item}`, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
      };
      // E: an older, longer channel, handed to the tower while it was up.
      await buy('E', 'e1', 600);
      await rcv.uploadToTower();
      assert.equal(made.length, 1, '(precondition) E is watched');
      // T: a short channel; its paid upload gets no answer, so its fee token is kept.
      const tOpened = Date.now();
      await buy('T', 't1', 8);
      tower.drop = true;
      await rcv.uploadToTower();
      assert.equal(made.length, 2, '(precondition) a token made for T, its upload unanswered');
      const tToken = made[1]!;
      // The tower now answers nothing. E is paid again (it has a later close to hand the tower), and each round
      // (every 30 s in a key server) stops at E's failed upload, before T.
      tower.down = true;
      await buy('E', 'e2', 600);
      // T closes at its margin and goes at its expiry (closeExpiring, every 30 s in a key server); a tower round runs
      // every second, as each of the key server's would over a longer channel's life.
      while (Date.now() < tOpened + 12_000) {
        await rcv.closeExpiring();
        await rcv.uploadToTower();
        await sleep(1_000);
      }
      await rcv.closeExpiring();
      const states = await fund.wallet.checkProofsStates(proofsOf(tToken));
      console.log(`    T's fee token: taken back ${back.includes(tToken)}, at the mint ${states.map((x) => x.state).join(',')}`);
      // The tower comes back; one more round.
      tower.down = false;
      tower.drop = false;
      await rcv.uploadToTower();
      assert.ok(
        back.includes(tToken) || !states.every((x) => x.state === 'UNSPENT'),
        `T's 1-sat fee token was deleted with T's row when T was pruned: never taken back, still unspent at the mint, held by nobody (taken back: ${back.length} tokens; T's: ${back.includes(tToken)})`,
      );
    } finally {
      await rcv.stop();
      shop.closeAllConnections();
      await new Promise((r) => shop.close(r));
      db.close();
      await close(towerServer);
    }
  });
});
