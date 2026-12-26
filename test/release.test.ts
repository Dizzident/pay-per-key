import { authHeader } from '../src/lib/http-auth.ts';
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
import { readFile } from 'node:fs/promises';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent } from '../src/lib/packager.ts';
import { startSeeder as startFiles } from '../src/lib/seeder.ts';
import { KeySession } from '../src/web/session.ts';
import { entrustShares, collectFromAgents, startReleaseAgent } from '../src/tube/release-agent.ts';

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
    const r = await entrustShares(a.url, ev, shares[i]!, bytesToHex(nostrSk));
    assert.equal(r.status, 200, await r.text());
  }
  const impostor = keyReleaseEvent(terms, bytesToHex(generateSecretKey()));
  assert.equal((await fetch(`${agents[1]!.url}/release/${author}/${terms.contentId}`, { method: 'PUT', body: JSON.stringify({ terms: impostor, shares: shares[1] }), headers: { Authorization: authHeader('PUT', `${agents[1]!.url}/release/${author}/${terms.contentId}`, bytesToHex(generateSecretKey())) } })).status, 401, 'nobody else can replace a creator’s shares');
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
  // One request dropped on the way (a relay's hiccup): asked again once, so an honest agent is not left out of the viewing for it.
  let drops = 1;
  const flaky: typeof fetch = (u, i) => (drops-- > 0 ? Promise.reject(new TypeError('fetch failed')) : fetch(u, i));
  const again = await agentClock(a1, flaky);
  assert.ok(again !== undefined && Math.abs(again - Date.now() / 1000) < 5, `one request dropped: the second one's time (${again})`);
  // An agent that never answers holds the purse no longer than the time limit (twice: two tries).
  const hang: typeof fetch = (_u, i) => new Promise((_, reject) => i?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
  const t0 = Date.now();
  assert.equal(await Promise.race([agentClock(a1, hang, 300), new Promise((r) => setTimeout(() => r('still waiting'), 5_000))]), undefined, 'an agent that never answers: no time, within the limit');
  assert.ok(Date.now() - t0 < 5_000);

  const owed = (url: string, sk = creatorLock.sk) => fetch(`${url}/release/owed/${creatorLock.pk}`, { headers: { Authorization: authHeader('GET', `${url}/release/owed/${creatorLock.pk}`, sk) } });
  // ---- what it sold is the creator's to see, and nobody else's.
  assert.equal((await fetch(`${agents[1]!.url}/release/owed/${creatorLock.pk}`)).status, 401);
  assert.equal((await owed(agents[1]!.url, newSecpKey().sk)).status, 401);

  // ---- an agent cannot spend what it holds for the creator.
  const owedRows = ((await (await owed(agents[1]!.url)).json()) as { proofs: string[] }).proofs;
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
  assert.equal(((await (await owed(agents[1]!.url)).json()) as { proofs: string[] }).proofs.length, 0, 'collected proofs are forgotten');
  assert.ok(agents[1]!.purse() + agents[2]!.purse() >= 6, 'the honest agents redeemed their fees');
});

test('release agents: an agent that does not answer (its clock cannot be read) is not prepaid, and the key comes from the others (review-dec2 5)', async (t) => {
  const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
  if (!up) return t.skip(`no mint at ${MINT}`);
  const root = await mkdtemp(join(tmpdir(), 'ppk-release-down-'));
  // Two agents up (fee 1), one down (fee 0, so it is tried first); 2 of 3.
  const agents = await Promise.all([1, 2].map((i) => startReleaseAgent({ name: `agent ${i}`, dir: join(root, `a${i}`), mintUrl: MINT, sk: newSecpKey().sk, fee: 1, flushMs: 3_600_000 })));
  const files = await startFiles({ roots: { '/content': join(root, 'public') } });
  t.after(async () => {
    for (const a of agents) await a.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
  });
  const down = { url: 'http://127.0.0.1:1', pubkey: newSecpKey().pk, fee: 0 };
  const v = await packageContent({ generateSeconds: 8, segmentSeconds: 4, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'down agent' });
  const nostrSk = generateSecretKey();
  const author = getPublicKey(nostrSk);
  const terms: ReleaseTerms = { contentId: v.contentId, threshold: 2, sharePrice: 1, creatorPubkey: newSecpKey().pk, mint: MINT, unit: 'sat', agents: [down, ...agents.map((a) => ({ url: a.url, pubkey: a.pubkey, fee: 1 }))] };
  const shares = await splitKeys((JSON.parse(await readFile(join(v.privateDir, 'keys.json'), 'utf8')) as { keys: string[] }).keys, 3, 2);
  const ev = keyReleaseEvent(terms, bytesToHex(nostrSk));
  for (const [i, a] of agents.entries()) assert.equal((await entrustShares(a.url, ev, shares[i + 1]!, bytesToHex(nostrSk))).status, 200);
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(40);
  const start = wallet.balance;
  const prepaid: number[] = [];
  const s = new KeySession(v.signed.manifest, `${files.url}/content/${v.contentId}/manifest.json`, wallet, {
    budget: 100, mode: 'online', release: { terms, author, prefer: true }, onEvent: (e) => void (e.type === 'prepaid' && prepaid.push(e.amount)),
  });
  await s.buyKey(0);
  assert.equal(s.keys.size, 1, 'the key, from the two agents that are up');
  assert.equal(prepaid.length, 2, `prepaid only the agents that answered (${prepaid.join(', ')} sat)`);
  const gone = start - wallet.balance;
  assert.ok(gone <= prepaid.reduce((a, b) => a + b, 0) + 4, `wallet down ${gone} sat: the two purses (${prepaid.join(' + ')}) and the swaps' fees, nothing locked to the agent that is down`);
});
