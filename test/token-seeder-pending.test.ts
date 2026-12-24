/**
 * Token-paid seeders against a mint that can hold a token PENDING: a seeder
 * that puts each token it is paid into a Lightning payment held open (a
 * hold invoice) as it answers 503, so the viewer's take-back meets the token
 * PENDING (review-dec4 1). Needs the regtest network (npm run regtest:up).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { PaymentRequest, getDecodedToken, type Proof } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { blobHost, busyMirror } from './lib/blobs.ts';
import { REGTEST_A, holdInvoice, payMintInvoice, regtestUp } from './lib/regtest.ts';

const lnUp = await regtestUp();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, cond: () => Promise<boolean>, ms: number) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(200);
  }
}
const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
};
const num = (a: unknown) => (typeof a === 'number' ? a : typeof a === 'bigint' ? Number(a) : (a as { toNumber(): number }).toNumber());
const wire = (p: Proof) => ({ id: p.id, amount: num(p.amount), secret: p.secret, C: p.C });

describe('token-paid seeders: a token held PENDING (regtest Lightning)', { skip: !lnUp && 'regtest network not running (npm run regtest:up)' }, () => {
  let root: string;
  let blobs: Awaited<ReturnType<typeof blobHost>>;
  let busy: Awaited<ReturnType<typeof busyMirror>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-tseed-pending-'));
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [REGTEST_A], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'tseed-pending' });
    blobs = await blobHost([video]);
    busy = await busyMirror();
  });
  after(async () => {
    await busy?.close();
    await blobs?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('seeders that each hold a token PENDING count towards the cap of two at once: of three, the third gets no token, and none is paid twice', { timeout: 180_000 }, async () => {
    const m = video.signed.manifest;
    const A = REGTEST_A;
    const keysets = await fetch(`${A}/v1/keysets`).then(async (r) => ((await r.json()) as { keysets: { id: string }[] }).keysets.map((k) => k.id));
    const funds = await ViewerWallet.open(A);
    await funds.topUp(60, (bolt11) => void payMintInvoice(A, bolt11));
    const holds: Awaited<ReturnType<typeof holdInvoice>>[] = [];
    const taken = new Map<string, number>();
    const servers: Server[] = [];
    const thief = async () => {
      let url = '';
      const srv = createServer(async (req, res) => {
        const token = req.headers['x-cashu'];
        if (typeof token !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [A], undefined, true).toEncodedCreqA() }).end('payment required');
        taken.set(url, (taken.get(url) ?? 0) + 1);
        try {
          const viewers = getDecodedToken(token, keysets).proofs as Proof[];
          const own = getDecodedToken((await funds.pay(8)).token, keysets).proofs as Proof[];
          const hold = await holdInvoice('b', 2);
          holds.push(hold);
          const q = (await (await fetch(`${A}/v1/melt/quote/bolt11`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request: hold.bolt11, unit: 'sat' }) })).json()) as { quote: string };
          void fetch(`${A}/v1/melt/bolt11`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ quote: q.quote, inputs: [...viewers, ...own].map(wire) }) }).then((r) => r.text(), () => undefined);
          await until('the token PENDING at the mint', async () => (await funds.wallet.checkProofsStates(viewers)).every((x) => x.state === 'PENDING'), 20_000);
        } catch (e) {
          console.log(`    thief setup failed: ${(e as Error).message}`);
        }
        res.writeHead(503, { 'X-Reason': 'busy' }).end('busy: over upload capacity');
      });
      servers.push(srv);
      url = await listen(srv);
      return url;
    };
    const seeders = [await thief(), await thief(), await thief()];
    try {
      const wallet = await ViewerWallet.open(A);
      await wallet.topUp(30, (bolt11) => void payMintInvoice(A, bolt11));
      const details: string[] = [];
      const s = new KeySession(m, `${blobs.url}/manifest.json`, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 0,
        onEvent: (e: SessionEvent) => void (e.type === 'mirror' && e.detail && details.push(e.detail)),
        sources: (i) => [`${busy.url}/${m.segments[i]!.cipherSha256}`],
        seeders: () => seeders.map((url) => ({ url, price: 1 })),
      });
      await s.fetchCipher(0).catch(() => undefined);
      await s.fetchCipher(1).catch(() => undefined);
      const counts = seeders.map((u) => taken.get(u) ?? 0);
      console.log(`    tokens taken by the three: ${counts.join(',')}; viewer: ${JSON.stringify(details.filter((d) => /PENDING|no more seeder tokens/.test(d)).slice(0, 3))}`);
      assert.ok(counts.every((c) => c <= 1), `a seeder holding a token PENDING was paid again: ${counts.join(',')}`);
      assert.ok(counts.reduce((a, b) => a + b, 0) <= 2, `three seeders that each held a token PENDING were all paid (${counts.join(',')}): PENDING not counted towards the cap of two`);
      assert.match(details.join('; '), /in a payment under way \(PENDING\): counted as lost to this seeder/);
    } finally {
      for (const h of holds) await h.cancel().catch(() => undefined);
      for (const srv of servers) await new Promise<void>((r) => (srv.closeAllConnections(), srv.close(() => r())));
    }
  });
});
