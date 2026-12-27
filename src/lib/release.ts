/**
 * Threshold key release (T1): no single server holds a creator's keys.
 *
 * The creator splits each segment key into n shares with Shamir's scheme (the
 * audited `shamir-secret-sharing` library), any `threshold` of which rebuild
 * it, and gives share i of every segment to release agent i. A viewer buys a
 * share from `threshold` agents and combines them; the key is checked against
 * the signed manifest's plaintext hash as always. With n > threshold, any
 * n − threshold agents may be down, blocked or lying.
 *
 * Paying an agent without trusting it with the creator's money: the creator's
 * part of each share is ecash locked (NUT-11) to BOTH the creator's key and the
 * agent's (n_sigs 2). The agent checks the lock offline, adds its own
 * signature and keeps the proof for the creator, who adds the second signature
 * and redeems it. The agent cannot spend it alone, and since its key is in the
 * lock, the viewer cannot show the same proof to another agent. The agent's own
 * fee is a separate proof locked to the agent alone. Both carry a refund
 * locktime, so a viewer whose agent vanished gets unspent proofs back.
 *
 * Isomorphic: used by the agent (Node) and the player (browser).
 */
import { onlyEcash, withKeysFor } from './keysets.ts';
import { textAtMost } from './read-limit.ts';
import { split, combine } from 'shamir-secret-sharing';
import { P2PKBuilder, getEncodedToken, verifyMintSignatures, type Proof, type Wallet } from '@cashu/cashu-ts';
import { noEndSlashes } from './end-slashes.ts';
import { bytesToHex, hexToBytes } from './iso.ts';
import { lockUntil, newSecpKey, readLock, type LockingWallet } from './locked.ts';

export interface ReleaseAgentRef {
  /** Base URL of the agent's HTTP service. */
  url: string;
  /** The agent's secp256k1 key (compressed hex): co-signer of the creator's part, owner of its fee. */
  pubkey: string;
  /** Its fee per share, in `unit`. */
  fee: number;
  /** The mints whose ecash it takes for this video (without this: `mint` of the terms). */
  mints?: string[];
}

/** What a creator publishes (signed) for one video: who holds the shares and what each costs. */
export interface ReleaseTerms {
  contentId: string;
  threshold: number;
  /** Agent i holds share i of every segment key. */
  agents: ReleaseAgentRef[];
  /** The creator's part of each share, in `unit` (a key costs threshold × this, plus agents' fees). */
  sharePrice: number;
  /** The creator's secp256k1 key that, with the agent's, unlocks the creator's part. */
  creatorPubkey: string;
  /** The mint of every agent that names none (`mints` of its entry). */
  mint: string;
  unit: string;
}

/**
 * The same terms for a viewer whose ecash is of this mint: only the agents that take it. Undefined if they are too few
 * to release a key.
 */
export function termsAt(t: ReleaseTerms, mintUrl: string): ReleaseTerms | undefined {
  const mint = noEndSlashes(mintUrl);
  const agents = t.agents.filter((a) => (a.mints ?? [t.mint]).some((m) => noEndSlashes(m) === mint));
  return agents.length < t.threshold ? undefined : { ...t, mint: mintUrl, agents };
}

/** Split hex keys among `n` agents, any `threshold` of whom can rebuild each. Returns shares[agent][segment] (hex). */
export async function splitKeys(keys: string[], n: number, threshold: number): Promise<string[][]> {
  if (!(threshold >= 2 && threshold <= n && n <= 255)) throw new Error(`need 2 ≤ threshold ≤ n ≤ 255 (got ${threshold} of ${n})`);
  const out: string[][] = Array.from({ length: n }, () => []);
  for (const k of keys) (await split(hexToBytes(k), n, threshold)).forEach((s, i) => out[i]!.push(bytesToHex(s)));
  return out;
}

/** Rebuild a key from `threshold` (or more) shares. A wrong share gives a wrong key, caught by the manifest's hash. */
export async function combineShares(shares: string[]): Promise<Uint8Array> {
  return combine(shares.map((s) => hexToBytes(s)));
}

const mintsOk = (x: unknown) => x === undefined || (Array.isArray(x) && x.length > 0 && x.length <= 20 && x.every((m) => typeof m === 'string' && m.length <= 300 && URL.canParse(m)));

