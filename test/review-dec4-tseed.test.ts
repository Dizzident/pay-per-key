/**
 * Adversarial review, round 4: the token-seeder fixes of 3770576 (NUT-07
 * decides "kept", size-scaled limits with a back-off before blame, take-back
 * retries that stamp, a 30 s take-back limit). Each test asserts what should
 * hold; a failure is a finding. Assertions are on counts and mint states, not
 * on wall-clock gaps.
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
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { blobHost, busyMirror } from './lib/blobs.ts';
import { REGTEST_A, holdInvoice, payMintInvoice, regtestUp } from './lib/regtest.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const lnUp = await regtestUp();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, cond: () => boolean | Promise<boolean>, ms = 60_000) {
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
const close = (s: Server) => new Promise<void>((r) => (s.closeAllConnections(), s.close(() => r())));
const keysetsOf = async (mint: string) => fetch(`${mint}/v1/keysets`).then(async (r) => ((await r.json()) as { keysets: { id: string }[] }).keysets.map((k) => k.id));
const num = (a: unknown) => (typeof a === 'number' ? a : typeof a === 'bigint' ? Number(a) : (a as { toNumber(): number }).toNumber());
const wire = (p: Proof) => ({ id: p.id, amount: num(p.amount), secret: p.secret, C: p.C });
/** A wallet store with entries, in memory (as the app's localStorage store is: one entry per proof or operation). */
const walletStore = (): ProofStore => {
  const m = new Map<string, string>();
  let d: string | null = null;
  return { load: async () => d, save: async (x) => void (d = x), read: () => d, entries: { all: () => new Map(m), get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v), remove: (k) => void m.delete(k) } };
};
/** Private state of a session (TypeScript-private only), for the failure messages. */
const inner = (s: KeySession) => s as unknown as { lostTo: Set<string>; badSeeders: Set<string> };

