/**
 * Adversarial review of 5938476..HEAD (MAXREVIEW.md): the money side of capacity bought ahead (src/tube/capacity.ts,
 * the seeder's `takeToken`). Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { getEncodedToken } from '@cashu/cashu-ts';
import { ownTicket, ticketHeader, ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { authHeader } from '../src/lib/http-auth.ts';
import { pubkeyOf, type NostrEvent } from '../src/tube/nostr.ts';
import { mintProxy } from './maxreview-lib.ts';
import { MINT, Cleanup, host, newSk, noMint, now, seeder, sellerAt, setup, sha, until, wallet, type Video } from './reviewret-lib.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { join } from 'node:path';

/** POST /capacity with this very token (reviewret-lib's buyCapacity pays one of its own first). */
export async function orderWith(url: string, sk: string, v: Video, o: { token: string; segments: number; id?: string; sources?: string[]; until?: number }) {
  const order = { id: o.id ?? randomBytes(16).toString('hex'), seller: await sellerAt(url), contentId: v.manifest.contentId, manifestSha256: v.manifestSha256, sources: o.sources ?? [], ticketKey: ticketPublic(ticketSecret(sk, v.manifest.contentId)), segments: o.segments, price: 1, until: o.until ?? now() + 86_400, token: o.token };
  const body = JSON.stringify(order);
  const res = await fetch(`${url}/capacity`, { method: 'POST', headers: { Authorization: authHeader('POST', `${url}/capacity`, sk, [['payload', sha(body)]]), 'Content-Type': 'application/json' }, body });
  const text = await res.text();
  let parsed: (NostrEvent & { error?: string }) | string = text;
  try {
    parsed = JSON.parse(text) as NostrEvent & { error?: string };
  } catch {
    /* a 500 is plain text */
  }
  return { status: res.status, body: parsed };
}

/** A well-formed token of a keyset this mint has never had. */
const strangeToken = () => getEncodedToken({ mint: MINT, unit: 'sat', proofs: [{ id: '00deadbeefdeadbe', amount: 64, secret: randomBytes(32).toString('hex'), C: '02' + '11'.repeat(32) }] as never });

describe('an order for capacity', { skip: noMint, timeout: 120_000 }, () => {
  it('is not taken for paid with a token that was spent long ago', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const free = await host([c.video]);
    clean.add(free.close);
    const s = await seeder(c.root, c.pool);
    clean.add(() => s.close());

    // The attacker's own 40 sat, moved to itself: the first token is spent, and the money is still its own.
    const [mine, other] = [await wallet(60), await wallet(0)];
    const { token: spent } = await mine.pay(40);
    await other.receive(spent);
    assert.ok(other.balance >= 39, 'control: the attacker still has its money');

    const id = randomBytes(16).toString('hex');
    const evil = newSk();
    const order = (token: string, orderId: string) => orderWith(s.url, evil, c.video, { segments: 40, sources: [free.url], id: orderId, token });
    assert.equal((await order(spent, randomBytes(16).toString('hex'))).status, 400, 'control: by itself, a spent token is refused');

    const before = s.balance;
    const first = await order(strangeToken(), id);
    t.diagnostic(`a token of an unknown keyset: ${first.status} ${JSON.stringify(first.body)}`);
    const second = await order(spent, id);
    t.diagnostic(`then the spent one, same order id: ${second.status} ${JSON.stringify(second.body).slice(0, 160)}; the seeder got ${s.balance - before} sat`);
    // And it is real capacity: segments served for nothing.
    let served = 0;
    if (second.status === 200 && (await until(() => s.stats.fetched === 1))) {
      const sk = ticketSecret(evil, c.video.manifest.contentId);
      for (let i = 0; i < 6; i++) {
        const r = await fetch(`${s.url}/${c.video.manifest.segments[i]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(sk, { creator: pubkeyOf(evil), seller: await sellerAt(s.url) }), ticketPublic(sk), pubkeyOf(evil)) } });
        void r.body?.cancel();
        if (r.status === 200) served++;
      }
    }
    assert.deepEqual([second.status, served, s.balance - before], [400, 0, 0], `it signed a receipt for 40 segments and served ${served}, for ${s.balance - before} sat`);
  });

  it('nor is a bonus: the seeder says it took money that it never got', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const s = await seeder(c.root, c.pool);
    clean.add(() => s.close());
    const [mine, other] = [await wallet(40), await wallet(0)];
    const { token: spent } = await mine.pay(20);
    await other.receive(spent);
    const evil = newSk();
    const seller = await sellerAt(s.url);
    const id = randomBytes(16).toString('hex');
    const pay = async (token: string) => {
      const body = JSON.stringify({ id, seller, contentId: c.video.manifest.contentId, amount: 20, token });
      const r = await fetch(`${s.url}/capacity/bonus`, { method: 'POST', body, headers: { Authorization: authHeader('POST', `${s.url}/capacity/bonus`, evil, [['payload', sha(body)]]) } });
      return { status: r.status, body: await r.text() };
    };
    const before = s.balance;
    await pay(strangeToken());
    const got = await pay(spent);
    assert.deepEqual([got.status, s.balance - before], [400, 0], got.body);
  });

  it('whose money the mint gave the seeder as the line to the mint failed is good when it is sent again', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const free = await host([c.video]);
    clean.add(free.close);
    const mint = await mintProxy();
    clean.add(mint.close);
    const opts = { mintUrl: mint.url, dir: join(c.root, 'one-seeder'), nostrSk: newSk(), channelSk: newSecpKey().sk };
    let s = await seeder(c.root, c.pool, opts);
    clean.add(() => s.close());
    const creator = newSk();
    const w = await ViewerWallet.open(mint.url);
    await w.topUp(100);
    // The mint swaps the order's token for the seeder; its answer is lost, and nobody reaches the mint for a while.
    const { token } = await w.pay(40);
    let down = false;
    mint.hooks.before = () => (down ? 'drop' : undefined);
    mint.hooks.after = (x) => (x.path.startsWith('/v1/swap') && !down ? ((down = true), 'drop') : undefined);
    const id = randomBytes(16).toString('hex');
    const send = () => orderWith(s.url, creator, c.video, { token, segments: 40, id, sources: [free.url] });
    const first = await send();
    mint.hooks.before = mint.hooks.after = undefined;
    const again = await send();
    await s.close();
    s = await seeder(c.root, c.pool, opts);
    const third = await send();
    t.diagnostic(`the order: ${first.status} ${JSON.stringify(first.body).slice(0, 120)}; sent again: ${again.status} ${JSON.stringify(again.body).slice(0, 120)}; and after the seeder restarted: ${third.status}; the seeder now holds ${s.balance} sat`);
    assert.ok(s.balance >= 39, 'control: the money is the seeder’s');
    assert.ok(first.status >= 500 || first.status === 200, `it answers ${first.status}, which ends the order at once at the agent (retainer.ts:436): 40 sat gone to an honest seeder that owes nothing for them`);
    assert.equal(again.status, 200, 'and the note that would let the same order through has been deleted');
  });
});
