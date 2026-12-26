/**
 * Review of e40dd47 (MAXREVIEW2.md, second part): how the programs that run unattended deal with a mint that limits
 * them, has a fault of its own, or sits behind a proxy (src/lib/mint-purse.ts, src/lib/keyserver.ts, src/lib/keysets.ts,
 * src/lib/state-db.ts). Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Wallet, getEncodedToken, serializeProofs } from '@cashu/cashu-ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey, prepayLocked } from '../src/lib/locked.ts';
import { MintPurse } from '../src/lib/mint-purse.ts';
import { payShare, prepayAgent, splitKeys, type ReleaseTerms } from '../src/lib/release.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { keyReleaseEvent, pubkeyOf } from '../src/tube/nostr.ts';
import { entrustShares, startReleaseAgent } from '../src/tube/release-agent.ts';
import { Cleanup, MINT, bodyOf, listen, makeVideo, newSk, noMint, sleep, wallet } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';

type Answer = [status: number, body: string];
const FROM_A_PROXY = '<html>not now</html>';
/** The test mint behind something that may answer in its place (`instead`), or change what it answered (`after`). */
async function front(clean: Cleanup) {
  const s = { instead: undefined as ((path: string) => Answer | undefined) | undefined, after: undefined as ((path: string, status: number) => Answer | undefined) | undefined, swaps: 0, turnedAway: 0, open: 0 };
  const h = await listen(async (req, res) => {
    s.open++;
    try {
      const body = await bodyOf(req);
      const path = req.url ?? '/';
      if (path === '/v1/swap') s.swaps++;
      let got = s.instead?.(path);
      if (got) s.turnedAway++;
      else {
        const r = await fetch(MINT + path, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body: body.toString() }) });
        const text = await r.text();
        got = s.after?.(path, r.status) ?? [r.status, text];
      }
      res.writeHead(got[0], { 'Content-Type': got[1].startsWith('<') ? 'text/html' : 'application/json' }).end(got[1]);
    } finally {
      s.open--;
    }
  });
  clean.add(h.close);
  return Object.assign(s, { url: h.url });
}
const dirFor = async (clean: Cleanup) => {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-maxreview3-'));
  clean.add(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
async function openPurse(clean: Cleanup, url: string, o: { db?: StateDb; primary?: boolean } = {}) {
  const db = o.db ?? new StateDb(join(await dirFor(clean), 's.db'));
  if (!o.db) clean.add(() => db.close());
  const log: string[] = [];
  const purse = await MintPurse.open(db, url, { unit: 'sat', primary: o.primary ?? true, hooks: { log: (x: string) => void log.push(x), stats: { mintRedemptions: 0, earned: 0 } } as never });
  return { purse, log, db };
}
const locked = async (pk: string, count: number, price: number, lockSeconds = 3600) => (await prepayLocked(await wallet(count * price + Math.ceil(count / 5) + 60), { creatorPubkey: pk, count, price, lockSeconds })).proofs;
async function keyServer(clean: Cleanup, mintUrl: string, segments: number, o: { sk?: string; agents?: string[]; flushMs?: number } = {}) {
  const out = await dirFor(clean);
  const v = makeVideo({ segments, bytes: 16 });
  await putVideo(out, v);
  const key = o.sk ? { sk: o.sk, pk: '' } : newSecpKey();
  const log: string[] = [];
  const ks = await startKeyServer({
    outDir: out, mintUrl, stateFile: ':memory:', log: (m) => void log.push(m), locked: { privkey: key.sk, ...(o.flushMs && { flushMs: o.flushMs }) },
    ...(o.agents && { releaseAgents: { urls: () => o.agents!, everyMs: 3_600_000 } }),
  });
  clean.add(() => ks.close());
  const buy = (i: number, proof: Parameters<typeof getEncodedToken>[0]['proofs'][number]) =>
    fetch(`${ks.url}/content/${v.manifest.contentId}/key/${i}`, { headers: { 'X-Cashu': getEncodedToken({ mint: mintUrl, unit: 'sat', proofs: [proof] }) } }).then(async (r) => (await r.arrayBuffer(), r.status));
  return { ks, key, log, buy };
}

describe('a key server at a mint with Nutshell’s own rate limit', { skip: noMint, timeout: 120_000 }, () => {
  for (const flushMs of [undefined, 15_000]) it(`has income for longer than the first ten minutes${flushMs ? ', also if it is set to redeem every 15 seconds' : ''}`, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const s = await keyServer(clean, mint.url, 120);
    const film = await locked(s.key.pk, 120, 4, 3 * 3600);
    // cashu/mint/limit.py of Nutshell 0.22.1, on unless switched off: 20 swaps a minute for an address, "fixed window with
    // elastic expiry". Each swap, refused or not, starts the minute anew: only a whole minute without any sets it back.
    let [n, until] = [0, 0];
    mint.instead = (path) => {
      if (path !== '/v1/swap') return undefined;
      const now = Date.now();
      if (now >= until) n = 0;
      until = now + 60_000;
      return ++n > 20 ? [429, '{"detail":"Rate limit exceeded."}'] : undefined;
    };
    await s.ks.close(); // (it was only needed for its key; the one below has the test's clock)
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    const k = await keyServer(clean, mint.url, 120, { sk: s.key.sk, flushMs });
    const at: number[] = [];
    let sold = 0;
    // One key every 30 seconds for an hour (less than one viewer buys), with the key server's usual settings.
    for (let i = 0; i < 120; i++) {
      if ((await k.buy(i, film[i]!)) === 200) sold++;
      t.mock.timers.tick(30_000);
      for (let idle = 0; idle < 3; ) (await sleep(15), (idle = mint.open ? 0 : idle + 1));
      if (i % 20 === 19) at.push(k.ks.purse());
    }
    t.diagnostic(`${sold} keys sold for 4 sat each in an hour; in the purse after every ten minutes: ${at.join(', ')} sat; swaps sent ${mint.swaps}, turned away ${mint.turnedAway}`);
    assert.equal(sold, 120, 'control: locked payments are taken without the mint');
    assert.ok(k.ks.purse() >= (flushMs ? 350 : 380), 'after 20 flushes the mint turns every one away, and each new try, sooner than a minute after the last, keeps it so: nothing is redeemed any more');
  });
});

/** A release agent that has sold `sales` shares, and the creator's key server that collects for them; all at one mint. */
async function agentScene(clean: Cleanup, sales: number) {
  const mint = await front(clean);
  const agent = await startReleaseAgent({ name: 'A', dir: await dirFor(clean), mintUrl: mint.url, sk: newSecpKey().sk, fee: 1, flushMs: 3_600_000, ohttp: false });
  clean.add(() => agent.close());
  const [nostrSk, lock] = [newSk(), newSecpKey()];
  const terms: ReleaseTerms = { contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 1, creatorPubkey: lock.pk, mint: mint.url, unit: 'sat', agents: [{ url: agent.url, pubkey: agent.pubkey, fee: 1 }, { url: 'http://127.0.0.1:1', pubkey: newSecpKey().pk, fee: 1 }] };
  const shares = await splitKeys(Array.from({ length: sales }, () => randomBytes(16).toString('hex')), 2, 2);
  assert.equal((await entrustShares(agent.url, keyReleaseEvent(terms, nostrSk), shares[0]!, nostrSk)).status, 200);
  const { ks, log } = await keyServer(clean, mint.url, 1, { sk: lock.sk, agents: [agent.url] });
  const w = await wallet(2 * sales + Math.ceil(sales / 5) + 60);
  let sold = 0;
  for (let i = 0; i < sales; i += 150) {
    const n = Math.min(150, sales - i);
    const purse = await prepayAgent(w, { ...terms, mint: MINT }, terms.agents[0]!, n);
    const tokens = Array.from({ length: n }, () => payShare(purse, terms)!);
    for (let j = 0; j < n; j += 15) sold += (await Promise.all(tokens.slice(j, j + 15).map((x, l) => fetch(`${agent.url}/release/${pubkeyOf(nostrSk)}/${terms.contentId}/share/${i + j + l}`, { headers: { 'X-Cashu': x } }).then(async (r) => (await r.text(), r.status))))).filter((x) => x === 200).length;
  }
  assert.equal(sold, sales, 'control: the agent sold them');
  return { mint, ks, log };
}

describe('what a release agent holds for a creator', { skip: noMint, timeout: 120_000 }, () => {
  for (const [what, answer] of [['a proxy in front of the mint said 403', [403, FROM_A_PROXY]], ['the mint had a fault of its own (Nutshell: 400 and code 0)', [400, '{"detail":"database is locked","code":0}']]] as [string, Answer][])
    it(`comes in one round later when ${what} during one round`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const s = await agentScene(clean, 12);
      s.mint.instead = () => answer;
      await s.ks.collectRelease();
      s.mint.instead = undefined;
      for (let i = 0; i < 3; i++) await s.ks.collectRelease();
      t.diagnostic(`12 payments of 1 sat; one round with ${answer[0]}, then three with a mint that works: ${s.ks.purse()} sat; ${s.log.filter((x) => /error/.test(x)).at(-1)}`);
      assert.ok(s.ks.purse() >= 8, 'put off for a day, all of them; their locks run out within the hour, and then the buyers can take them back');
    });

  it('comes in as fast as fifteen viewers pay it in', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    // A key every four seconds for each: 225 a minute, and the creator's server was away for a minute or so.
    const s = await agentScene(clean, 300);
    await s.ks.collectRelease();
    t.diagnostic(`300 payments of 1 sat held; one round, as there is one every minute: ${s.ks.purse()} sat`);
    assert.ok(s.ks.purse() >= 250, '200 a minute from each agent and no more: the rest waits until its locks have run out');
  });
});

