/**
 * Adversarial review of 5938476..HEAD (MAXREVIEW.md): proofs locked to the creator, taken without asking the mint
 * (src/lib/locked.ts, src/lib/release.ts). Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { getEncodedToken, type Proof } from '@cashu/cashu-ts';
import { newSecpKey, prepayLocked, secpPublicKey } from '../src/lib/locked.ts';
import { payShare, prepayAgent, splitKeys, type ReleaseTerms } from '../src/lib/release.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { keyReleaseEvent, pubkeyOf } from '../src/tube/nostr.ts';
import { entrustShares, startReleaseAgent } from '../src/tube/release-agent.ts';
import { Cleanup, MINT, hostile, makeVideo, newSk, noMint, now, offer, setup, sleep, wallet } from './reviewret-lib.ts';
import { MintPurse } from '../src/lib/mint-purse.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { mintProxy, pipelined, pipelinedText, proofWithSecret, putVideo } from './maxreview-lib.ts';
import { checkTicket, requestTicket, ticketPublic, ticketSecret } from '../src/lib/tickets.ts';

/** A creator, and one release agent that holds a share of each of its 8 keys (2 sat for the creator, 1 for the agent). */
async function agentWithShares(clean: Cleanup) {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-maxreview-agent-'));
  clean.add(() => rm(dir, { recursive: true, force: true }));
  const agent = await startReleaseAgent({ name: 'A', dir, mintUrl: MINT, sk: newSecpKey().sk, fee: 1, flushMs: 3_600_000, ohttp: false });
  clean.add(() => agent.close());
  const nostrSk = newSk();
  const creator = newSecpKey();
  const terms: ReleaseTerms = { contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 2, creatorPubkey: creator.pk, mint: MINT, unit: 'sat', agents: [{ url: agent.url, pubkey: agent.pubkey, fee: 1 }, { url: 'http://127.0.0.1:1', pubkey: newSecpKey().pk, fee: 1 }] };
  const shares = await splitKeys(Array.from({ length: 8 }, () => randomBytes(16).toString('hex')), 2, 2);
  const at = `${agent.url}/release/${pubkeyOf(nostrSk)}/${terms.contentId}`;
  const put = await entrustShares(agent.url, keyReleaseEvent(terms, nostrSk), shares[0]!, nostrSk);
  assert.equal(put.status, 200, await put.text());
  const buy = (i: number, token: string) => fetch(`${at}/share/${i}`, { headers: { 'X-Cashu': token } }).then(async (r) => ({ status: r.status, body: await r.text() }));
  /** The lock of each part, as a secret made by hand. */
  const secret = (part: 'creator' | 'fee', tags: string[][]) => JSON.stringify(['P2PK', { nonce: randomBytes(32).toString('hex'), data: part === 'creator' ? creator.pk : agent.pubkey, tags: [...(part === 'creator' ? [['pubkeys', agent.pubkey], ['n_sigs', '2']] : []), ...tags] }]);
  const token = (proofs: Proof[]) => getEncodedToken({ mint: MINT, unit: 'sat', proofs });
  return { agent, creator, terms, at, buy, secret, token };
}

