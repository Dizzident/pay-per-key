/**
 * Adversarial review of 5938476..HEAD (MAXREVIEW.md): what release agents hold for creators (src/tube/release-agent.ts,
 * changed by 97a8d5c). Each test says what should hold. Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newSecpKey } from '../src/lib/locked.ts';
import { buyKeyFromAgents, prepayAgent, splitKeys, type AgentPurse, type ReleaseBuyer, type ReleaseTerms } from '../src/lib/release.ts';
import { KIND, RelayPool, keyReleaseEvent, pubkeyOf } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { entrustShares, startReleaseAgent } from '../src/tube/release-agent.ts';
import { Cleanup, MINT, newSk, noMint, wallet } from './reviewret-lib.ts';

describe('the shares of a video’s keys at release agents', { skip: noMint, timeout: 60_000 }, () => {
  it('can be replaced by their creator only', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const root = await mkdtemp(join(tmpdir(), 'ppk-maxrelease-'));
    clean.add(() => rm(root, { recursive: true, force: true }));
    const relay = await startRelay({ name: 'R' });
    clean.add(() => relay.close());
    const pool = new RelayPool([relay.url]);
    clean.add(() => pool.close());
    const agents = await Promise.all([0, 1, 2].map((i) => startReleaseAgent({ name: `A${i}`, dir: join(root, `a${i}`), mintUrl: MINT, sk: newSecpKey().sk, fee: 1, flushMs: 3_600_000, ohttp: false })));
    for (const a of agents) clean.add(() => a.close());

    // The creator entrusts its keys, as src/tube/publish.ts does: the terms, signed, to each agent with its shares, and to the relays.
    const nostrSk = newSk();
    const author = pubkeyOf(nostrSk);
    const keys = Array.from({ length: 4 }, () => randomBytes(16).toString('hex'));
    const terms: ReleaseTerms = { contentId: randomBytes(16).toString('hex'), threshold: 2, sharePrice: 2, creatorPubkey: newSecpKey().pk, mint: MINT, unit: 'sat', agents: agents.map((a) => ({ url: a.url, pubkey: a.pubkey, fee: 1 })) };
    const shares = await splitKeys(keys, 3, 2);
    const ev = keyReleaseEvent(terms, nostrSk);
    const at = (a: { url: string }) => `${a.url}/release/${author}/${terms.contentId}`;
    for (const [i, a] of agents.entries()) assert.equal((await entrustShares(a.url, ev, shares[i]!, nostrSk)).status, 200);
    await pool.publish(ev);

    const w = await wallet(120);
    const purses = new Map<string, AgentPurse>();
    const buyer: ReleaseBuyer = { terms, author, bad: new Set(), purseFor: async (a) => purses.get(a.pubkey) ?? (purses.set(a.pubkey, await prepayAgent(w, terms, a, 4)), purses.get(a.pubkey)) };
    const buy = (i: number) => buyKeyFromAgents(buyer, i, async (k) => Buffer.from(k).toString('hex') === keys[i]).then((x) => `key ${i} for ${x.paid} sat`, (e: Error) => e.message);
    assert.match(await buy(0), /^key 0/, 'control: any two agents release a key');

    // A stranger reads the terms from the relay, as every viewer does, and sends them to each agent with shares of its own making.
    const seen = (await pool.query([{ kinds: [KIND.keyRelease], authors: [author] }])).events[0]!;
    const got = await Promise.all(agents.map((a, i) => fetch(at(a), { method: 'PUT', body: JSON.stringify({ terms: seen, shares: shares[i]!.map((s) => randomBytes(s.length / 2).toString('hex')) }) }).then((r) => r.status)));
    buyer.bad.clear();
    const after = await buy(1);
    t.diagnostic(`the stranger's shares: ${got.join(', ')}; then a viewer buys: ${after}`);
    assert.match(after, /^key 1/, 'KEY_RELEASE.md: "nobody else can replace them". Three free requests, and no viewer can get a key of this video from its agents again');
  });
});