/** Check terms for sense before relying on them (the signature is checked by whoever fetched them). */
export function checkTerms(t: ReleaseTerms): string | undefined {
  if (!/^[0-9a-f]{32}$/.test(t.contentId)) return 'bad contentId';
  if (!Number.isInteger(t.threshold) || t.threshold < 2 || t.threshold > t.agents.length) return 'bad threshold';
  if (!Number.isInteger(t.sharePrice) || t.sharePrice < 1) return 'bad share price';
  if (!/^0[23][0-9a-f]{64}$/.test(t.creatorPubkey)) return 'bad creator key';
  if (new Set(t.agents.map((a) => a.pubkey)).size !== t.agents.length) return 'an agent is listed twice';
  for (const a of t.agents) if (!/^0[23][0-9a-f]{64}$/.test(a.pubkey) || !Number.isInteger(a.fee) || a.fee < 0 || !mintsOk(a.mints)) return 'bad agent entry';
  return undefined;
}

/** What one key costs through agents: the creator's part plus the `threshold` cheapest fees. */
export const releaseKeyPrice = (t: ReleaseTerms) =>
  t.threshold * t.sharePrice + [...t.agents].map((a) => a.fee).sort((a, b) => a - b).slice(0, t.threshold).reduce((s, f) => s + f, 0);

// ---- payment

/** Split an amount into power-of-two denominations (what mints issue). */
export const denominations = (amount: number) => {
  const out: number[] = [];
  for (let bit = 1; bit <= amount; bit *= 2) if (amount & bit) out.push(bit);
  return out.reverse();
};

/** Lock for the creator's part at one agent: both keys must sign; the viewer's refund key alone after `refundAfter`. */
export const creatorPartLock = (t: ReleaseTerms, agent: ReleaseAgentRef, refundPk: string, refundAfter: number) =>
  new P2PKBuilder().addLockPubkey([t.creatorPubkey, agent.pubkey]).requireLockSignatures(2).lockUntil(refundAfter).addRefundPubkey(refundPk).toOptions();

export const agentFeeLock = (agent: ReleaseAgentRef, refundPk: string, refundAfter: number) =>
  new P2PKBuilder().addLockPubkey(agent.pubkey).lockUntil(refundAfter).addRefundPubkey(refundPk).toOptions();

/** Proofs a viewer has locked for one agent, ready to hand over one share's worth at a time. */
export interface AgentPurse {
  agent: ReleaseAgentRef;
  creatorPart: Proof[];
  fee: Proof[];
  refundSk: string;
  refundAfter: number;
}

/**
 * The agent's clock (Unix seconds), from the `Date` header of its info page
 * (the same request from every viewer), or undefined if it cannot be read.
 * Asked twice at most, a second apart, each within `ms`: one request lost on
 * the way does not leave an honest agent out of the viewing, and one that
 * never answers holds the viewing up for 2 × `ms` + 1 s at most.
 */
export async function agentClock(agent: ReleaseAgentRef, f: typeof fetch = fetch, ms = 10_000): Promise<number | undefined> {
  for (let k = 0; k < 2; k++) {
    if (k) await new Promise((r) => setTimeout(r, 1_000));
    try {
      const res = await f(`${agent.url}/release/info`, { signal: AbortSignal.timeout(ms) });
      void res.body?.cancel();
      const t = Date.parse(res.headers.get('Date') ?? '') / 1000;
      if (Number.isFinite(t)) return t;
    } catch {
      /* asked again once */
    }
  }
  return undefined;
}

/**
 * Lock `count` shares' worth for an agent: two swaps (creator part, fee),
 * then no mint call per share. The refund locktime is `lockSeconds` from
 * `serverNow` (the agent's clock: agentClock), as locked proofs count from
 * the key server's; without it, this device's clock rounded up to the hour
 * (lockUntil). A rounded value is shared by every prepay in that hour, so a
 * device whose viewings fall in an hour no one else prepaid in was told
 * apart by it (test/linkability-paths.test.ts, "hour boundary").
 */
