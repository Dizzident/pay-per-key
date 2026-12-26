/**
 * Adversarial review: what 8371ff0 brought in, or did not finish, where it
 * fixes findings of this review. Each test says what should hold.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Wallet, createNewMintKeys, deriveKeysetId, getEncodedToken, serializeMintKeys, type Proof } from '@cashu/cashu-ts';
import { authHeader } from '../src/lib/http-auth.ts';
import { ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { Cleanup, MINT, bodyOf, host, hostile, listen, makeVideo, newSk, noMint, now, offer, seeder, sellerAt, setup, sha, sleep, wallet, type Video } from './reviewret-lib.ts';
import { mintProxy } from './maxreview-lib.ts';

const orderId = () => randomBytes(16).toString('hex');
/** An order as anyone can send it, with any token. */
async function place(url: string, sk: string, v: Video, o: { id: string; segments: number; token: string; sources: string[] }) {
  const u = `${url}/capacity`;
  const body = JSON.stringify({ ...o, seller: await sellerAt(url), contentId: v.manifest.contentId, manifestSha256: v.manifestSha256, ticketKey: ticketPublic(ticketSecret(sk, v.manifest.contentId)), price: 1, until: now() + 86_400 });
  const r = await fetch(u, { method: 'POST', headers: { Authorization: authHeader('POST', u, sk, [['payload', sha(body)]]) }, body });
  return { status: r.status, text: (await r.text()).slice(0, 120) };
}
const testMint = async () => {
  const m = new Wallet(MINT, { unit: 'sat' });
  await m.loadMint();
  return m;
};
const madeUp = (id: string, amount: number, secret = randomBytes(32).toString('hex')) => ({ id, amount, secret, C: '02' + sha('c') }) as unknown as Proof;

/** The test mint, but until `rotate()` it signs with another, older keyset. */
async function rotatingMint() {
  const real = (await (await fetch(`${MINT}/v1/keys`)).json()) as { keysets: { id: string; unit: string; input_fee_ppk: number; keys: Record<string, string> }[] };
  const next = real.keysets.find((k) => k.unit === 'sat')!;
  const keys = serializeMintKeys(createNewMintKeys(20 as never).pubKeys) as Record<string, string>;
  const old = { id: deriveKeysetId(keys, { unit: 'sat', input_fee_ppk: 100, versionByte: 1 }), unit: 'sat', input_fee_ppk: 100, keys };
  let rotated = false;
  const s = await listen(async (req, res) => {
    const body = await bodyOf(req);
    const path = req.url ?? '/';
    const json = (status: number, x: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(x));
    const info = ({ keys: _, ...k }: typeof old, active: boolean) => ({ ...k, active });
    if (path === '/v1/keysets') return json(200, { keysets: [info(old, !rotated), info(next, rotated)] });
    if (path === '/v1/keys') return json(200, { keysets: [{ ...(rotated ? next : old), active: true }] });
    if (path === `/v1/keys/${old.id}`) return json(200, { keysets: [{ ...old, active: !rotated }] });
    if (path === '/v1/swap' && rotated && body.toString().includes(`"${old.id}"`)) return json(400, { detail: 'keyset is inactive', code: 12002 });
    const r = await fetch(MINT + path, { method: req.method, headers: { 'Content-Type': 'application/json' }, ...(req.method === 'GET' ? {} : { body: new Uint8Array(body) }) });
    res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(await r.text());
  });
  return { ...s, next: next.id, rotate: () => void (rotated = true) };
}

