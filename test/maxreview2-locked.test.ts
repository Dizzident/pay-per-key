/**
 * Review of the fixes in 4503fd2 (MAXREVIEW2.md): locked payments that are taken without asking the mint
 * (src/lib/locked.ts, src/lib/mint-purse.ts, src/tube/release-agent.ts). Each test says what should hold.
 * Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Wallet, getEncodedToken, type Proof } from '@cashu/cashu-ts';
import { newSecpKey, prepayLocked } from '../src/lib/locked.ts';
import { payShare, prepayAgent, splitKeys, type ReleaseTerms } from '../src/lib/release.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { keyReleaseEvent, pubkeyOf } from '../src/tube/nostr.ts';
import { entrustShares, startReleaseAgent } from '../src/tube/release-agent.ts';
import { Cleanup, MINT, makeVideo, newSk, noMint, wallet } from './reviewret-lib.ts';
import { mintProxy, putVideo } from './maxreview-lib.ts';

const token = (proofs: Proof[], mint = MINT) => getEncodedToken({ mint, unit: 'sat', proofs });
/**
 * The same payment as a token of the older form (cashuA: plain JSON), with one more field in each proof. `reserved` is
 * a field of Nutshell's own wallet; given a value that is no boolean, the mint answers the whole swap with 422 and no
 * error code of its own.
 */
const withField = (proofs: Proof[], mint = MINT) =>
  'cashuA' + Buffer.from(JSON.stringify({ token: [{ mint, proofs: proofs.map((p) => ({ id: p.id, amount: p.amount.toNumber(), secret: p.secret, C: p.C, dleq: p.dleq, reserved: 'x' })) }], unit: 'sat' })).toString('base64url');

async function keyServer(clean: Cleanup, o: { segments: number; mintUrl?: string; sk?: string; agents?: string[] }) {
  const out = await mkdtemp(join(tmpdir(), 'ppk-maxreview2-'));
  clean.add(() => rm(out, { recursive: true, force: true }));
  const v = makeVideo({ segments: o.segments, bytes: 16 });
  await putVideo(out, v);
  const key = o.sk ? { sk: o.sk, pk: '' } : newSecpKey();
  const log: string[] = [];
  const ks = await startKeyServer({
    outDir: out, mintUrl: o.mintUrl ?? MINT, stateFile: ':memory:', log: (m) => void log.push(m),
    locked: { privkey: key.sk, batchSize: 100_000, flushMs: 3_600_000 },
    ...(o.agents && { releaseAgents: { urls: () => o.agents!, everyMs: 3_600_000 } }),
  });
  clean.add(() => ks.close());
  const buy = (i: number, x: string) => fetch(`${ks.url}/content/${v.manifest.contentId}/key/${i}`, { headers: { 'X-Cashu': x } }).then(async (r) => (await r.arrayBuffer(), r.status));
  return { ks, v, key, log, buy };
}

