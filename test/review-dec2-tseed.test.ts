/**
 * Adversarial review, round 2: the token-seeder fixes (0905e86, 5142da8).
 * Each test asserts what should hold; a failure is a finding.
 *
 * The fix: a seeder that kept a token, served wrong bytes, or took one that
 * could not be taken back is never paid again in the viewing; after two such
 * seeders none is paid by token; one token at a time per seeder; a seeder
 * that turns a token away is backed off. The seeder checks a swap whose
 * answer was lost by restoring that swap's outputs (NUT-09).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { generateSecretKey } from 'nostr-tools/pure';
import { PaymentRequest, getDecodedToken, type Proof } from '@cashu/cashu-ts';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder as startFiles } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession } from '../src/web/session.ts';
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
const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));
const keysets = await fetch(`${MINT}/v1/keysets`).then(async (r) => ((await r.json()) as { keysets: { id: string }[] }).keysets.map((k) => k.id), () => [] as string[]);
const proofsOf = (token: string) => getDecodedToken(token, keysets).proofs as Proof[];

/**
 * A seeder whose 402 asks for a token like any other. For a paid request it
 * redeems the token and then: 'truncate' answers 200 with a Content-Length
 * it never sends (a few bytes, then the connection is cut), as a seeder that
 * "fails" mid-transfer would; 'keep' answers 503 as if busy.
 */
function cheat(how: 'truncate' | 'keep', thief: ViewerWallet) {
  const seen = { paidRequests: 0, redeemed: 0 };
  const server = createServer((req, res) => {
    const token = req.headers['x-cashu'];
    if (typeof token !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [MINT], undefined, true).toEncodedCreqA() }).end('payment required');
    seen.paidRequests++;
    void thief.receive(token).then(
      () => {
        seen.redeemed++;
        if (how === 'keep') return void res.writeHead(503, { 'X-Reason': 'busy' }).end('busy');
        res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': '200000' });
        res.write(Buffer.alloc(16, 7), () => setTimeout(() => res.socket?.destroy(), 20));
      },
      () => res.writeHead(400).end('no'),
    );
  });
  return { server, seen };
}

