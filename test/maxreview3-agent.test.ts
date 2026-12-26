/**
 * Review of e40dd47 (MAXREVIEW3.md): what a creator's key server collects from release agents (src/lib/keyserver.ts, src/lib/mint-purse.ts).
 * Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Wallet, deserializeProofs } from '@cashu/cashu-ts';
import { authHeader } from '../src/lib/http-auth.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { payShare, prepayAgent, splitKeys, type ReleaseTerms } from '../src/lib/release.ts';
import { keyReleaseEvent, pubkeyOf } from '../src/tube/nostr.ts';
import { entrustShares, startReleaseAgent } from '../src/tube/release-agent.ts';
import { Cleanup, MINT, newSk, noMint, wallet } from './reviewret-lib.ts';
import { FROM_A_PROXY, dirFor, front, keyServer, type Answer } from './maxreview3-lib.ts';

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
  /** What the agent holds for the creator now, as the creator's key server is told. */
  const held = async () => {
    const at = `${agent.url}/release/owed/${lock.pk}`;
    return deserializeProofs(((await (await fetch(at, { headers: { Authorization: authHeader('GET', at, lock.sk) } })).json()) as { proofs: string[] }).proofs);
  };
  return { mint, ks, log, lock, held };
}

describe('what a release agent holds for a creator', { skip: noMint, timeout: 120_000 }, () => {
  for (const [what, answer] of [['a proxy in front of the mint said 403', [403, FROM_A_PROXY]], ['the mint’s database was busy (Nutshell: 400 and code 0)', [400, '{"detail":"failed to acquire database lock","code":0}']]] as [string, Answer][])
    it(`comes in one round later when ${what} during one round`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const s = await agentScene(clean, 12);
      s.mint.instead = () => answer;
      await s.ks.collectRelease();
      s.mint.instead = undefined;
      for (let i = 0; i < 3; i++) await s.ks.collectRelease();
      t.diagnostic(`12 payments of 1 sat; one round with ${answer[0]}, then three with a mint that works: ${s.ks.purse()} sat; ${s.log.filter((x) => /error/.test(x)).at(-1)}`);
      assert.ok(s.ks.purse() >= 8, 'all of them are put off for a day (and are left out until the next start after it); their locks run out within the hour, and then the buyers can take them back');
    });

  it('comes in whole when two of the payments were spent before', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await agentScene(clean, 40);
    const all = await s.held();
    // (A key server that ended between the swap and its note of it, say.)
    const w = new Wallet(MINT, { unit: 'sat' });
    await w.loadMint();
    await w.receive({ mint: MINT, unit: 'sat', proofs: [all[0]!, all[20]!] }, { privkey: s.lock.sk });
    for (let i = 0; i < 3; i++) await s.ks.collectRelease();
    const left = (await w.checkProofsStates(all)).filter((x) => x.state === 'UNSPENT').length;
    t.diagnostic(`40 payments of 1 sat, two of them spent before; after three rounds ${left} good ones are not redeemed; ${s.log.filter((x) => /refused/.test(x)).at(-1) ?? 'none was put off'}`);
    assert.equal(left, 0, 'one that halving leaves by itself is worth no more than the mint’s fee: a swap without outputs, which the mint refuses (400, code 0), and it is put off like a bad one');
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
