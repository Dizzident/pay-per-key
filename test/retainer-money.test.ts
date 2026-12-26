/**
 * An order for capacity while the mint is unsteady: its answer lost, or the
 * mint away, or the seeder restarted in between. The money is taken once, and
 * a token that is spent is accepted only if this seeder's own swap spent it.
 * Needs a test mint (PPK_MINT); a front before it loses answers.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { authHeader } from '../src/lib/http-auth.ts';
import { ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { startCapacity, type CapacityOrder } from '../src/tube/capacity.ts';
import { pubkeyOf } from '../src/tube/nostr.ts';
import { MINT, Cleanup, bodyOf, listen, makeVideo, newSk, noMint, now, seeder, sellerAt, setup, sha, type Video } from './reviewret-lib.ts';

type Mode = 'up' | 'away' | 'lose';
/** `away`: no request gets to the mint. `lose`: swaps do, and are carried out, and no answer comes back. */
async function frontedMint(clean: Cleanup) {
  let mode: Mode = 'up';
  let swaps = 0;
  const m = await listen(async (req, res) => {
    const body = await bodyOf(req);
    if (mode === 'away') return res.destroy();
    const r = await fetch(MINT + req.url, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(body.length && { body: new Uint8Array(body) }) });
    const answer = Buffer.from(await r.arrayBuffer());
    if (req.url === '/v1/swap') swaps++;
    if (mode === 'lose') return res.destroy();
    return res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(answer);
  });
  clean.add(m.close);
  return { url: m.url, set: (x: Mode) => void (mode = x), get swaps() { return swaps; } };
}
const purse = async (mint: string, sats: number) => {
  const w = await ViewerWallet.open(mint);
  await w.topUp(sats);
  return w;
};
const orderOf = async (url: string, sk: string, v: Video, token: string, segments: number): Promise<CapacityOrder> => ({
  id: randomBytes(16).toString('hex'), seller: await sellerAt(url), contentId: v.manifest.contentId, manifestSha256: v.manifestSha256, sources: [], ticketKey: ticketPublic(ticketSecret(sk, v.manifest.contentId)), segments, price: 1, until: now() + 86_400, token,
});
const send = async (url: string, sk: string, order: CapacityOrder) => {
  const body = JSON.stringify(order);
  const res = await fetch(`${url}/capacity`, { method: 'POST', headers: { Authorization: authHeader('POST', `${url}/capacity`, sk, [['payload', sha(body)]]) }, body });
  return { status: res.status, text: await res.text() };
};