describe('locked payments that wait at a key server', { skip: noMint, timeout: 120_000 }, () => {
  /** Flushes every 30 s; the mint is `away` for so many minutes. When is the money in, and how often was the mint asked for a swap meanwhile? */
  const outage = async (clean: Cleanup, away: number, instead: (path: string) => Answer | undefined) => {
    const mint = await front(clean);
    const { purse } = await openPurse(clean, mint.url);
    const key = newSecpKey();
    purse.enqueueLocked(await locked(key.pk, 40, 2));
    mint.instead = instead;
    const real = Date.now;
    const t0 = real();
    let asked = 0;
    try {
      for (let m = 0; m <= 60; m += 0.5) {
        if (m === away) (mint.instead = undefined), (asked = mint.swaps);
        Date.now = () => t0 + m * 60_000;
        await purse.flushLocked(key.sk);
        if (purse.balance) return { at: m, asked };
      }
    } finally {
      Date.now = real;
    }
    return { at: undefined, asked };
  };

  it('come in when the mint is back, also when a proxy in front of it said 404 meanwhile', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const r = await outage(clean, 20, () => [404, FROM_A_PROXY]);
    t.diagnostic(`404 for 20 minutes: the money is in at minute ${r.at ?? '(not within the hour)'}`);
    assert.ok(r.at !== undefined && r.at <= 22, 'each is taken for refused by the mint, and put off for 2, 4, 8, 16 … minutes; a payment is taken with ten minutes left on its lock');
  });

  it('are no reason to ask a mint more often that limits swaps', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const r = await outage(clean, 20, (path) => (path === '/v1/swap' ? [429, '{"detail":"Rate limit exceeded."}'] : undefined));
    t.diagnostic(`429 for swaps for 20 minutes, 40 flushes: ${r.asked} swaps sent; the money is in at minute ${r.at ?? '(not within the hour)'}`);
    assert.ok(r.asked <= 45, 'from the fourth 429 on the batch is halved down to single payments: up to 79 swaps for 40 payments instead of one');
    // (A mint that refuses again and again is left alone for three minutes at most.)
    assert.ok(r.at !== undefined && r.at <= 24, 'and each payment is put off for ever longer');
  });

  it('do not hold up a clean stop while the mint’s swaps fail', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const s = await keyServer(clean, mint.url, 6, { flushMs: 3_600_000 });
    const film = await locked(s.key.pk, 6, 2);
    for (const [i, p] of film.entries()) assert.equal(await s.buy(i, p), 200);
    mint.instead = (path) => (path === '/v1/swap' ? [500, 'no'] : undefined);
    const took = async (f: () => Promise<unknown>) => {
      const t0 = performance.now();
      await f();
      return Math.round((performance.now() - t0) / 100) / 10;
    };
    const flushes = [await took(() => s.ks.flush()), await took(() => s.ks.flush()), await took(() => s.ks.flush())];
    const stop = await took(() => s.ks.close());
    t.diagnostic(`6 payments wait; three flushes with a mint whose swaps fail: ${flushes.join(', ')} s; the stop after that: ${stop} s`);
    assert.ok(stop < 20, 'the last flush halves them: 11 swaps for 6 payments, each sent again for 5 s (250 payments: 40 minutes)');
  });
});