describe('an order for capacity that was not paid', { skip: noMint, timeout: 90_000 }, () => {
  it('is not taken for paid with somebody else’s money once the mint has changed its keys', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const m = await rotatingMint();
    clean.add(m.close);
    const s = await seeder(c.root, c.pool, { mintUrl: m.url });
    clean.add(() => s.close());
    const free = await host([c.video]);
    clean.add(free.close);
    const mint = await testMint();
    // Someone without any money: made-up proofs, with a secret so long that the mint's answer is no plain refusal.
    const evil = newSk();
    const order = { id: orderId(), segments: 1000, sources: [free.url], token: getEncodedToken({ mint: m.url, unit: 'sat', proofs: [madeUp(m.next, 1024, 'a'.repeat(2000))] }) };
    const first = await place(s.url, evil, c.video, order);
    const again = await place(s.url, evil, c.video, order);
    assert.ok(first.status !== 200 && again.status !== 200, 'control: worth nothing now');
    m.rotate();
    const pay = async () => {
      const paid = await purse.pay(5);
      return place(s.url, newSk(), c.video, { id: orderId(), segments: 5, sources: [free.url], token: getEncodedToken({ mint: m.url, unit: 'sat', proofs: mint.decodeToken(paid.token).proofs }) });
    };
    const purse = await wallet(60);
    const others = [await pay(), await pay()]; // (the first may only teach the seeder the new keys)
    assert.equal(others[1]!.status, 200, `control: an honest buyer pays with the new keys (${others.map((x) => `${x.status} ${x.text}`).join('; ')})`);
    const later = await place(s.url, evil, c.video, order);
    t.diagnostic(`made-up money: ${first.status} ${first.text}; again: ${again.status}; after the mint changed its keys and others paid: ${later.status} ${later.text}`);
    assert.notEqual(later.status, 200, 'a signed receipt for 1000 segments, for nothing');
  });

  it('keeps nobody else from buying', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    // A mint that is 150 ms away.
    const far = await mintProxy({ before: async () => void (await sleep(150)) });
    clean.add(far.close);
    const s = await seeder(c.root, c.pool, { mintUrl: far.url });
    clean.add(() => s.close());
    const free = await host([c.video]);
    clean.add(free.close);
    const mint = await testMint();
    const keyset = mint.getKeyset().id;
    const w = await wallet(120);
    const honest = async (n: number) => {
      let sold = 0;
      for (let i = 0; i < n; i++) {
        const paid = await w.pay(5);
        const r = await place(s.url, newSk(), c.video, { id: orderId(), segments: 5, sources: [free.url], token: getEncodedToken({ mint: far.url, unit: 'sat', proofs: mint.decodeToken(paid.token).proofs }) });
        if (r.status === 200) sold++;
        else await paid.refund();
        await sleep(200);
      }
      return sold;
    };
    assert.equal(await honest(3), 3, 'control');
    let stop = false;
    let sent = 0;
    // Three at a time, each under a new name, for all the room the seeder says it has, with proofs made up on the spot.
    const stranger = async () => {
      while (!stop) {
        const { room } = (await (await fetch(`${s.url}/capacity`)).json()) as { room: number };
        if (room) sent++;
        else await sleep(5);
        if (room) await place(s.url, newSk(), makeVideo({ segments: 1, bytes: 16 }), { id: orderId(), segments: room, sources: [], token: getEncodedToken({ mint: far.url, unit: 'sat', proofs: Array.from({ length: 17 }, (_, i) => madeUp(keyset, 2 ** i)) }) }).catch(() => undefined);
      }
    };
    const running = [stranger(), stranger(), stranger()];
    await sleep(500);
    const sold = await honest(8);
    stop = true;
    await Promise.all(running);
    t.diagnostic(`while a stranger sent ${sent} orders with made-up money: ${sold} of 8 honest orders were sold`);
    assert.equal(sold, 8);
  });
});

describe('capacity that no viewer used', { skip: noMint, timeout: 60_000 }, () => {
  /** On which days the agent, which looks now and then for 130 days, buys from its one seeder; `away`: its offer lapses for some days. */
  const bought = async (t: { after(f: () => Promise<void>): void }, away: boolean) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const m = await hostile(c.video, { price: 1 });
    clean.add(m.close);
    const agent = await c.agent({ firstSegments: 10, days: 7, testEverySec: 3600 }, { sats: 400 });
    const real = Date.now;
    const days: number[] = [];
    try {
      for (const day of [0, 1, 8, 9, 12, 15, 21, 50, 80, 95, 100, 105, 110, 120, 130]) {
        Date.now = () => real() + day * 86_400_000;
        if (!(away && day >= 9 && day < 20)) await c.pool.publish(offer(m.sk, c.video, m.url, { price: 1, expires: now() + 2 * 86_400 - 60 }));
        for (let i = 0; i < 2; i++) await agent.tick();
        while (days.length < m.orders.length) days.push(day);
      }
    } finally {
      Date.now = real;
    }
    return days;
  };
  it('is bought once more after 90 days (docs/RETAINERS.md), also from a seeder that was there all the time', async (t) => {
    const [control, always] = [await bought(t, true), await bought(t, false)];
    t.diagnostic(`bought on day ${control.join(' and ')} from a seeder that was away from day 9 to 20; on day ${always.join(' and ')} from one that was never away`);
    assert.ok(control.some((d) => d > 90), 'control');
    assert.ok(always.some((d) => d > 90));
  });
});
