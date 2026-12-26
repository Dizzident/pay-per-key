/**
 * Review of the fixes in 4503fd2 (MAXREVIEW2.md): what a key server asks its mint for after payments that failed
 * (src/lib/state-db.ts `afterFailure`, `askAgain`, `recover`; src/lib/mint-purse.ts `findLost`). Each test says what
 * should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Amount, Wallet, getDecodedToken, getEncodedToken, type Proof } from '@cashu/cashu-ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey, prepayLocked } from '../src/lib/locked.ts';
import { MintPurse } from '../src/lib/mint-purse.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { Cleanup, MINT, bodyOf, listen, makeVideo, noMint, wallet } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';

/** A key server with one video, and its mint behind a proxy that can turn requests away as a mint's rate limit does. */
async function keyServer(clean: Cleanup) {
  const out = await mkdtemp(join(tmpdir(), 'ppk-maxreview2-purse-'));
  clean.add(() => rm(out, { recursive: true, force: true }));
  const v = makeVideo({ segments: 6, bytes: 64 });
  await putVideo(out, v);
  const plain = new Wallet(MINT, { unit: 'sat' });
  await plain.loadMint();
  const m = { limited: false, restores: 0, outputs: 0 };
  const mint = await listen(async (req, res) => {
    const body = await bodyOf(req);
    if (m.limited) return void res.writeHead(429, { 'Content-Type': 'application/json' }).end('{"detail":"Rate limit exceeded."}');
    if (req.url === '/v1/restore') {
      m.restores++;
      m.outputs += (JSON.parse(body.toString()) as { outputs: unknown[] }).outputs.length;
    }
    const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body: new Uint8Array(body) }) });
    res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text());
  });
  clean.add(mint.close);
  const open = () => startKeyServer({ outDir: out, mintUrl: mint.url, stateFile: join(out, 'state.db'), log: () => undefined });
  const token = (proofs: Proof[]) => getEncodedToken({ mint: mint.url, unit: 'sat', proofs });
  return {
    m, open,
    /** Made up: the mint never signed it. */
    junk: (amount: number) => token([{ id: plain.keysetId, amount: Amount.from(amount), secret: randomBytes(32).toString('hex'), C: '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' } as unknown as Proof]),
    real: async (w: Awaited<ReturnType<typeof wallet>>) => token(getDecodedToken((await w.pay(2)).token, [plain.keysetId]).proofs),
    buy: (url: string, t: string) => fetch(`${url}/content/${v.manifest.contentId}/key/0`, { headers: { 'X-Cashu': t } }).then(async (r) => (await r.arrayBuffer(), r.status)),
  };
}

describe('after payments that failed', { skip: noMint, timeout: 60_000 }, () => {
  it('the next buyer does not wait until the mint was asked about each of them', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const k = await keyServer(clean);
    const ks = await k.open();
    clean.add(() => ks.close());
    const w = await wallet(40);
    assert.equal(await k.buy(ks.url, await k.real(w)), 200, 'control: a sale');
    // The mint limits requests for a moment (as it may because of these very tokens, which cost nothing), or is away.
    k.m.limited = true;
    const answers = await Promise.all(Array.from({ length: 100 }, () => k.buy(ks.url, k.junk(4))));
    assert.ok(answers.every((s) => s === 400), 'control: none of them bought anything');
    k.m.limited = false;
    // (A mint that limits us is left alone for a minute: asked sooner, Nutshell would go on refusing. That is over now.)
    const real = Date.now;
    Date.now = () => real() + 65_000;
    clean.add(() => void (Date.now = real));
    const [asked, at] = [k.m.restores, Date.now()];
    assert.equal(await k.buy(ks.url, await k.real(w)), 200, 'control: a sale again');
    const during = k.m.restores - asked;
    t.diagnostic(`100 made-up tokens while the mint turned requests away; then a viewer pays, and has the key after ${Date.now() - at} ms and ${during} other requests to the mint, one after the other`);
    assert.ok(during <= 10, `the sale, and every one behind it, waits for ${during} requests about payments that brought nothing (and they are made again after 15 s, 30 s, 1 min, … for a day)`);
  });

  it('that the mint refused, nothing is left to look for at the next start', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const k = await keyServer(clean);
    const first = await k.open();
    const w = await wallet(40);
    assert.equal(await k.buy(first.url, await k.real(w)), 200, 'control: a sale');
    // Refused by the mint, which says so: it signed nothing for any of them.
    for (let i = 0; i < 30; i++) assert.equal(await k.buy(first.url, k.junk(2 ** 40)), 400);
    await first.close();
    k.m.outputs = 0;
    const at = Date.now();
    const second = await k.open();
    clean.add(() => second.close());
    t.diagnostic(`30 made-up tokens refused; at the next start, after a clean stop, the key server makes and asks for ${k.m.outputs} outputs before it serves (${Date.now() - at} ms), and again after 15 s, 30 s, 1 min, … for a day`);
    assert.ok(k.m.outputs <= 100, 'as many as anyone likes to have it make, at no cost to them');
  });
});