export async function prepayAgent(wallet: LockingWallet, t: ReleaseTerms, agent: ReleaseAgentRef, count: number, lockSeconds = 3600, serverNow?: number): Promise<AgentPurse> {
  const refund = newSecpKey();
  const refundAfter = lockUntil(lockSeconds, serverNow);
  const each = denominations(t.sharePrice);
  const creatorPart = await wallet.lockOut(count * t.sharePrice, creatorPartLock(t, agent, refund.pk, refundAfter), Array.from({ length: count }, () => each).flat());
  const fee = agent.fee > 0
    ? await wallet.lockOut(count * agent.fee, agentFeeLock(agent, refund.pk, refundAfter), Array.from({ length: count }, () => denominations(agent.fee)).flat())
    : [];
  return { agent, creatorPart, fee, refundSk: refund.sk, refundAfter };
}

/** Take exactly `amount` from proofs (they were minted as whole copies of `denominations(amount)`). */
function take(proofs: Proof[], amount: number): Proof[] | undefined {
  const out: Proof[] = [];
  for (const d of denominations(amount)) {
    const i = proofs.findIndex((p) => p.amount.toNumber() === d);
    if (i < 0) {
      proofs.push(...out);
      return undefined;
    }
    out.push(...proofs.splice(i, 1));
  }
  return out;
}

/**
 * One share's payment as a cashuB token, or undefined if the purse is
 * empty. DLEQ proofs are kept: the agent accepts them offline only because
 * of them (checkSharePayment). They tie the token to the swap that prepaid
 * the purse, which is this viewing's own (one purse per KeySession): no link
 * across viewings (test/linkability-paths.test.ts, "release agents").
 */
export function payShare(purse: AgentPurse, t: ReleaseTerms): string | undefined {
  const part = take(purse.creatorPart, t.sharePrice);
  if (!part) return undefined;
  const fee = purse.agent.fee > 0 ? take(purse.fee, purse.agent.fee) : [];
  if (!fee) {
    purse.creatorPart.push(...part);
    return undefined;
  }
  return getEncodedToken({ mint: t.mint, unit: t.unit, proofs: [...part, ...fee] });
}

/** Shares left in a purse. */
export const sharesLeft = (purse: AgentPurse, t: ReleaseTerms) =>
  Math.min(Math.floor(purse.creatorPart.reduce((s, p) => s + p.amount.toNumber(), 0) / t.sharePrice), purse.agent.fee > 0 ? Math.floor(purse.fee.reduce((s, p) => s + p.amount.toNumber(), 0) / purse.agent.fee) : Infinity);

export type ShareCheck = { ok: true; creatorPart: Proof[]; fee: Proof[] } | { ok: false; reason: string };

/**
 * The agent's offline check of one share's payment: proofs the mint really
 * signed (DLEQ), never seen before, the creator's part locked to exactly the
 * creator and this agent (2 of 2), the fee locked to this agent alone, each
 * with a refund locktime far enough ahead. Records accepted secrets in `seen`.
 */
export async function checkSharePayment(
  wallet: Wallet,
  proofs: Proof[],
  o: { terms: ReleaseTerms; agentPubkey: string; fee: number; minLockSeconds: number; seen: { has(s: string): boolean; add(s: string): unknown } },
): Promise<ShareCheck> {
  const now = Math.floor(Date.now() / 1000);
  const creatorPart: Proof[] = [];
  const fee: Proof[] = [];
  const inThis = new Set<string>();
  onlyEcash(proofs);
  for (const p of proofs) {
    if (o.seen.has(p.secret) || inThis.has(p.secret)) return { ok: false, reason: 'proof already presented' };
    inThis.add(p.secret);
    const lock = readLock(p.secret);
    if (typeof lock === 'string') return { ok: false, reason: lock };
    if (!(lock.locktime >= now + o.minLockSeconds)) return { ok: false, reason: 'refund locktime missing or too soon' };
    if (lock.data === o.terms.creatorPubkey && lock.others.length === 1 && lock.others[0] === o.agentPubkey) creatorPart.push(p);
    else if (lock.data === o.agentPubkey && lock.others.length === 0) fee.push(p);
    else return { ok: false, reason: 'locked to the wrong keys' };
  }
  const sum = (ps: Proof[]) => ps.reduce((s, p) => s + p.amount.toNumber(), 0);
  if (sum(creatorPart) < o.terms.sharePrice) return { ok: false, reason: `the creator's part must be ${o.terms.sharePrice} ${o.terms.unit}, locked to the creator and this agent` };
  if (sum(fee) < o.fee) return { ok: false, reason: `this agent's fee is ${o.fee} ${o.terms.unit}` };
  await withKeysFor(wallet, proofs);
  const { invalid } = await verifyMintSignatures(proofs, (id) => wallet.getKeyset(id), { require: true });
  if (invalid.length) return { ok: false, reason: 'missing or invalid DLEQ (not signed by the mint)' };
  // Again, now that nothing is waited for before it is on record: the same proof may have been shown meanwhile.
  if (proofs.some((p) => o.seen.has(p.secret))) return { ok: false, reason: 'proof already presented' };
  for (const p of proofs) o.seen.add(p.secret);
  return { ok: true, creatorPart, fee };
}