describe('a purse full of small payments', { skip: noMint, timeout: 90_000 }, () => {
  it('can be moved to another mint, as a key server does when one mint holds its limit', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const db = new StateDb(join(await dirFor(clean), 's.db'));
    clean.add(() => db.close());
    // What 1,500 sales leave of which each brought 1 sat after the mint's fee.
    const cw = new Wallet(MINT, { unit: 'sat' });
    await cw.loadMint();
    const w = await wallet(1700);
    for (let i = 0; i < 3; i++) {
      const got = await cw.ops.receive((await w.pay(500)).token).asRandom(Array.from({ length: 500 }, () => 1)).run();
      db.atomic(() => serializeProofs(got).forEach((v, j) => db.table<string>('purse').put(got[j]!.secret, v)));
    }
    const { purse } = await openPurse(clean, MINT, { db });
    const { purse: other } = await openPurse(clean, (await front(clean)).url, { db, primary: false });
    assert.equal(purse.balance, 1500, 'control');
    const small = await purse.moveTo(other, 300);
    assert.equal(small.state, 'moved', `control: ${small.detail}`);
    const r = [await purse.moveTo(other, 950)];
    t.diagnostic(`a purse of 1,500 proofs of 1 sat; move 300: ${small.state}; then 950: ${r.map((x) => `${x.state} (${x.detail ?? 'fine'})`).join(', ')}`);
    assert.equal(r[0]!.state, 'moved', 'more than 1000 proofs in one payment: refused each time, so the mint stays full, and the key server takes no more payments there');
  });
});

describe('a swap that the mint carried out, and then answered with a fault of its own', { skip: noMint, timeout: 60_000 }, () => {
  it('is not taken for refused: the money is asked for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const mint = await front(clean);
    const { purse, log } = await openPurse(clean, mint.url);
    const key = newSecpKey();
    let once = true;
    // Nutshell answers any exception with 400 and code 0, also one after the swap is done (its cache of answers, say).
    mint.after = (path, status) => (path === '/v1/swap' && status === 200 && once ? ((once = false), [400, '{"detail":"Error 111 connecting to redis","code":0}']) : undefined);
    purse.enqueueLocked(await locked(key.pk, 40, 1));
    const got = await purse.flushLocked(key.sk);
    for (let i = 0; i < 3; i++) (purse.enqueueLocked(await locked(key.pk, 10, 1)), await purse.flushLocked(key.sk), await purse.recoverLost());
    t.diagnostic(`40 payments of 1 sat: the flush brought ${got}; three more of 10 later the purse holds ${purse.balance} sat, ${purse.pendingCount} payments are queued; ${log.filter((x) => /error/.test(x)).at(-1)}`);
    assert.ok(purse.balance >= 36 + 27, 'the mint has given 36 sat for them, and nobody asks for those');
  });
});
