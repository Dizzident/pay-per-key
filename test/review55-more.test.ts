/**
 * Review 55 (docs/REVIEW-55-2026-12-25.md): the findings its author read from
 * the code, and parts of the fixes its own tests do not reach. Needs a test
 * mint: PPK_MINT (default http://127.0.0.1:3338).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { P2PKBuilder, Wallet } from '@cashu/cashu-ts';
import { startWatchtower } from '../src/tube/watchtower.ts';
import { startOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { OhttpClient } from '../src/lib/ohttp.ts';
import { StateDb, deterministicWallet } from '../src/lib/state-db.ts';
import { MintPurse } from '../src/lib/mint-purse.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { writeWhole } from '../src/lib/write-whole.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { authHeader } from '../src/lib/http-auth.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const sum = (ps: { amount: { toNumber(): number } }[]) => ps.reduce((t, p) => t + p.amount.toNumber(), 0);
let root: string;
before(async () => void (root = await mkdtemp(join(tmpdir(), 'ppk-review55-more-'))));
after(() => rm(root, { recursive: true, force: true }));

test('M9: a pinned key that cannot be checked is not used, and is once it can be', { timeout: 30_000 }, async (t) => {
  let served = 0;
  const target = createServer((_q, r) => (served++, r.end('ok')));
  await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
  const gw = await startOhttpGateway({ targets: [base] });
  const relay = await startOhttpRelay({});
  t.after(async () => {
    await relay.close();
    await gw.close();
    target.close();
  });
  let blocked = true; // the gateway keeps the relay from its key list
  const f: typeof fetch = (u, i) => (blocked && String(u).includes('/keys?') ? Promise.resolve(new Response('', { status: 404 })) : fetch(u, i));
  const client = new OhttpClient({ relay: relay.url, gateways: { [base]: gw.gateway }, keys: { [gw.gateway]: await gw.pins() }, check: 'first', fetch: f });
  await assert.rejects(client.fetch(`${base}/a`), /could not be checked.*nothing sent/);
  assert.equal(served, 0, 'nothing was sent with it');
  blocked = false;
  assert.equal(await (await client.fetch(`${base}/a`)).text(), 'ok', 'control: checked, it is used');
});

test('M12: a watchtower stops keeping a body that is over its limit', { timeout: 60_000 }, async (t) => {
  const tower = await startWatchtower({ name: 'T', dir: join(root, 'tower'), mintUrl: MINT, fee: 1, checkMs: 3_600_000 });
  t.after(() => tower.close());
  const u = new URL(tower.url);
  const chunk = Buffer.alloc(1 << 20, 97);
  const before = process.memoryUsage().heapUsed;
  let most = 0;
  let sent = 0;
  await new Promise<void>((done) => {
    const r = request({ host: u.hostname, port: u.port, method: 'POST', path: `/tower/${'a'.repeat(64)}/${'b'.repeat(64)}` }, (res) => res.resume());
    r.on('error', () => done());
    r.on('close', () => done());
    const more = () => {
      if (sent >= 200 || r.destroyed) return void r.end(done);
      sent++;
      most = Math.max(most, process.memoryUsage().heapUsed - before);
      r.write(chunk, () => setImmediate(more));
    };
    more();
  });
  assert.ok(sent < 200, `it hangs up on a body without end (after ${sent} MB)`);
  assert.ok(most < 100 << 20, `it kept ${(most / (1 << 20)).toFixed(0)} MB of it`);
  assert.equal((await fetch(`${tower.url}/tower/info`)).status, 200, 'and goes on serving');
});

test('M4: a swap whose answer is lost while the mint cannot be asked is found at the next start, though later swaps were saved', { timeout: 60_000 }, async () => {
  const viewer = await ViewerWallet.open(MINT);
  await viewer.topUp(64);
  const db = new StateDb(':memory:');
  const dw = deterministicWallet(db);
  const w = new Wallet(MINT, { unit: 'sat', ...dw.options });
  await w.loadMint();
  const at = dw.counters();
  const lost = sum(await w.receive((await viewer.pay(20)).token)); // carried out; say its answer never came
  const down = Object.assign(Object.create(w) as Wallet, { restore: () => Promise.reject(new Error('mint down')) });
  assert.deepEqual(await dw.afterFailure(down, at, new Error('fetch failed')), []);
  const kept = await w.receive((await viewer.pay(8)).token);
  dw.markSaved(); // a later sale is saved
  const again = deterministicWallet(db); // a restart
  const found = await again.recover(w, new Set(kept.map((p) => p.secret)));
  assert.equal(sum(found), lost);
  again.markSaved();
  assert.deepEqual(await again.recover(w, new Set()), [], 'and is not looked for again once saved');
});

test('H3: one proof the mint will not take with the others does not hold them up; payments locked to a retired key are redeemed too', { timeout: 60_000 }, async () => {
  const viewer = await ViewerWallet.open(MINT);
  await viewer.topUp(128);
  const [now, old] = [newSecpKey(), newSecpKey()];
  const lock = (pk: string, all = false) => {
    const b = new P2PKBuilder().addLockPubkey(pk).lockUntil(Math.floor(Date.now() / 1000) + 3600).addRefundPubkey(newSecpKey().pk);
    return (all ? b.sigAll() : b).toOptions();
  };
  const stats = { mintRedemptions: 0, earned: 0 };
  const purse = await MintPurse.open(new StateDb(':memory:'), MINT, { unit: 'sat', primary: true, hooks: { log: () => undefined, stats: stats as never } });
  purse.enqueueLocked([
    ...(await viewer.lockOut(8, lock(now.pk), [8])),
    ...(await viewer.lockOut(4, lock(newSecpKey().pk), [4])), // nobody here can sign for this one
    ...(await viewer.lockOut(8, lock(old.pk), [8])),
    ...(await viewer.lockOut(8, lock(now.pk), [8])),
  ]);
  await purse.flushLocked([now.sk, old.sk]);
  assert.equal(purse.pendingCount, 1, 'only the bad one is left');
  assert.ok(purse.balance >= 21, `${purse.balance} sat redeemed of 24, less fees`);
});

test('L5: a site’s commission claim made for one key server is not good at another', { timeout: 30_000 }, async (t) => {
  const outDir = join(root, 'ks');
  await mkdir(outDir, { recursive: true });
  const ks = await startKeyServer({ outDir, mintUrl: MINT, stateFile: ':memory:', publicUrls: ['https://keys.example'] });
  t.after(() => ks.close());
  const site = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
  const claim = async (u: string) => {
    const r = await fetch(`${ks.url}/referrals/claim`, { method: 'POST', headers: { Authorization: authHeader('POST', u, site, [['payout', newSecpKey().pk]]) } });
    return `${r.status} ${await r.text()}`;
  };
  assert.match(await claim('https://other.example/referrals/claim'), /^401 .*another server/);
  for (const u of [ks.url, 'https://keys.example']) assert.doesNotMatch(await claim(`${u}/referrals/claim`), /^401/, `control: ${u} is its own`);
});

test('L3: files that hold money are replaced whole, however many writes come at once', async () => {
  const f = join(root, 'state.json');
  await writeFile(f, '[]');
  const reads: string[] = [];
  const writes = Array.from({ length: 60 }, (_, i) => writeWhole(f, JSON.stringify(Array(200 * (60 - i)).fill(i))));
  for (let i = 0; i < 40; i++) reads.push(await readFile(f, 'utf8'));
  await Promise.all(writes);
  for (const r of reads) JSON.parse(r);
  assert.equal((JSON.parse(await readFile(f, 'utf8')) as number[])[0], 59, 'the last one asked for is the one kept');
});