describe('one odd locked payment', { skip: noMint, timeout: 60_000 }, () => {
  it('stops none of the others at the key server', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await keyServer(clean, { segments: 12 });
    const honest = (await prepayLocked(await wallet(60), { creatorPubkey: s.key.pk, count: 9, price: 2, lockSeconds: 3600 })).proofs;
    const odd = (await prepayLocked(await wallet(20), { creatorPubkey: s.key.pk, count: 1, price: 2, lockSeconds: 3600 })).proofs;
    for (let i = 0; i < 3; i++) assert.equal(await s.buy(i, token([honest[i]!])), 200);
    await s.ks.flush();
    assert.equal(s.ks.purse(), 5, 'control: three payments of 2 sat are redeemed in one swap (1 sat to the mint)');

    const got = await s.buy(3, withField(odd));
    for (let i = 4; i < 10; i++) assert.equal(await s.buy(i, token([honest[i - 1]!])), 200);
    for (let i = 0; i < 5; i++) await s.ks.flush();
    // (Swaps that are split cost the mint's fee more than once: 8 of 12 is enough.)
    t.diagnostic(`the odd payment of 2 sat: ${got}; six honest ones after it: redeemed ${s.ks.purse() - 5} of 12 sat in five flushes; still queued ${s.ks.stats.pendingLocked}; ${s.log.filter((x) => /error/.test(x)).at(-1)}`);
    assert.ok(s.ks.purse() - 5 >= 8, 'nothing that comes after it can be redeemed any more, until the viewers can take it back');
  });

  it('stops neither a release agent’s fees nor what it holds for the creator', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const dir = await mkdtemp(join(tmpdir(), 'ppk-maxreview2-agent-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    const agent = await startReleaseAgent({ name: 'A', dir, mintUrl: MINT, sk: newSecpKey().sk, fee: 2, flushMs: 3_600_000, ohttp: false });
    clean.add(() => agent.close());
    const nostrSk = newSk();
    const creator = newSecpKey();
    const terms: ReleaseTerms = { contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 2, creatorPubkey: creator.pk, mint: MINT, unit: 'sat', agents: [{ url: agent.url, pubkey: agent.pubkey, fee: 2 }, { url: 'http://127.0.0.1:1', pubkey: newSecpKey().pk, fee: 2 }] };
    const shares = await splitKeys(Array.from({ length: 12 }, () => randomBytes(16).toString('hex')), 2, 2);
    assert.equal((await entrustShares(agent.url, keyReleaseEvent(terms, nostrSk), shares[0]!, nostrSk)).status, 200);
    const s = await keyServer(clean, { segments: 1, sk: creator.sk, agents: [agent.url] });
    const buy = (i: number, x: string) => fetch(`${agent.url}/release/${pubkeyOf(nostrSk)}/${terms.contentId}/share/${i}`, { headers: { 'X-Cashu': x } }).then(async (r) => (await r.text(), r.status));
    const cw = new Wallet(MINT, { unit: 'sat' });
    await cw.loadMint();
    const purse = await prepayAgent(await wallet(90), terms, terms.agents[0]!, 10);
    const settle = async (n: number) => {
      for (let i = 0; i < n; i++) (await agent.flush(), await s.ks.collectRelease());
      return { fees: agent.purse(), creator: s.ks.purse() };
    };
    for (let i = 0; i < 3; i++) assert.equal(await buy(i, payShare(purse, terms)!), 200);
    const first = await settle(1);
    assert.deepEqual(first, { fees: 5, creator: 5 }, 'control: three sales, 2 sat each for the agent and the creator, 1 sat to the mint for each swap');

    const got = await buy(3, withField(cw.decodeToken(payShare(purse, terms)!).proofs));
    for (let i = 4; i < 10; i++) assert.equal(await buy(i, payShare(purse, terms)!), 200);
    const then = await settle(4);
    t.diagnostic(`the odd payment: ${got}; from six honest sales after it the agent redeemed ${then.fees - first.fees} of 12 sat, and the creator collected ${then.creator - first.creator} of 12`);
    assert.ok(then.fees - first.fees >= 8 && then.creator - first.creator >= 8, 'neither the agent nor the creator gets anything any more');
  });
});

describe('locked payments taken while the mint is away', { skip: noMint, timeout: 100_000 }, () => {
  it('are redeemed when it is back, also if there are more than a mint takes in one swap', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    // A film of 68 minutes in 4-second segments; its viewer has prepaid it as a batch, as the app does.
    const [n, per] = [1020, 510];
    const mint = await mintProxy();
    clean.add(mint.close);
    const s = await keyServer(clean, { segments: n, mintUrl: mint.url });
    const film: Proof[] = [];
    for (let i = 0; i < n; i += per) film.push(...(await prepayLocked(await wallet(per + 80), { creatorPubkey: s.key.pk, count: per, price: 1, lockSeconds: 3600 })).proofs);
    assert.equal(await s.buy(0, token([film[0]!], mint.url)), 200);
    mint.hooks.before = () => 'refuse'; // (503: the mint is being restarted)
    let sold = 1;
    for (let i = 1; i < n; i += 30) sold += (await Promise.all(film.slice(i, i + 30).map((p, j) => s.buy(i + j, token([p], mint.url))))).filter((x) => x === 200).length;
    assert.equal(sold, n, 'control: locked payments are taken without the mint');
    await s.ks.flush();
    assert.equal(s.ks.purse(), 0, 'control: the mint is away');
    mint.hooks.before = undefined;
    for (let i = 0; i < 2; i++) await s.ks.flush();
    t.diagnostic(`${sold} keys sold for 1 sat each; two flushes after the mint is back: ${s.ks.purse()} sat redeemed, ${s.ks.stats.pendingLocked} payments queued; ${s.log.filter((x) => /error/.test(x)).at(-1)}`);
    assert.ok(s.ks.purse() > 900, 'none of it can be redeemed: the mint refuses a swap of more than 1000 proofs, and the queue only grows');
  });
});