// ---- the viewer's side

/** All ways to choose k of the items (small n only). */
function* subsets<T>(xs: T[], k: number, start = 0, acc: T[] = []): Generator<T[]> {
  if (acc.length === k) return yield acc.slice();
  for (let i = start; i < xs.length; i++) {
    acc.push(xs[i]!);
    yield* subsets(xs, k, i + 1, acc);
    acc.pop();
  }
}

export interface ReleaseBuyer {
  terms: ReleaseTerms;
  /** The creator's Nostr pubkey (the author of the video and of the terms). */
  author: string;
  /** A purse for an agent with room for at least one more share (prepaying a batch when empty), or undefined if it cannot be prepaid (it does not answer). */
  purseFor: (agent: ReleaseAgentRef) => Promise<AgentPurse | undefined>;
  /** Agents that failed (down, refused, or sent a share that did not fit), skipped from then on. */
  bad: Set<string>;
  fetch?: typeof fetch;
}

/**
 * Buy one segment key through release agents: shares from `threshold` agents,
 * combined and checked with `verify` (the manifest's plaintext hash). If the
 * key is wrong, buy one more share and try every `threshold`-subset, so one
 * lying agent costs one extra share, not the key. Returns the key and what
 * was paid, or throws when too few honest agents answer.
 */
export async function buyKeyFromAgents(b: ReleaseBuyer, index: number, verify: (key: Uint8Array) => Promise<boolean>): Promise<{ key: Uint8Array; paid: number; shares: number }> {
  const f = b.fetch ?? fetch;
  const t = b.terms;
  const order = t.agents.filter((a) => !b.bad.has(a.pubkey)).sort((x, y) => x.fee - y.fee || Math.random() - 0.5);
  const got: { agent: ReleaseAgentRef; share: string }[] = [];
  let paid = 0;
  for (const agent of order) {
    const purse = await b.purseFor(agent);
    if (!purse) {
      b.bad.add(agent.pubkey); // down: nothing prepaid for it
      continue;
    }
    const token = payShare(purse, t);
    if (!token) throw new Error('could not prepay an agent');
    let share: string | undefined;
    try {
      const res = await f(`${agent.url}/release/${b.author}/${t.contentId}/share/${index}`, { headers: { 'X-Cashu': token } });
      if (res.ok) share = (await textAtMost(res, 4096)).trim();
      else b.bad.add(agent.pubkey);
    } catch {
      b.bad.add(agent.pubkey);
    }
    // A refused or unanswered payment can still be taken back after the locktime (the refund key is in the purse).
    if (!share) continue;
    paid += t.sharePrice + agent.fee;
    got.push({ agent, share });
    if (got.length < t.threshold) continue;
    for (const s of subsets(got, t.threshold)) {
      const key = await combineShares(s.map((x) => x.share)).catch(() => undefined);
      if (key && (await verify(key))) {
        // Shares outside a working subset (if any) came from an agent that lied.
        for (const x of got) if (!s.includes(x)) b.bad.add(x.agent.pubkey);
        return { key, paid, shares: got.length };
      }
    }
  }
  throw new Error(`fewer than ${t.threshold} release agents gave a share that fits (${got.length} answered)`);
}