describe('review-dec2: token-seeder fixes (needs the test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let blobs: Awaited<ReturnType<typeof blobHost>>;
  let busy: Awaited<ReturnType<typeof busyMirror>>;
  let video: PackageResult;
  let manifestUrl: string;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-rd2-tseed-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 12, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'rd2-tseed' });
    manifestUrl = `${files.url}/content/${video.contentId}/manifest.json`;
    blobs = await blobHost([video]);
    busy = await busyMirror();
  });
  after(async () => {
    await busy?.close();
    await blobs?.close();
    await files?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('a seeder that takes the token, answers 200 and cuts the body short is paid once per viewing, not once per retry (review-dec 1 by another path)', { timeout: 120_000 }, async () => {
    const m = video.signed.manifest;
    const thief = await ViewerWallet.open(MINT);
    const bad = cheat('truncate', thief);
    const badUrl = await listen(bad.server);
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(60);
      const before = wallet.balance;
      // As the app with network privacy Preferred (a seeder with no gateway is reached directly) or Off: free mirrors busy.
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 8_000, onEvent: () => undefined,
        sources: (i) => [`${busy.url}/${m.segments[i]!.cipherSha256}`],
        seeders: () => [{ url: badUrl, price: 1 }],
      });
      await assert.rejects(s.buyKey(0));
      const cost = before - wallet.balance;
      console.log(`    truncating seeder, 8 s of patience: ${bad.seen.redeemed} tokens redeemed; wallet down ${cost} sat; session spent ${s.spent}, bandwidth ${s.bandwidth}; nothing served`);
      assert.ok(bad.seen.redeemed <= 1, `a seeder that answered 200 and cut the body was paid again on every retry: ${bad.seen.redeemed} tokens for one segment (viewer down ${cost} sat, nothing served)`);
    } finally {
      await close(bad.server);
    }
  });

  it('at most two seeders cost a viewing money for nothing, also when segments are bought at once (the app shuffles equal-price seeders on every call)', { timeout: 120_000 }, async () => {
    const m = video.signed.manifest;
    const thief = await ViewerWallet.open(MINT);
    const bad = [cheat('keep', thief), cheat('keep', thief), cheat('keep', thief)];
    const urls = await Promise.all(bad.map((b) => listen(b.server)));
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(40);
      // app.ts seederList: cheapest first, ties in a fresh random order on each call. Here, one order the shuffle can give per call.
      let call = 0;
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 0, onEvent: () => undefined,
        sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`],
        seeders: () => {
          const k = call++ % urls.length;
          return [...urls.slice(k), ...urls.slice(0, k)].map((url) => ({ url, price: 1 }));
        },
      });
      await Promise.allSettled([0, 1, 2].map((i) => s.fetchCipher(i)));
      const redeemed = bad.map((b) => b.seen.redeemed);
      console.log(`    three segments at once, three thieves: redeemed ${JSON.stringify(redeemed)}; bandwidth ${s.bandwidth}`);
      assert.ok(redeemed.reduce((a, b) => a + b, 0) <= 2, `"after two such seeders no seeder is paid by token" does not hold for segments bought at once: thieves redeemed ${JSON.stringify(redeemed)}`);
    } finally {
      for (const b of bad) await close(b.server);
    }
  });

  it("control: a seeder whose swap fails before reaching the mint (not the mint's refusal) restores nothing, refuses, and the viewer takes its token back: nothing served unpaid", { timeout: 120_000 }, async () => {
    // The mint through a proxy without NUT-19 (no retry) that drops the next swap without forwarding it.
    let dropNext = false;
    let swapsForwarded = 0;
    const proxy = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        if (dropNext && req.url === '/v1/swap') {
          dropNext = false;
          return void req.socket.destroy();
        }
        if (req.url === '/v1/swap') swapsForwarded++;
        const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks);
        const r = await fetch(`${MINT}${req.url}`, { method: req.method, headers: { 'Content-Type': 'application/json' }, body }).catch(() => undefined);
        if (!r) return void res.writeHead(502).end();
        let out = Buffer.from(await r.arrayBuffer());
        if (req.url === '/v1/info') {
          const info = JSON.parse(out.toString());
          delete info.nuts['19'];
          out = Buffer.from(JSON.stringify(info));
        }
        res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(out);
      });
    });
    const mint = await listen(proxy);
    const sd = await startSeeder({ name: 'Drop', dir: join(root, 'drop'), nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, mintUrl: mint, price: 1, relays: new RelayPool([]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000, ohttp: false });
    try {
      await sd.seed(blobs.manifestSha(video), [blobs.url]);
      await until(() => sd.stats.fetched === 1);
      // The token names the seeder's mint (the proxy), as a viewer's would.
      const wallet = await ViewerWallet.open(mint);
      await wallet.topUp(10);
      const { token } = await wallet.pay(1);
      const forwardedBefore = swapsForwarded;
      dropNext = true;
      const r = await fetch(`${sd.url}/${video.signed.manifest.segments[0]!.cipherSha256}`, { headers: { 'X-Cashu': token } });
      const text = await r.text();
      assert.equal(dropNext, false, `the seeder tried the swap (it answered ${r.status} ${text.slice(0, 80)})`);
      assert.equal(swapsForwarded, forwardedBefore, 'and it never reached the mint');
      assert.notEqual(r.status, 200, `served for a token the mint never took in: ${text.slice(0, 80)}`);
      assert.equal(sd.stats.tokenPayments, 0);
      const states = await wallet.wallet.checkProofsStates(proofsOf(token));
      assert.ok(states.every((x) => x.state === 'UNSPENT'), 'the token is still the viewer\'s');
      assert.ok((await wallet.receive(token)) > 0, 'and it takes it back');
    } finally {
      await sd.close();
      await close(proxy);
    }
  });
});
