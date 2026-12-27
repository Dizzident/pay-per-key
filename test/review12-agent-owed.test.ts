/**
 * Review 12 (REVIEW12.md): what release agents sold for a creator whose key server is away for longer than the
 * payments' refund locktime (an hour, in the player). Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Wallet, deserializeProofs } from '@cashu/cashu-ts';
import { authHeader } from '../src/lib/http-auth.ts';
import { lockExpiry, newSecpKey } from '../src/lib/locked.ts';
import { payShare, prepayAgent, splitKeys, type ReleaseTerms } from '../src/lib/release.ts';
import { keyReleaseEvent, pubkeyOf } from '../src/tube/nostr.ts';
import { entrustShares, startReleaseAgent } from '../src/tube/release-agent.ts';
import { Cleanup, MINT, newSk, noMint, sleep, wallet } from './reviewret-lib.ts';
import { dirFor, keyServer } from './maxreview3-lib.ts';

describe('what a release agent sold while the creator’s key server was away', { skip: noMint, timeout: 120_000 }, () => {
  it('is paid out to the creator when it is back after the refund locktime, as long as no viewer took it back', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const agent = await startReleaseAgent({ name: 'A', dir: await dirFor(clean), mintUrl: MINT, sk: newSecpKey().sk, fee: 1, flushMs: 3_600_000, ohttp: false, minLockSeconds: 1 });
    clean.add(() => agent.close());
    const [nostrSk, lock] = [newSk(), newSecpKey()];
    const terms: ReleaseTerms = { contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 1, creatorPubkey: lock.pk, mint: MINT, unit: 'sat', agents: [{ url: agent.url, pubkey: agent.pubkey, fee: 1 }, { url: 'http://127.0.0.1:1', pubkey: newSecpKey().pk, fee: 1 }] };
    const shares = await splitKeys(Array.from({ length: 24 }, () => randomBytes(16).toString('hex')), 2, 2);
    assert.equal((await entrustShares(agent.url, keyReleaseEvent(terms, nostrSk), shares[0]!, nostrSk)).status, 200);
    // (Locks of a quarter of a minute in place of the player's hour.)
    const purse = await prepayAgent(await wallet(120), terms, terms.agents[0]!, 24, 15, Date.now() / 1000);
    for (let i = 0; i < 24; i++) assert.equal((await fetch(`${agent.url}/release/${pubkeyOf(nostrSk)}/${terms.contentId}/share/${i}`, { headers: { 'X-Cashu': payShare(purse, terms)! } })).status, 200, 'control: sold');
    const at = `${agent.url}/release/owed/${lock.pk}`;
    const owed = async () => deserializeProofs(((await (await fetch(at, { headers: { Authorization: authHeader('GET', at, lock.sk) } })).json()) as { proofs: string[] }).proofs);
    const all = await owed();
    assert.equal(all.length, 24, 'control: held for the creator');

    await sleep(Math.max(0, lockExpiry(all[0]!.secret) * 1000 - Date.now()) + 2_000);
    // The viewers have not taken it back (the player keeps no purse past its page), and the mint pays the creator as before.
    const w = new Wallet(MINT, { unit: 'sat' });
    await w.loadMint();
    const early = await w.receive({ mint: MINT, unit: 'sat', proofs: all.slice(0, 12) }, { privkey: lock.sk });
    assert.ok(early.reduce((x, p) => x + p.amount.toNumber(), 0) >= 10, 'control: after the locktime the mint still takes the two signatures');

    await agent.flush(); // (what its timer does once a minute)
    const kept = (await owed()).length;
    const { ks } = await keyServer(clean, MINT, 1, { sk: lock.sk, agents: [agent.url] });
    await ks.collectRelease();
    t.diagnostic(`24 payments of 1 sat; 12 redeemed by hand after the locktime (the control); of the other 12 the agent still had ${kept}, and the key server collected ${ks.purse()} sat`);
    assert.ok(ks.purse() >= 10, 'the agent throws away what it holds for the creator the moment the locktime is over, though it is unspent');
  });
});