describe('an order, with an unsteady mint', { skip: noMint, timeout: 180_000 }, () => {
  for (const restart of [false, true])
    it(`whose payment went through and whose answer was lost is good when sent again${restart ? ', also to a seeder that was restarted' : ''}`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const { root, pool, video } = await setup(clean);
      const mint = await frontedMint(clean);
      const o = { mintUrl: mint.url, dir: join(root, 's'), nostrSk: newSk() };
      let s = await seeder(root, pool, o);
      clean.add(() => s.close());
      const me = newSk();
      const w = await purse(mint.url, 30);
      const order = await orderOf(s.url, me, video, (await w.pay(12)).token, 12);
      mint.set('lose');
      const first = await send(s.url, me, order);
      assert.equal(first.status, 503, first.text);
      if (restart) {
        await s.close();
        mint.set('up');
        s = await seeder(root, pool, o);
      }
      mint.set('up');
      const again = await send(s.url, me, order);
      assert.equal(again.status, 200, again.text);
      assert.equal((await send(s.url, me, order)).status, 200, 'and once more, by its receipt');
      const other = await send(s.url, me, { ...order, id: randomBytes(16).toString('hex') });
      assert.equal(other.status, 400, 'the same token buys no other order');
    });

  it('of a token spent long ago is not good because the mint was away for a moment', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    const mint = await frontedMint(clean);
    const s = await seeder(root, pool, { mintUrl: mint.url });
    clean.add(() => s.close());
    const [me, honest] = [newSk(), newSk()];
    const w = await purse(mint.url, 60);
    const spent = (await w.pay(12)).token;
    await w.receive(spent);
    const order = await orderOf(s.url, me, video, spent, 12);
    mint.set('away');
    assert.equal((await send(s.url, me, order)).status, 503, 'control: no answer from the mint');
    mint.set('up');
    // An honest buyer's money comes in next: at the numbers the first try would have used.
    assert.equal((await send(s.url, honest, await orderOf(s.url, honest, video, (await w.pay(12)).token, 12))).status, 200);
    const again = await send(s.url, me, order);
    assert.equal(again.status, 400, `it was paid with the money of another: ${again.text}`);
  });

  it('…nor because the seeder stopped right before it asked the mint, and others paid since', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    const o = { dir: join(root, 's'), nostrSk: newSk() };
    let s = await seeder(root, pool, o);
    clean.add(() => s.close());
    const [me, honest] = [newSk(), newSk()];
    const w = await purse(MINT, 60);
    assert.equal((await send(s.url, honest, await orderOf(s.url, honest, video, (await w.pay(12)).token, 12))).status, 200);
    const spent = (await w.pay(12)).token;
    await w.receive(spent);
    const order = await orderOf(s.url, me, video, spent, 12);
    await s.close();
    // Its note is there, with the numbers the swap was to use, and none of them was used.
    const db = new StateDb(join(o.dir, 'state.db'));
    const mark = JSON.stringify({ at: Object.fromEntries(db.table<number>('counter-next').all()), by: db.table<string>('last-run').get('id') });
    db.table('capacity-taking').put(`${pubkeyOf(me)}:${order.id}`, { of: createHash('sha256').update(`12:${spent}`).digest('hex'), marks: [mark] });
    db.close();
    s = await seeder(root, pool, o);
    assert.equal((await send(s.url, honest, await orderOf(s.url, honest, video, (await w.pay(12)).token, 12))).status, 200, 'control: the next payment uses those numbers');
    assert.equal((await send(s.url, me, order)).status, 400);
  });

  it('…nor when the mint was never asked', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const db = new StateDb(':memory:');
    clean.add(() => db.close());
    let tries = 0;
    const s = await listen((req, res) => cap.route(req, new URL(req.url!, 'http://x').pathname, new URLSearchParams(), (st, b) => void res.writeHead(st).end(b)));
    clean.add(s.close);
    const cap = startCapacity({
      db, sk: newSk(), unit: 'sat', url: () => s.url, price: () => 1, maxOwed: 100, hold: () => undefined, log: () => undefined,
      take: async (_token, _amount, begin) => (begin(`mark ${tries}`), tries++ ? { error: 'token already spent' } : { error: 'no answer', unsure: true, notSent: true }),
      took: async (mark) => mark === 'mark 0', // (another's payment came in there since; the second try's own swap was refused)
    });
    const me = newSk();
    const order = await orderOf(s.url, me, makeVideo(), 'x', 12);
    assert.deepEqual([(await send(s.url, me, order)).status, (await send(s.url, me, order)).status], [503, 400]);
  });

  it('is not enlarged under the id of one that was paid', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool, video } = await setup(clean);
    const mint = await frontedMint(clean);
    const s = await seeder(root, pool, { mintUrl: mint.url });
    clean.add(() => s.close());
    const me = newSk();
    const w = await purse(mint.url, 60);
    const order = await orderOf(s.url, me, video, (await w.pay(1)).token, 1);
    mint.set('lose');
    assert.equal((await send(s.url, me, order)).status, 503);
    mint.set('up');
    assert.equal((await send(s.url, me, { ...order, segments: 40 })).status, 400);
    const { token } = await w.pay(40);
    await w.receive(token);
    assert.equal((await send(s.url, me, { ...order, segments: 40, token })).status, 400, 'forty segments for the one sat that went through');
    assert.equal((await send(s.url, me, order)).status, 200, 'control: the one that was paid for');
  });
});
