import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Wallet } from '@cashu/cashu-ts';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { agentClock, buyKeyFromAgents, combineShares, payShare, prepayAgent, releaseKeyPrice, splitKeys, type AgentPurse, type ReleaseBuyer, type ReleaseTerms } from '../src/lib/release.ts';
import { keyReleaseEvent } from '../src/tube/nostr.ts';
import { collectFromAgents, startReleaseAgent } from '../src/tube/release-agent.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';

test('shares: any threshold rebuild the key, fewer do not', async () => {
  const keys = [bytesToHex(randomBytes(16)), bytesToHex(randomBytes(16))];
  const shares = await splitKeys(keys, 4, 3);
  assert.equal(shares.length, 4);
  for (const pick of [[0, 1, 2], [1, 2, 3], [0, 2, 3]]) assert.equal(bytesToHex(await combineShares(pick.map((i) => shares[i]![1]!))), keys[1]);
  assert.notEqual(bytesToHex(await combineShares([shares[0]![1]!, shares[1]![1]!])), keys[1], 'two of a 3-of-4 split reveal nothing');
});

test('release agents: a key from 2 of 3 agents, none of which can keep the creator’s money', async (t) => {
  const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
  if (!up) return t.skip(`no mint at ${MINT}`);
  const root = await mkdtemp(join(tmpdir(), 'ppk-release-'));
  const keys = Array.from({ length: 4 }, () => bytesToHex(randomBytes(16)));
  const agentSks = [0, 1, 2].map(() => newSecpKey().sk);
  const agents = await Promise.all(
    [0, 1, 2].map((i) =>
      startReleaseAgent({ name: `agent ${i}`, dir: join(root, `a${i}`), mintUrl: MINT, sk: agentSks[i]!, fee: i === 0 ? 0 : 1, flushMs: 3_600_000, cheat: i === 0 }),
    ),
  );
  t.after(async () => {
    for (const a of agents) await a.close();
    await rm(root, { recursive: true, force: true });
  });

  // ---- the creator splits its keys and hands each agent its share.
  const nostrSk = generateSecretKey();
  const author = getPublicKey(nostrSk);
  const creatorLock = newSecpKey();
  const terms: ReleaseTerms = {
    contentId: bytesToHex(randomBytes(16)), threshold: 2, sharePrice: 2, creatorPubkey: creatorLock.pk, mint: MINT, unit: 'sat',
    agents: agents.map((a, i) => ({ url: a.url, pubkey: a.pubkey, fee: i === 0 ? 0 : 1 })),
  };
  const ev = keyReleaseEvent(terms, bytesToHex(nostrSk));
  const shares = await splitKeys(keys, 3, 2);
  for (const [i, a] of agents.entries()) {
    const r = await fetch(`${a.url}/release/${author}/${terms.contentId}`, { method: 'PUT', body: JSON.stringify({ terms: ev, shares: shares[i] }) });
    assert.equal(r.status, 200, await r.text());
  }
  const impostor = keyReleaseEvent(terms, bytesToHex(generateSecretKey()));
  assert.equal((await fetch(`${agents[1]!.url}/release/${author}/${terms.contentId}`, { method: 'PUT', body: JSON.stringify({ terms: impostor, shares: shares[1] }) })).status, 400, 'nobody else can replace a creator’s shares');
  assert.equal(releaseKeyPrice(terms), 5, '2 × 2 for the creator, plus the two cheapest fees (0 and 1)');

  // ---- a viewer buys keys. Agent 0 is cheapest and lies: it costs one extra share, once.
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(200);
  const purses = new Map<string, AgentPurse>();
  const buyer: ReleaseBuyer = {
    terms, author, bad: new Set(),
    purseFor: async (agent) => {
      let p = purses.get(agent.pubkey);
      if (!p || !p.creatorPart.length) purses.set(agent.pubkey, (p = await prepayAgent(wallet, terms, agent, 4)));
      return p;
    },
  };
  const isKey = (i: number) => async (k: Uint8Array) => bytesToHex(k) === keys[i];
  const first = await buyKeyFromAgents(buyer, 0, isKey(0));
  assert.equal(bytesToHex(first.key), keys[0]);
  assert.equal(first.shares, 3, 'the lying agent’s share did not fit; a third was bought');
  assert.ok(buyer.bad.has(agents[0]!.pubkey), 'and the liar is skipped from then on');
  for (const i of [1, 2, 3]) {
    const k = await buyKeyFromAgents(buyer, i, isKey(i));
    assert.equal(bytesToHex(k.key), keys[i]);
    assert.equal(k.paid, 2 * 2 + 2 * 1, 'two shares at 2 + 1 fee each');
  }

  // ---- what agents refuse.
  const a1 = terms.agents[1]!;
  const p1 = await prepayAgent(wallet, terms, a1, 2);
  const token = payShare(p1, terms)!;
  const at = (i: number, tok: string) => fetch(`${agents[i]!.url}/release/${author}/${terms.contentId}/share/0`, { headers: { 'X-Cashu': tok } });
  assert.match(await (await at(2, token)).text(), /wrong keys/, 'proofs locked for agent 1 are no good at agent 2 (no paying two agents with one proof)');
  assert.equal((await at(1, token)).status, 200);
  assert.match(await (await at(1, token)).text(), /already presented/);
  const challenge = await fetch(`${agents[1]!.url}/release/${author}/${terms.contentId}/share/0`);
  assert.equal(challenge.status, 402);

  // ---- the refund locktime counts from the agent's clock (its Date header), not this device's rounded to the hour.
  const clock = await agentClock(a1);
  assert.ok(clock !== undefined && Math.abs(clock - Date.now() / 1000) < 5, `the agent's clock, from its Date header: ${clock}`);
  const p2 = await prepayAgent(wallet, terms, a1, 1, 3600, clock);
  assert.equal(p2.refundAfter, Math.floor(clock!) + 3600, 'an hour from the agent\'s time, to the second');
  assert.equal(await agentClock({ ...a1, url: 'http://127.0.0.1:1' }), undefined, 'an agent that does not answer: no time (the purse then rounds up to the hour)');

  // ---- an agent cannot spend what it holds for the creator.
  const owedRows = ((await (await fetch(`${agents[1]!.url}/release/owed/${creatorLock.pk}`)).json()) as { proofs: string[] }).proofs;
  assert.ok(owedRows.length >= 4);
  const thief = new Wallet(MINT, { unit: 'sat' });
  await thief.loadMint();
  const { deserializeProofs } = await import('@cashu/cashu-ts');
  await assert.rejects(
    thief.receive({ mint: MINT, unit: 'sat', proofs: deserializeProofs(owedRows) }, { privkey: agentSks[1]! }),
    (e: Error) => (console.log(`    (the mint to agent 1 spending alone: ${e.message})`), true),
    'the agent’s signature alone does not unlock the creator’s part',
  );

  // ---- the creator collects from every agent (even the liar holds real payments) and redeems with its own signature.
  const creatorWallet = new Wallet(MINT, { unit: 'sat' });
  await creatorWallet.loadMint();
  const got = await collectFromAgents(creatorWallet, terms, creatorLock.sk);
  console.log(`    (creator collected ${got.amount} sat; agents' fees ${agents.map((a) => a.purse()).join(', ')} before flushing)`);
  // 9 shares sold through buyKeyFromAgents + 1 by hand, 2 sat each; the mint takes its input fees.
  assert.ok(got.amount >= 16 && got.amount <= 20, `creator collected ${got.amount} sat`);
  for (const a of agents) await a.flush();
  assert.equal(((await (await fetch(`${agents[1]!.url}/release/owed/${creatorLock.pk}`)).json()) as { proofs: string[] }).proofs.length, 0, 'collected proofs are forgotten');
  assert.ok(agents[1]!.purse() + agents[2]!.purse() >= 6, 'the honest agents redeemed their fees');
});