describe('a locked proof', { skip: noMint, timeout: 300_000 }, () => {
  it('buys one key, also when it is shown for several at once', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const out = await mkdtemp(join(tmpdir(), 'ppk-maxreview-'));
    clean.add(() => rm(out, { recursive: true, force: true }));
    const v = makeVideo({ segments: 12, bytes: 64 });
    await putVideo(out, v);
    const lockKey = newSecpKey();
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', locked: { privkey: lockKey.sk, batchSize: 1000, flushMs: 3_600_000 } });
    clean.add(() => ks.close());
    const prepaid = await prepayLocked(await wallet(20), { creatorPubkey: lockKey.pk, count: 1, price: 1, lockSeconds: 3600 });
    const token = getEncodedToken({ mint: MINT, unit: 'sat', proofs: prepaid.proofs });
    const get = (i: number) => ({ path: `/content/${v.manifest.contentId}/key/${i}`, headers: { 'X-Cashu': token } });
    assert.equal((await fetch(`${ks.url}/content/${v.manifest.contentId}/key/0`)).status, 402, 'control: the video is known (and in the key server’s memory)');
    // One TCP write with a request for each key.
    const got = await pipelined(ks.url, v.keys.map((_, i) => get(i)));
    t.diagnostic(`12 keys asked for with one locked proof of 1 sat: ${got.join(', ')}; sold ${ks.stats.keysSold}, proofs to redeem ${ks.stats.pendingLocked}`);
    assert.equal(got.length, 12, 'control: all were answered');
    assert.equal(got.filter((x) => x === 200).length, 1, 'keys sold for the one proof');
  });

  it('gets one delivery ticket: a seeder cannot make up twelve deliveries, which the creator pays for, out of 1 sat', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const out = await mkdtemp(join(tmpdir(), 'ppk-maxreview-'));
    clean.add(() => rm(out, { recursive: true, force: true }));
    const v = makeVideo({ segments: 12, bytes: 64 });
    await putVideo(out, v);
    const lockKey = newSecpKey();
    const ticketSk = randomBytes(32).toString('hex');
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', ticketSk, locked: { privkey: lockKey.sk, batchSize: 1000, flushMs: 3_600_000 } });
    clean.add(() => ks.close());
    // A seeder on the creator's list buys keys to look busy (docs/RETAINERS.md: "at the full price").
    const [creator, seller] = [pubkeyOf(newSk()), pubkeyOf(newSk())];
    const prepaid = await prepayLocked(await wallet(20), { creatorPubkey: lockKey.pk, count: 1, price: 1, lockSeconds: 3600 });
    const token = getEncodedToken({ mint: MINT, unit: 'sat', proofs: prepaid.proofs });
    assert.equal((await fetch(`${ks.url}/content/${v.manifest.contentId}/key/0`)).status, 402, 'control: the video is known');
    const asked = v.keys.map(() => requestTicket({ creator, seller }));
    const text = await pipelinedText(ks.url, asked.map((x, i) => ({ path: `/content/${v.manifest.contentId}/key/${i}`, headers: { 'X-Cashu': token, 'X-PPK-Blind': x.blinded } })));
    const key = ticketPublic(ticketSecret(ticketSk, v.manifest.contentId));
    const answers = text.split(/(?=HTTP\/1\.1 \d{3} )/).filter(Boolean);
    const tickets = answers.flatMap((x, i) => {
      const signed = /^x-ppk-ticket: (\S+)/im.exec(x)?.[1];
      const got = signed && asked[i]!.open(signed, key);
      return got && checkTicket(got, key, { creator, seller }) ? [got] : [];
    });
    t.diagnostic(`one proof of 1 sat: ${tickets.length} good tickets for the seeder itself, each worth a segment of prepaid capacity and a place in the creator's record`);
    assert.equal(answers.length, 12, 'control: all were answered');
    assert.equal(tickets.length, 1);
  });

  it('gains a seeder that buys keys itself no more than a first purchase (docs/RETAINERS.md), whatever it does with one proof', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean, { video: makeVideo({ segments: 12, bytes: 64 }) });
    const out = await mkdtemp(join(tmpdir(), 'ppk-maxreview-'));
    clean.add(() => rm(out, { recursive: true, force: true }));
    await putVideo(out, c.video);
    // The creator's key server as the demo runs it with --retain: locked proofs taken, tickets given.
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', ticketSk: c.lockSk, locked: { privkey: c.lockSk, batchSize: 100_000, flushMs: 3_600_000 } });
    clean.add(() => ks.close());
    const id = c.video.manifest.contentId;
    const key = ticketPublic(ticketSecret(c.lockSk, id));
    // The seeder: passes the agent's tests, and shows tickets that it got for itself. Nobody watches the video.
    const shown: { nonce: string; sig: string; n: number }[] = [];
    const m = await hostile(c.video, { tickets: (after) => shown.slice(after, after + 2000) });
    clean.add(m.close);
    const purse = await wallet(60);
    let forKeys = 0;
    const burst = async (want: number) => {
      const before = purse.balance;
      const { proofs } = await prepayLocked(purse, { creatorPubkey: secpPublicKey(c.lockSk), count: 1, price: 1, lockSeconds: 3600 });
      forKeys += before - purse.balance;
      const token = getEncodedToken({ mint: MINT, unit: 'sat', proofs });
      const asked = c.video.keys.map(() => requestTicket({ creator: c.creator, seller: m.pubkey }));
      const text = await pipelinedText(ks.url, asked.map((x, i) => ({ path: `/content/${id}/key/${i}`, headers: { 'X-Cashu': token, 'X-PPK-Blind': x.blinded } })));
      text.split(/(?=HTTP\/1\.1 \d{3} )/).filter(Boolean).forEach((x, i) => {
        const signed = /^x-ppk-ticket: (\S+)/im.exec(x)?.[1];
        const got = signed ? asked[i]!.open(signed, key) : undefined;
        if (got && shown.length < want) shown.push({ nonce: got.nonce, sig: got.sig, n: shown.length + 1 });
      });
    };
    const agent = await c.agent({ firstSegments: 10, maxSegments: 100, minDelivered: 3, budgetPerDay: 200 }, { sats: 400 });
    const real = Date.now;
    let ahead = 0;
    Date.now = () => real() + ahead;
    clean.add(() => void (Date.now = real));
    assert.equal((await fetch(`${ks.url}/content/${id}/key/0`)).status, 402, 'control: the key server knows the video');
    for (let i = 0; i < 10; i++) {
      await c.pool.publish(offer(m.sk, c.video, m.url));
      await agent.tick();
      const sold = m.orders.reduce((a, x) => a + x.segments, 0);
      for (let k = 0; k < 4 && shown.length < sold && purse.balance >= 5; k++) await burst(sold);
      ahead += 3_600_000;
    }
    const first = m.orders[0]!.segments * m.orders[0]!.price;
    const paid = m.orders.reduce((a, x) => a + x.segments * x.price, 0);
    t.diagnostic(`in ten hours: the creator bought capacity ${m.orders.length} times for ${paid} sat, the first for ${first}; the seeder showed ${shown.length} tickets and spent ${forKeys} sat on keys, the fees for them included; no viewer`);
    assert.ok(m.orders.length > 0, 'control');
    assert.ok(paid - forKeys <= first + 5, `it is ${paid - forKeys} sat ahead; "using its own tickets … gains it about a first purchase at most"`);
  });

  it('buys one share from a release agent, also when it is shown for several at once', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const a = await agentWithShares(clean);
    const w = await wallet(20);
    const purse = await prepayAgent(w, a.terms, a.terms.agents[0]!, 1);
    const token = payShare(purse, a.terms)!;
    assert.equal((await fetch(`${a.at}/share/0`)).status, 402, 'control');
    const got = await pipelined(a.agent.url, Array.from({ length: 8 }, (_, i) => ({ path: `${new URL(a.at).pathname}/share/${i}`, headers: { 'X-Cashu': token } })));
    t.diagnostic(`8 shares asked for with one payment: ${got.join(', ')}; sold ${a.agent.stats.sharesSold}, owed to the creator ${a.agent.stats.owedNow} proofs`);
    assert.equal(got.length, 8, 'control: all were answered');
    assert.equal(got.filter((x) => x === 200).length, 1);
  });

  it('that the mint will never take buys nothing (the sender can have its money back later: a free key)', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const out = await mkdtemp(join(tmpdir(), 'ppk-maxreview-'));
    clean.add(() => rm(out, { recursive: true, force: true }));
    const v = makeVideo({ segments: 3, bytes: 64 });
    await putVideo(out, v);
    const lockKey = newSecpKey();
    const log: string[] = [];
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', log: (m) => void log.push(m), locked: { privkey: lockKey.sk, batchSize: 1000, flushMs: 3_600_000, minLockSeconds: 1 } });
    clean.add(() => ks.close());
    const refund = newSecpKey();
    const secret = JSON.stringify(['P2PK', { nonce: randomBytes(32).toString('hex'), data: lockKey.pk, tags: [['locktime', String(now() + 4)], ['refund', refund.pk]] }]);
    const p = await proofWithSecret(await wallet(20), 4, secret);
    // Its sender adds a witness of its own: a "preimage" of 2000 characters. The mint takes no witness longer than 1024.
    const padded = { ...p, witness: JSON.stringify({ signatures: [], preimage: 'a'.repeat(2000) }) } as Proof;
    const res = await fetch(`${ks.url}/content/${v.manifest.contentId}/key/0`, { headers: { 'X-Cashu': getEncodedToken({ mint: MINT, unit: 'sat', proofs: [padded] }) } });
    await ks.flush();
    await ks.flush();
    const redeemed = ks.purse();
    await sleep(5_000);
    const thief = await ViewerWallet.open(MINT);
    const back = await thief.receive(getEncodedToken({ mint: MINT, unit: 'sat', proofs: [p] }), refund.sk).catch((e: Error) => e.message);
    t.diagnostic(`the key: ${res.status}; the key server redeemed ${redeemed} sat (${log.filter((x) => /batch/.test(x)).at(-1)}); after the locktime its sender took back: ${back}`);
    assert.ok(res.status !== 200 || redeemed > 0, `a key for nothing: the key server got ${redeemed} sat, and the sender has ${back} back`);
  });

  it('that the mint will never take holds up none of a release agent’s other fees', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const a = await agentWithShares(clean);
    const w = await wallet(60);
    const honest = payShare(await prepayAgent(w, a.terms, a.terms.agents[0]!, 1), a.terms)!;
    const lock = [['locktime', String(now() + 3600)], ['refund', newSecpKey().pk]];
    const creatorPart = await proofWithSecret(w, 2, a.secret('creator', lock));
    // Its fee: locked to the agent alone as it should be, but its refund key is named twice.
    const twice = newSecpKey().pk;
    const fee = await proofWithSecret(w, 1, a.secret('fee', [['locktime', String(now() + 3600)], ['refund', twice, twice]]));
    assert.equal((await a.buy(0, honest)).status, 200, 'control: an honest viewer’s');
    const odd = await a.buy(1, a.token([creatorPart, fee]));
    await a.agent.flush();
    await a.agent.flush();
    t.diagnostic(`the odd payment: ${odd.status} ${odd.status === 200 ? '(sold)' : odd.body}; fees redeemed after two flushes: ${a.agent.purse()}`);
    const next = payShare(await prepayAgent(w, a.terms, a.terms.agents[0]!, 1), a.terms)!;
    assert.equal((await a.buy(2, next)).status, 200);
    await a.agent.flush();
    assert.ok(a.agent.purse() + a.agent.stats.feesEarned > 0, 'none of the honest fees can be redeemed, now or ever: the queue is one swap, and the odd proof never leaves it');
  });

  it('that the mint will never take holds up none of what a release agent has for the creator', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const a = await agentWithShares(clean);
    const w = await wallet(80);
    const out = await mkdtemp(join(tmpdir(), 'ppk-maxreview-'));
    clean.add(() => rm(out, { recursive: true, force: true }));
    const log: string[] = [];
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: ':memory:', log: (m) => void log.push(m), locked: { privkey: a.creator.sk }, releaseAgents: { urls: () => [a.agent.url], everyMs: 3_600_000 } });
    clean.add(() => ks.close());
    const purse = await prepayAgent(w, a.terms, a.terms.agents[0]!, 6);
    for (let i = 0; i < 3; i++) assert.equal((await a.buy(i, payShare(purse, a.terms)!)).status, 200);
    await ks.collectRelease();
    assert.ok(ks.purse() >= 5, `control: three honest payments are collected (${ks.purse()} sat)`);
    const before = ks.purse();
    for (let i = 3; i < 6; i++) assert.equal((await a.buy(i, payShare(purse, a.terms)!)).status, 200);
    // One more payment, its creator's part locked as it should be, but for a tag the mint cannot make sense of (and a locktime in the year 5138).
    const lock = [['locktime', '99999999999'], ['refund', newSecpKey().pk]];
    const odd = await a.buy(6, a.token([await proofWithSecret(w, 2, a.secret('creator', [...lock, ['n_sigs_refund', '5']])), await proofWithSecret(w, 1, a.secret('fee', lock))]));
    await ks.collectRelease();
    await ks.collectRelease();
    t.diagnostic(`the odd payment: ${odd.status}; collected since: ${ks.purse() - before} sat; ${log.filter((x) => /collect/.test(x)).at(-1)}`);
    assert.ok(ks.purse() - before >= 5, 'the creator’s money from three honest sales, and from every later one at this agent, is not collected (until the viewers can take it back)');
  });

  it('that the mint will never take is not tried again and again for ever', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const out = await mkdtemp(join(tmpdir(), 'ppk-maxreview-'));
    clean.add(() => rm(out, { recursive: true, force: true }));
    const v = makeVideo({ segments: 16, bytes: 64 });
    await putVideo(out, v);
    const lockKey = newSecpKey();
    const mint = await mintProxy();
    clean.add(mint.close);
    const ks = await startKeyServer({ outDir: out, mintUrl: mint.url, stateFile: ':memory:', locked: { privkey: lockKey.sk, batchSize: 1000, flushMs: 3_600_000 } });
    clean.add(() => ks.close());
    const purse = await MintPurse.open(new StateDb(':memory:'), mint.url, { unit: 'sat', primary: true, hooks: { log: () => undefined, stats: { mintRedemptions: 0, earned: 0 } as never } });
    const w = await wallet(60);
    for (let i = 0; i < 12; i++) {
      const p = await proofWithSecret(w, 1, JSON.stringify(['P2PK', { nonce: randomBytes(32).toString('hex'), data: lockKey.pk, tags: [['locktime', '99999999999'], ['refund', newSecpKey().pk], ['n_sigs_refund', '5']] }]));
      const res = await fetch(`${ks.url}/content/${v.manifest.contentId}/key/${i}`, { headers: { 'X-Cashu': getEncodedToken({ mint: mint.url, unit: 'sat', proofs: [p] }) } });
      assert.equal(res.status, 400, 'refused at the door');
      purse.enqueueLocked([p]); // (as if a shape we do not know of had got past it)
    }
    // Half an hour, with a flush every 30 s.
    const swaps = () => mint.calls.filter((c) => JSON.stringify(c).includes('/v1/swap')).length;
    const per: number[] = [];
    const real = Date.now;
    clean.add(() => void (Date.now = real));
    for (let i = 0; i < 60; i++) {
      Date.now = () => real() + i * 30_000;
      const before = swaps();
      await ks.flush();
      await purse.flushLocked(lockKey.sk);
      per.push(swaps() - before);
    }
    Date.now = real;
    t.diagnostic(`12 payments of 1 sat that the mint will never take: swaps at each flush (every 30 s, with nothing new to redeem): ${per.join(', ')}; still queued: ${purse.pendingCount}`);
    const late = per.slice(-20).reduce((a, b) => a + b, 0) / 10;
    assert.ok(per[0]! > 0, 'control: they are tried');
    assert.ok(late <= 7, `${late} swaps a minute for ever; a mint that lets one address make 20 swaps a minute serves this key server nothing else`);
  });
});