describe('review-dec4: a seeder that makes the viewer\'s take-back meet a PENDING token (regtest Lightning)', { skip: !lnUp && 'regtest network not running (npm run regtest:up)' }, () => {
  let root: string;
  let blobs: Awaited<ReturnType<typeof blobHost>>;
  let busy: Awaited<ReturnType<typeof busyMirror>>;
  let video: PackageResult;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-rd4-tseed-'));
    video = await packageContent({ generateSeconds: 12, segmentSeconds: 4, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [REGTEST_A], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'rd4-tseed' });
    blobs = await blobHost([video]);
    busy = await busyMirror();
  });
  after(async () => {
    await busy?.close();
    await blobs?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('a seeder that puts each token into a held Lightning payment as it answers 503, and lets it settle once the take-back has failed, is paid at most once in the viewing (counted towards the cap of two)', { timeout: 240_000 }, async () => {
    const m = video.signed.manifest;
    const A = REGTEST_A;
    const keysets = await keysetsOf(A);
    // The thief's own ecash, to make up a melt's amount and fee reserve beside the viewer's 1-sat token.
    const funds = await ViewerWallet.open(A, { store: walletStore() });
    await funds.topUp(40, (bolt11) => void payMintInvoice(A, bolt11));
    const holds: Awaited<ReturnType<typeof holdInvoice>>[] = [];
    const melts: Promise<unknown>[] = [];
    const stolen: Proof[][] = [];
    /** Settle a hold invoice once the mint's payment has reached it (ACCEPTED): the melt then completes, its inputs SPENT. */
    const settle = async (h: Awaited<ReturnType<typeof holdInvoice>>) => {
      await until('the held payment reached the payee', async () => (await h.state()) === 'ACCEPTED', 30_000);
      await h.settle();
    };
    // The seeder: a 402 asking for 1 sat; a paid request's token goes into a melt of a hold invoice (so the mint marks
    // it PENDING), and only then the answer: 503, busy, as an honest seeder over its capacity answers without redeeming.
    const seeder = createServer(async (req, res) => {
      const token = req.headers['x-cashu'];
      if (typeof token !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [A], undefined, true).toEncodedCreqA() }).end('payment required');
      try {
        const viewers = getDecodedToken(token, keysets).proofs as Proof[];
        const own = getDecodedToken((await funds.pay(8)).token, keysets).proofs as Proof[];
        const hold = await holdInvoice('b', 2);
        holds.push(hold);
        const q = (await (await fetch(`${A}/v1/melt/quote/bolt11`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request: hold.bolt11, unit: 'sat' }) })).json()) as { quote: string };
        melts.push(fetch(`${A}/v1/melt/bolt11`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ quote: q.quote, inputs: [...viewers, ...own].map(wire) }) }).then((r) => r.text(), () => undefined));
        await until('the viewer\'s token PENDING at the mint', async () => (await funds.wallet.checkProofsStates(viewers)).every((x) => x.state === 'PENDING'), 20_000);
        stolen.push(viewers);
      } catch (e) {
        console.log(`    thief setup failed: ${(e as Error).message}`);
      }
      res.writeHead(503, { 'X-Reason': 'busy' }).end('busy: over upload capacity');
    });
    const seederUrl = await listen(seeder);
    try {
      const wallet = await ViewerWallet.open(A, { store: walletStore() });
      await wallet.topUp(30, (bolt11) => void payMintInvoice(A, bolt11));
      const start = wallet.balance;
      const details: string[] = [];
      let later = 0;
      const s = new KeySession(m, `${blobs.url}/manifest.json`, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 0,
        onEvent: (e: SessionEvent) => {
          if (e.type !== 'mirror' || !e.url.startsWith(seederUrl)) return;
          if (e.later) later++;
          if (e.detail) details.push(e.detail);
        },
        sources: (i) => [`${busy.url}/${m.segments[i]!.cipherSha256}`],
        seeders: () => [{ url: seederUrl, price: 1 }],
      });

      // Segment 0: the token goes PENDING, the viewer's take-back meets it, and the page retries.
      await assert.rejects(s.fetchCipher(0));
      const decided = Date.now();
      assert.equal(stolen.length, 1, `the thief got the first token into a held payment (viewer: ${JSON.stringify(details)})`);
      // Once the first retry has met the PENDING token too (a stamp before and after it), the thief settles: SPENT.
      await until('the first take-back retry', () => later >= 2, 30_000);
      await settle(holds[0]!);
      await until('the first melt done', async () => (await funds.wallet.checkProofsStates(stolen[0]!)).every((x) => x.state === 'SPENT'), 30_000);
      // The next retry (10 s after) finds it spent.
      await until('the second take-back retry', () => later >= 4, 40_000);
      const afterFirst = { lostTo: inner(s).lostTo.size, bad: inner(s).badSeeders.has(seederUrl), detail: details.at(-1) };

      // Segment 1, once the back-off for "turned away" (30 s) is over: does the viewer pay the same seeder again?
      await sleep(Math.max(0, decided + 31_000 - Date.now()));
      await s.fetchCipher(1).catch(() => undefined);
      for (const h of holds.slice(1)) await settle(h).catch(() => undefined);
      await Promise.race([Promise.all(melts), sleep(30_000)]);
      const spentAtMint: number[] = [];
      for (const p of stolen) spentAtMint.push((await funds.wallet.checkProofsStates(p)).every((x) => x.state === 'SPENT') ? 1 : 0);
      console.log(`    thief: ${stolen.length} tokens put into held payments, settled ${spentAtMint.join(',')}; after the first: lostTo ${afterFirst.lostTo}, blamed ${afterFirst.bad}, last word ${JSON.stringify(afterFirst.detail)}; viewer spent ${s.spent}, wallet down ${start - wallet.balance} sat`);
      assert.ok(
        stolen.length <= 1,
        `a seeder that made each token PENDING (a held Lightning payment) as it answered 503, then redeemed it, was paid ${stolen.length} times for nothing in one viewing ` +
          `(after the first: counted towards the cap of two: ${afterFirst.lostTo > 0}, blamed: ${afterFirst.bad}; the retry that found it spent said nothing; viewer down ${start - wallet.balance} sat). ` +
          `Only the 30 s doubling back-off limits it, so any number of such seeders each take a token per back-off`,
      );
    } finally {
      for (const h of holds) await h.cancel().catch(() => undefined);
      await close(seeder);
    }
  });
});

/**
 * The mint behind a proxy that can lose the answers to the next swaps (the
 * swap is carried out; its answer never comes back) and fail the next NUT-09
 * restores, while NUT-07 (checkstate) goes through.
 */
function mintProxy() {
  const st = { loseSwapAnswers: 0, failRestores: 0, swapsLost: 0, restoresFailed: 0 };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      if (st.failRestores > 0 && req.url === '/v1/restore') {
        st.failRestores--;
        st.restoresFailed++;
        return void res.writeHead(502).end();
      }
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks);
      const r = await fetch(`${MINT}${req.url}`, { method: req.method, headers: { 'Content-Type': 'application/json' }, body }).catch(() => undefined);
      if (!r) return void res.writeHead(502).end();
      const out = Buffer.from(await r.arrayBuffer());
      if (st.loseSwapAnswers > 0 && req.url === '/v1/swap') {
        st.loseSwapAnswers--;
        st.swapsLost++;
        return void res.destroy(); // carried out at the mint; the answer is lost on the way back
      }
      res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(out);
    });
  });
  return { server, st };
}

