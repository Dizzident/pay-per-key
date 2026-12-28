/**
 * A key server whose owner names another first mint: what docs/REVIEW-55 gives as the way out when the only mint is gone
 * for good ("until its owner names another"), and the only way to have release agents and the watchtower back when the
 * first of several is gone. Says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { getEncodedToken } from '@cashu/cashu-ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey, prepayLocked } from '../src/lib/locked.ts';
import { fileWalletAt } from '../src/lib/file-store.ts';
import { payShare, prepayAgent, splitKeys, type ReleaseTerms } from '../src/lib/release.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { keyReleaseEvent, pubkeyOf, sign } from '../src/tube/nostr.ts';
import { entrustShares, startReleaseAgent } from '../src/tube/release-agent.ts';
import { putVideo } from './maxreview-lib.ts';
import { Cleanup, makeVideo, newSk, noMint } from './reviewret-lib.ts';
import { ownMint } from './review12-lib.ts';

const DOWN = () => [502, 'Bad gateway'] as [number, string];

async function setup(clean: Cleanup) {
  const [a, b] = [await ownMint(clean, 1), await ownMint(clean, 2)];
  const out = await mkdtemp(join(tmpdir(), 'ppk-review12-'));
  clean.add(() => rm(out, { recursive: true, force: true }));
  const v = makeVideo({ segments: 16, bytes: 16, price: 16 });
  await putVideo(out, v, { commission: { max: 50 } });
  const lock = newSecpKey();
  const log: string[] = [];
  const start = async (...mints: string[]) => {
    const ks = await startKeyServer({ outDir: out, mintUrl: mints[0]!, mints: mints.slice(1), stateFile: join(out, 'ks.db'), referralEpochSec: 0, log: (m) => void log.push(m), locked: { privkey: lock.sk, flushMs: 3_600_000 }, channels: { privkey: lock.sk } });
    clean.add(() => ks.close().catch(() => undefined));
    return ks;
  };
  const site = newSk();
  let n = 0;
  const key = (ks: { url: string }) => `${ks.url}/content/${v.manifest.contentId}/key/${n++ % 16}`;
  /** Each way to pay: a token, a payment locked to the creator, a channel. */
  const token = async (ks: { url: string }, w: ViewerWallet) => (await fetch(key(ks), { headers: { 'X-Cashu': (await w.pay(16)).token, 'X-PPK-Referrer': pubkeyOf(site), 'X-PPK-Commission': '50' } })).status;
  const locked = async (ks: { url: string }, w: ViewerWallet) => {
    const { proofs } = await prepayLocked(w, { creatorPubkey: lock.pk, count: 1, price: 16, lockSeconds: 3600 });
    return (await fetch(key(ks), { headers: { 'X-Cashu': getEncodedToken({ mint: w.wallet.mint.mintUrl, unit: 'sat', proofs }) } })).status;
  };
  const channel = async (ks: { url: string }, w: ViewerWallet) => (await (await ChannelPayer.load(w)).buy(ks.url, key(ks), 16, { capacity: 64, lifetime: 3600 })).res.status;
  const claim = async (ks: { url: string }, mint?: string) => {
    const url = `${ks.url}/referrals/claim`;
    const auth = sign({ kind: 27235, content: String(n++), tags: [['u', url], ['method', 'POST'], ['payout', newSecpKey().pk], ...(mint ? [['mint', mint]] : [])] }, site);
    const r = await fetch(url, { method: 'POST', headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` } });
    return { status: r.status, ...((await r.json()) as { token?: string; owedMsat?: number; error?: string }) };
  };
  const rich = async (m: { url: string }) => {
    const w = await ViewerWallet.open(m.url);
    await w.topUp(400);
    return w;
  };
  return { a, b, start, token, locked, channel, claim, rich, log };
}

describe('a key server whose first mint is another one now', { skip: noMint, timeout: 120_000 }, () => {
  it('redeems locked payments and pays commission at the new one, its only mint having gone', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await setup(clean);
    let ks = await s.start(s.a.url);
    const [wa, wb] = [await s.rich(s.a), await s.rich(s.b)];
    assert.deepEqual([await s.token(ks, wa), await s.locked(ks, wa)], [200, 200], 'control: it sells at its first mint');
    const instead = s.a.instead;
    s.a.instead = DOWN;
    await ks.close();
    ks = await s.start(s.b.url);
    t.diagnostic(`what it says it holds at the new mint, where nobody has paid it yet: ${JSON.stringify(ks.balances())}`);
    assert.deepEqual([await s.token(ks, wb), await s.locked(ks, wb), await s.locked(ks, wb)], [200, 200, 200], 'control: it takes money at the new one');
    const errors: string[] = [];
    for (let i = 0; i < 3; i++) await ks.flush().catch((e: Error) => void errors.push(e.message));
    const paid = await s.claim(ks);
    t.diagnostic(`redeeming locked payments: ${errors[0] ?? 'ok'}; still waiting: ${ks.balances()[s.b.url]!.pending}; a claim of commission: ${paid.token ? 'paid' : `${paid.status} ${paid.error}`}`);
    assert.deepEqual(errors, [], 'the locked payments of the old mint stop it from ever redeeming those of the new one: the payers have them back at the end of their lock');
    assert.equal(ks.balances()[s.b.url]!.pending, 0);
    assert.ok(paid.token, 'and what it holds of the old mint stops every payout');
    // The old one answers again after all, and is named again.
    await ks.close();
    s.a.instead = instead;
    ks = await s.start(s.b.url, s.a.url);
    await ks.flush();
    assert.ok(ks.balances()[s.a.url]!.balance >= 28, `what was paid at the old mint is still its own: ${JSON.stringify(ks.balances())}`);
  });

  it('keeps what it has at its other mint, when that one is named first', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await setup(clean);
    let ks = await s.start(s.a.url, s.b.url);
    const wb = await s.rich(s.b);
    assert.deepEqual([await s.token(ks, wb), await s.locked(ks, wb), await s.channel(ks, wb)], [200, 200, 200], 'control');
    const before = ks.balances()[s.b.url]!;
    assert.ok(before.balance > 0 && before.pending === 16);
    s.a.instead = DOWN;
    await ks.close();
    ks = await s.start(s.b.url);
    const after = ks.balances()[s.b.url]!;
    t.diagnostic(`at the second mint, before: ${JSON.stringify(before)}; once it is the first: ${JSON.stringify(after)}`);
    const real = Date.now;
    clean.add(() => void (Date.now = real));
    Date.now = () => real() + 3_420_000; // (the channel ends in three minutes: it is time to close it)
    await ks.closeExpiringChannels();
    t.diagnostic(`channels closed before they end: ${ks.stats.channelsClosed}`);
    // (Closing redeemed what waited, for the mint's fee of 1.)
    assert.ok(after.balance + after.pending >= 31, 'its purse and the payments not redeemed yet are gone from view, and nothing redeems them');
    assert.equal(ks.stats.channelsClosed, 1, 'the viewer can take the whole channel back, and has had the key');
  });

  it('and the wallet file of any other program (a site, a seeder, a search node, a creator): it pays with what it has at the new mint', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const [a, b] = [await ownMint(clean, 1), await ownMint(clean, 2)];
    const dir = await mkdtemp(join(tmpdir(), 'ppk-review12-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    const at = async (m: { url: string }) => {
      const store = await fileWalletAt(join(dir, 'wallet.json'), m.url);
      return { w: await ViewerWallet.open(m.url, { store }), store };
    };
    const old = await at(a);
    await old.w.topUp(64);
    old.store.close();
    a.instead = DOWN;
    const now = await at(b);
    clean.add(() => now.store.close());
    const shown = now.w.balance;
    await now.w.topUp(20);
    const paid = await now.w.pay(10).then(() => 'ok', (e: Error) => e.message);
    t.diagnostic(`64 sat at the old mint; opened at the new one it shows ${shown}, after a top-up of 20: ${now.w.balance}; it pays 10: ${paid}`);
    assert.equal(paid, 'ok', 'it takes the old mint’s ecash for its own, and pays nobody any more');
    assert.equal(shown, 0);
  });

  it('and a release agent: it goes on redeeming its fees', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const [a, b] = [await ownMint(clean, 1), await ownMint(clean, 2)];
    const dir = await mkdtemp(join(tmpdir(), 'ppk-review12-'));
    clean.add(() => rm(dir, { recursive: true, force: true }));
    const { sk } = newSecpKey();
    const start = (m: { url: string }) => startReleaseAgent({ name: 'A', dir, mintUrl: m.url, sk, fee: 1, flushMs: 3_600_000, ohttp: false, log: () => undefined });
    /** Viewers buy eight shares of a video from it. */
    const sell = async (agent: Awaited<ReturnType<typeof start>>, m: { url: string }) => {
      const [nostrSk, lock] = [newSk(), newSecpKey()];
      const terms: ReleaseTerms = { contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 1, creatorPubkey: lock.pk, mint: m.url, unit: 'sat', agents: [{ url: agent.url, pubkey: agent.pubkey, fee: 1 }, { url: 'http://127.0.0.1:1', pubkey: newSecpKey().pk, fee: 1 }] };
      const shares = await splitKeys(Array.from({ length: 8 }, () => randomBytes(16).toString('hex')), 2, 2);
      assert.equal((await entrustShares(agent.url, keyReleaseEvent(terms, nostrSk), shares[0]!, nostrSk)).status, 200);
      const w = await ViewerWallet.open(m.url);
      await w.topUp(40);
      const purse = await prepayAgent(w, terms, terms.agents[0]!, 8, 3600, Date.now() / 1000);
      for (let i = 0; i < 8; i++) assert.equal((await fetch(`${agent.url}/release/${pubkeyOf(nostrSk)}/${terms.contentId}/share/${i}`, { headers: { 'X-Cashu': payShare(purse, terms)! } })).status, 200, 'control: sold');
    };
    const old = await start(a);
    await sell(old, a);
    a.instead = DOWN; // (gone for good, with the agent's last fees not redeemed yet)
    await old.close();
    const agent = await start(b);
    clean.add(() => agent.close());
    await sell(agent, b);
    const why = await agent.flush().then(() => 'done', (e: Error) => e.message);
    t.diagnostic(`eight fees of 1 sat at the new mint: redeemed ${agent.stats.feesEarned} (${why})`);
    assert.ok(agent.stats.feesEarned >= 6, 'a few fees of the old mint that wait there still, and it never redeems another one');
  });
});
