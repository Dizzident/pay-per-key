/**
 * Programs that nobody looks after for a year: what fills up has room again by itself, and what asks others does not wear
 * them out. (The low findings and decisions of MAXREVIEW3.) The first four need a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { HostLedger } from '../src/lib/market.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { splitKeys, type ReleaseTerms } from '../src/lib/release.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { RelayPool, keyReleaseEvent, pubkeyOf } from '../src/tube/nostr.ts';
import { earnPlace, entrustShares, startReleaseAgent } from '../src/tube/release-agent.ts';
import { signTowerUpload, startWatchtower, towerAccount } from '../src/tube/watchtower.ts';
import { Cleanup, MINT, bodyOf, listen, newSk, noMint, sleep, wallet } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';

describe('a release agent that is full', { skip: noMint, timeout: 60_000 }, () => {
  for (const [title, days, next] of [['keeps what earned its place this year (control)', 300, 507], ['has room again a year after the last fee', 370, 200]] as [string, number, number][])
    it(title, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const dir = await dirFor(clean);
      const sk = newSecpKey().sk;
      const start = () => startReleaseAgent({ name: 'A', dir, mintUrl: MINT, sk, fee: 1, flushMs: 3_600_000, ohttp: false, maxHeldBytes: 40_000 });
      let agent = await start();
      let open = true;
      clean.add(async () => void (open && (await agent.close())));
      const other = newSecpKey().pk;
      const shares = (await splitKeys(Array.from({ length: 4 }, () => randomBytes(16).toString('hex')), 2, 2))[0]!;
      const upload = async () => {
        const by = newSk();
        const terms: ReleaseTerms = { contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 1, creatorPubkey: newSecpKey().pk, mint: MINT, unit: 'sat', agents: [{ url: agent.url, pubkey: agent.pubkey, fee: 1 }, { url: 'http://127.0.0.1:1', pubkey: other, fee: 1 }] };
        const r = await entrustShares(agent.url, keyReleaseEvent(terms, by), shares, by);
        await r.arrayBuffer();
        return { status: r.status, terms, by };
      };
      for (let i = 0; i < 2; i++) {
        const { status, terms, by } = await upload();
        assert.equal(status, 200);
        assert.equal(await earnPlace(await wallet(20), terms, pubkeyOf(by), terms.agents[0]!, shares), 1);
      }
      assert.equal((await upload()).status, 507, 'control: it is full of what was paid for');
      await agent.close();
      open = false;
      const db = new StateDb(join(dir, 'state.db'));
      const places = db.table<{ at: number; last?: number }>('held-place');
      for (const [k, p] of places.all()) places.put(k, { ...p, at: p.at - days * 86_400_000, ...(p.last && { last: p.last - days * 86_400_000 }) });
      await db.durable();
      db.close();
      agent = await start();
      open = true;
      assert.equal((await upload()).status, next);
    });
});

describe('a watchtower that a stranger fills, free of charge', { skip: noMint, timeout: 60_000 }, () => {
  it('refuses more at its limit, keeps what it has, and has room again when some are over', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await dirFor(clean);
    const start = () => startWatchtower({ name: 'T', dir, mintUrl: MINT, fee: 0, checkMs: 3_600_000, maxHeldBytes: 400_000 } as Parameters<typeof startWatchtower>[0]);
    let tower = await start();
    let open = true;
    clean.add(async () => void (open && (await tower.close())));
    const sk = newSecpKey().sk;
    const send = (channel: string, balance = 1, bytes = 50_000) =>
      fetch(`${tower.url}/tower/${towerAccount(sk)}/${channel}`, {
        method: 'POST',
        body: JSON.stringify(signTowerUpload(sk, channel, { balance, closeBy: Math.floor(Date.now() / 1000) + 86_400, swap: { inputs: [{ id: '00', amount: 1, secret: 'x'.repeat(bytes), C: '02' }], outputs: [{ id: '00', amount: 1, B_: '02' }] } })),
      }).then(async (r) => (await r.arrayBuffer(), r.status));
    const honest = randomBytes(32).toString('hex');
    assert.equal(await send(honest), 200);
    const got: number[] = [];
    for (let i = 0; i < 20; i++) got.push(await send(randomBytes(32).toString('hex')));
    t.diagnostic(`its limit is 400 kB; twenty closes of 50 kB: ${got.join(', ')}`);
    assert.equal(got.filter((x) => x === 200).length, 6);
    assert.equal(await send(honest, 2), 200, 'a later balance of a channel it watches');
    await tower.close();
    open = false;
    const db = new StateDb(join(dir, 'state.db'));
    const watched = db.table<{ status: string; closeBy: number }>('watched');
    const over = watched.keys().filter((k) => !k.endsWith(honest)).slice(0, 2);
    for (const k of over) watched.put(k, { ...watched.get(k)!, status: 'closed-by-owner' });
    await db.durable();
    db.close();
    tower = await start();
    open = true;
    assert.deepEqual([await send(randomBytes(32).toString('hex')), await send(randomBytes(32).toString('hex')), await send(randomBytes(32).toString('hex'))], [200, 200, 507]);
    const r = (await (await fetch(`${tower.url}/tower/${towerAccount(sk)}/${honest}`)).json()) as { balance: number };
    assert.equal(r.balance, 2, 'the honest one is still there');
  });
});

describe('a program whose wallet file has ecash that is spent already', { skip: noMint, timeout: 60_000 }, () => {
  it('shows the mint only what the refused payment showed it, and pays in the end', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    let last = 0;
    const asked: [states: number, justSeen: number][] = [];
    const mint = await listen(async (req, res) => {
      const body = (await bodyOf(req)).toString();
      if (req.url === '/v1/swap') last = (JSON.parse(body) as { inputs: unknown[] }).inputs.length;
      if (req.url === '/v1/checkstate') asked.push([(JSON.parse(body) as { Ys: unknown[] }).Ys.length, last]);
      const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body && { body }) });
      res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text());
    });
    clean.add(mint.close);
    let file: string | null = null;
    const store: ProofStore = { load: async () => file, save: async (d) => void (file = d) };
    const w = await ViewerWallet.open(mint.url, { store });
    await w.topUp(255);
    const old = file as string | null;
    for (let i = 0; i < 3; i++) await w.pay(5); // (what a crash forgets)
    file = old;
    const again = await ViewerWallet.open(mint.url, { store });
    asked.length = 0;
    const said: string[] = [];
    for (let i = 0; i < 12; i++) said.push(await again.pay(5).then(() => 'paid', (e: Error) => e.message));
    t.diagnostic(`${said.join(', ')}; proofs asked about, and those in the swap before: ${JSON.stringify(asked)}`);
    assert.ok(asked.length > 0, 'control: something was refused');
    for (const [n, seen] of asked) assert.ok(n <= seen, `asked about ${n} at once, of which the mint had seen ${seen} together`);
    assert.equal(said.at(-1), 'paid');
  });
});

describe('a relay that takes every connection and drops it', { timeout: 60_000, concurrency: true }, () => {
  const dropping = async (clean: Cleanup) => {
    const s = { n: 0, url: '' };
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss.once('listening', r));
    wss.on('connection', (ws) => (s.n++, ws.on('error', () => undefined), ws.close()));
    clean.add(() => new Promise<void>((r) => wss.close(() => r())));
    s.url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;
    return s;
  };
  it('is asked ever less often', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const relay = await dropping(clean);
    const pool = new RelayPool([relay.url]);
    const stop = pool.subscribe([{ kinds: [1] }], () => undefined);
    await sleep(20_000);
    stop();
    pool.close();
    t.diagnostic(`${relay.n} connections in 20 s`);
    assert.ok(relay.n >= 2 && relay.n <= 7);
  });
  it('is asked no more once the pool is closed', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const relay = await dropping(clean);
    const pool = new RelayPool([relay.url]);
    const stop = pool.subscribe([{ kinds: [1] }], () => undefined);
    clean.add(async () => stop());
    await sleep(300);
    pool.close();
    const n = relay.n;
    await sleep(4000);
    assert.ok(n >= 1, 'control');
    assert.equal(relay.n, n);
  });
});

it('two backup runs that keep one list of hosts lose nothing of what the other saw', async () => {
  let file: string | null = null;
  const at = { load: async () => file, save: async (d: string) => void (file = d) };
  const save = (l: HostLedger) => (l as { saveTo?: (f: typeof at) => Promise<void> }).saveTo?.(at) ?? at.save(JSON.stringify(l));
  const [a, b] = [HostLedger.from(file), HostLedger.from(file)];
  a.record('x', true);
  await save(a);
  b.record('x', false);
  b.record('y', true);
  await save(b);
  a.record('z', true);
  await save(a);
  await save(a);
  const all = HostLedger.from(file);
  assert.deepEqual(['x', 'y', 'z'].map((h) => [all.get(h)?.checks, all.get(h)?.failures]), [[2, 1], [1, 0], [1, 0]]);
  assert.equal(a.get('y')?.checks, 1, 'and each knows what the other saw');
});