describe('review-dec4: the viewer\'s own take-back, carried out but unanswered (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let blobs: Awaited<ReturnType<typeof blobHost>>;
  let busy: Awaited<ReturnType<typeof busyMirror>>;
  let video: PackageResult;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-rd4-tseed-b-'));
    video = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'rd4-tseed-b' });
    blobs = await blobHost([video]);
    busy = await busyMirror();
  });
  after(async () => {
    await busy?.close();
    await blobs?.close();
    await rm(root, { recursive: true, force: true });
  });

  it('an honest seeder that turned the token away is not blamed when the viewer\'s own take-back went through and only its answer (and the NUT-09 look-up after it) was lost', { timeout: 120_000 }, async () => {
    const m = video.signed.manifest;
    const proxy = mintProxy();
    const mint = await listen(proxy.server);
    const keysets = await keysetsOf(MINT);
    let received: string | undefined;
    // Honest: over its capacity it answers 503 without redeeming (src/tube/seeder.ts). The take-back that follows is
    // the next swap at the mint; the network then loses its answer, and the restore right after it.
    const seeder = createServer((req, res) => {
      const token = req.headers['x-cashu'];
      if (typeof token !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [mint], undefined, true).toEncodedCreqA() }).end('payment required');
      received = token;
      proxy.st.loseSwapAnswers = 1000; // every retry of it too (cashu-ts sends a swap again after a network error)
      proxy.st.failRestores = 5;
      res.writeHead(503, { 'X-Reason': 'busy' }).end('busy: over upload capacity');
    });
    const seederUrl = await listen(seeder);
    try {
      const store = walletStore();
      const wallet = await ViewerWallet.open(mint, { store });
      await wallet.topUp(20);
      const start = wallet.balance;
      const details: string[] = [];
      const s = new KeySession(m, `${blobs.url}/manifest.json`, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 0,
        onEvent: (e) => void (e.type === 'mirror' && e.url.startsWith(seederUrl) && e.detail && details.push(e.detail)),
        sources: (i) => [`${busy.url}/${m.segments[i]!.cipherSha256}`],
        seeders: () => [{ url: seederUrl, price: 1 }],
      });
      await assert.rejects(s.fetchCipher(0));
      assert.ok(received, `the seeder was sent a token (viewer: ${JSON.stringify(details)})`);
      assert.ok(proxy.st.swapsLost >= 1, 'the take-back reached the mint and its answer was lost');
      // Who spent it: the viewer's own take-back (the seeder never redeemed anything).
      const states = await wallet.wallet.checkProofsStates(getDecodedToken(received!, keysets).proofs as Proof[]);
      const blamed = inner(s).badSeeders.has(seederUrl);
      // Where the take-back's money is: in this page, nowhere; at the next visit, "Take it back" (the operation's record).
      proxy.st.loseSwapAnswers = 0;
      proxy.st.failRestores = 0;
      const down = start - wallet.balance;
      const next = await ViewerWallet.open(mint, { store });
      const aside = next.interruptedBalance;
      const back = await next.takeBackInterrupted();
      console.log(`    own take-back carried out (${proxy.st.swapsLost} answers lost, ${proxy.st.restoresFailed} restores failed); token ${states.map((x) => x.state).join(',')}; viewer says ${JSON.stringify(details.at(-1))}; blamed ${blamed}; spent ${s.spent}; wallet down ${down}; next visit: ${aside} sat set aside, "Take it back" gave ${back}`);
      assert.ok(
        !blamed && !inner(s).lostTo.has(seederUrl),
        `the honest seeder was blamed ("${details.at(-1)}") though the token was spent by the viewer's own take-back, whose answer was lost: ` +
          `NUT-07 SPENT is read as "kept" without asking whether our own take-back did nothing (ViewerWallet.pay's takeBack does ask: didNothing); ` +
          `the price counted as lost (spent ${s.spent}, wallet down ${down} sat in this page); its money comes back only by "Take it back" at a later visit (${aside} sat set aside, ${back} back), and the seeder counts towards the cap of two`,
      );
    } finally {
      await close(seeder);
      await close(proxy.server);
    }
  });
});