describe('a swap that the mint carried out, whose answer was lost, and which was then sent again', { skip: noMint, timeout: 60_000 }, () => {
  it('is not taken for refused: the money is asked for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await mkdtemp(join(tmpdir(), 'ppk-maxreview2-again-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    // The mint is restarted just after it has carried out a swap: nobody hears its answer. cashu-ts sends the request
    // again by itself (NUT-19). The mint has no copy of its answer any more (here the inputs come in another order, so that the
    // test mint finds none), and says what is true: these proofs are spent.
    let restart = false;
    const answers: string[] = [];
    const mint = await listen(async (req, res) => {
      const body = await bodyOf(req);
      const swap = req.url === '/v1/swap';
      const turned = () => {
        const x = JSON.parse(body.toString()) as { inputs: unknown[] };
        return JSON.stringify({ ...x, inputs: x.inputs.reverse() });
      };
      const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body: swap && restart && answers.length ? turned() : body.toString() }) });
      const text = await r.text();
      if (swap && restart) {
        answers.push(`${r.status}${r.ok ? '' : ` ${text}`}`);
        if (answers.length === 1) return void res.destroy();
        restart = false;
      }
      res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(text);
    });
    clean.add(mint.close);
    const db = new StateDb(join(dir, 's.db'));
    clean.add(() => db.close());
    const log: string[] = [];
    const purse = await MintPurse.open(db, mint.url, { unit: 'sat', primary: true, hooks: { log: (x: string) => void log.push(x), stats: { mintRedemptions: 0, earned: 0 } } as never });
    const key = newSecpKey();
    const w = await wallet(120);
    const batch = async (count: number) => (await prepayLocked(w, { creatorPubkey: key.pk, count, price: 1, lockSeconds: 3600 })).proofs;
    purse.enqueueLocked(await batch(10));
    assert.equal(await purse.flushLocked(key.sk), 9, 'control: ten locked payments redeemed in one swap (1 sat to the mint)');
    purse.enqueueLocked(await batch(40));
    restart = true;
    const got = await purse.flushLocked(key.sk);
    assert.equal(answers[0], '200', 'control: the mint carried it out');
    // Business goes on.
    for (let i = 0; i < 3; i++) (purse.enqueueLocked(await batch(10)), await purse.flushLocked(key.sk), await purse.recoverLost());
    t.diagnostic(`the mint's answers to the swap of 40 payments: ${answers.join('; then ')}; the flush brought ${got} sat; three more of 10 payments later the purse holds ${purse.balance} sat, ${purse.pendingCount} payments are queued; ${log.filter((x) => /error/.test(x)).at(-1)}`);
    assert.ok(purse.balance >= 9 + 36 + 27, 'the whole batch is dropped as "already spent", and what the mint gave for it is never asked for');
  });
});
