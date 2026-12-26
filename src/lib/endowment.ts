/**
 * Backup endowments (GAPS D10): pay storage hosts after the creator is gone,
 * from standard Cashu parts (NUT-11 P2PK with locktime and refund, SIG_ALL),
 * with no single custodian of the money.
 *
 * For each host and each period p the creator locks a payment, once, up front:
 *
 *   main path:   any `threshold` of the `auditors` keys      (n_sigs = k)
 *   locktime:    end of period p + grace
 *   refund path: the host's key alone, after the locktime   (n_sigs_refund = 1)
 *   sigflag:     SIG_ALL (signatures commit to the outputs)
 *
 * - The host holds its locked proofs from the start but cannot spend them
 *   early. After the locktime it claims each one with its own key: **the host
 *   is paid by default, even if every auditor has disappeared.**
 * - Before the locktime, a quorum of auditors can co-sign a swap that moves a
 *   period's payment elsewhere: to the host that replaced a failed one. Each
 *   auditor checks the host itself before signing, and checks the proposed
 *   outputs (their secrets and blinding factors are in the proposal, so it
 *   recomputes every B_ and reads every lock). SIG_ALL binds the signatures to
 *   exactly those outputs, so whoever collects them cannot send the money
 *   anywhere else.
 *
 * Verified on Nutshell 0.22.1 (test/endowment.test.ts, and its
 * cashu/mint/conditions.py):
 * - the main path stays open after the locktime: the refund key is added, not
 *   swapped in. Between the locktime and the host's claim, a quorum can still
 *   move the money. Honest auditors refuse to sign once the locktime is near
 *   (`checkRedirect`), and the host claims promptly.
 * - n_sigs applies to the main path only; the refund path needs
 *   n_sigs_refund signatures (default 1) from the refund keys.
 * - a lock past its locktime with no refund key can be spent by anyone, so
 *   every lock here has one.
 * - SIG_INPUTS signs only the secret: a signature works with any outputs. With
 *   it, whoever gathered k signatures could take the money. Hence SIG_ALL,
 *   under which all inputs of one swap must carry the same lock: one swap per
 *   slot (host × period).
 *
 * A host's payment also names the piece it is for, in its lock (review of the
 * max review's fixes): whoever knows the payments could else hand them in for
 * a piece of their own. As a hash over the endowment's id too, which the mint
 * does not know, so it does not learn which piece.
 *
 * Isomorphic apart from the wallet it is given.
 */
import {
  OutputData,
  P2PKBuilder,
  SigAll,
  blindMessage,
  deserializeProofs,
  parseP2PKSecret,
  serializeProofs,
  verifyMintSignatures,
  type HasKeysetKeys,
  type P2PKOptions,
  type Proof,
  type SerializedOutputData,
  type Wallet,
} from '@cashu/cashu-ts';
import * as nip44 from 'nostr-tools/nip44';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from './iso.ts';
import { keysetRefused, knowKeysets, mintIsAway } from './keysets.ts';
import { checkedProof, expectSignatures } from './spilman/channel.ts';
import { restoreOwnOutputs, swapSaved } from './spilman/settle.ts';

/** The fixed terms of one endowment, published by the creator and given to every host and auditor. */
export interface EndowmentTerms {
  /** Names the endowment: the hash of everything below (`termsId`), so nobody can put other terms, or another creator's key, under it. */
  id: string;
  /** A key made for this endowment alone (x-only hex): it signs the record auditors go by. */
  creator: string;
  mint: string;
  unit: string;
  /** Auditors' secp256k1 keys (compressed hex): the main path of every lock. */
  auditors: string[];
  /** Signatures of distinct auditors needed to move a payment (n_sigs). */
  threshold: number;
  /** Unix seconds: period 0 starts here. */
  start: number;
  periodSec: number;
  periods: number;
  /** After a period ends, this long for a last check (and a redirect) before the payee may claim. */
  graceSec: number;
}

/** One period's payment to one payee (a host for a piece, or an auditor's fee). */
export interface Slot {
  period: number;
  payee: string;
  role: 'host' | 'auditor';
  piece?: number;
  /** sha256 of the piece a host is paid for. */
  sha?: string;
  proofs: Proof[];
}

export interface SlotSpec {
  period: number;
  payee: string;
  role: 'host' | 'auditor';
  piece?: number;
  /** sha256 of that piece (a host takes no payment that does not name it). */
  sha?: string;
  /** Gross amount locked (the payee nets this less the mint's input fee when it claims). */
  amount: number;
}

const KEY = /^0[23][0-9a-f]{64}$/;

export const termsId = (t: Omit<EndowmentTerms, 'id'>): string =>
  bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(['ppk-endowment-v1', t.creator, t.mint, t.unit, t.auditors, t.threshold, t.start, t.periodSec, t.periods, t.graceSec]))));

export function checkTerms(t: EndowmentTerms): string | undefined {
  if (!t.id || typeof t.id !== 'string') return 'missing id';
  if (!/^[0-9a-f]{64}$/.test(t.creator)) return 'bad creator key';
  if (!t.auditors.length || t.auditors.some((a) => !KEY.test(a))) return 'bad auditor key';
  if (new Set(t.auditors.map((a) => a.slice(2))).size !== t.auditors.length) return 'an auditor is listed twice';
  if (!Number.isInteger(t.threshold) || t.threshold < 1 || t.threshold > t.auditors.length) return 'bad threshold';
  if (!Number.isInteger(t.periods) || t.periods < 1) return 'bad period count';
  if (!(t.periodSec > 0 && t.graceSec >= 0 && t.start > 0)) return 'bad times';
  if (t.id !== termsId(t)) return 'the id does not match the terms';
  return undefined;
}

/** When period p's payment becomes the payee's: the end of the period plus the grace time. */
export const slotLocktime = (t: EndowmentTerms, period: number) => t.start + (period + 1) * t.periodSec + t.graceSec;

/** What a lock says of its piece: another value for each period and payee, so that they show the mint nothing in common. */
const forPiece = (t: EndowmentTerms, period: number, payee: string, sha: string) =>
  bytesToHex(sha256(new TextEncoder().encode(`ppk-endowment-piece-v1\n${t.id}\n${period}\n${payee.toLowerCase()}\n${sha}`)));

/** The lock on period p's payment to `payee`, for the piece `sha` (none: an auditor's fee). */
export function slotLock(t: EndowmentTerms, period: number, payee: string, sha?: string): P2PKOptions {
  const b = new P2PKBuilder().addLockPubkey(t.auditors).requireLockSignatures(t.threshold).lockUntil(slotLocktime(t, period)).addRefundPubkey(payee).sigAll();
  return (sha ? b.addTag('piece', forPiece(t, period, payee, sha)) : b).toOptions();
}

/**
 * Written as the mint will surely read it, too: every field and tag once,
 * numbers plain, keys in lower case. ("1.0" signatures are one to us, and a
 * refusal for good at the mint: a piece kept for nothing.)
 */
function plainlyWritten(secret: string): boolean {
  try {
    const x = JSON.parse(secret) as [string, { nonce: string; data: string; tags: string[][] }];
    if (x.length !== 2 || JSON.stringify(x) !== secret || Object.keys(x[1]).sort().join() !== 'data,nonce,tags') return false;
    const { nonce, data, tags } = x[1];
    const names = tags.map((g) => g[0]);
    if (!/^[0-9a-f]{64}$/.test(nonce) || !KEY.test(data) || new Set(names).size !== names.length) return false;
    return tags.every(([name, ...v]) =>
      v.every((s) => typeof s === 'string') &&
      (name === 'pubkeys' || name === 'refund' ? v.length > 0 && v.every((k) => KEY.test(k)) : v.length === 1 && (!['n_sigs', 'locktime', 'n_sigs_refund'].includes(name!) || /^[1-9][0-9]*$/.test(v[0]!))));
  } catch {
    return false;
  }
}

/** A NUT-11 lock as the mint will read it. */
export interface LockView {
  main: string[];
  nSigs: number;
  locktime?: number;
  refund: string[];
  nSigsRefund: number;
  sigAll: boolean;
  /** Tags other than the ones above. */
  other: string[];
}

export function readLock(secret: string): LockView | undefined {
  let kind: string, data: { data: string; tags?: string[][] };
  try {
    [kind, data] = parseP2PKSecret(secret) as [string, { data: string; tags?: string[][] }];
  } catch {
    return undefined;
  }
  if (kind !== 'P2PK') return undefined;
  const tags = data.tags ?? [];
  const all = (name: string) => tags.filter((x) => x[0] === name).flatMap((x) => x.slice(1));
  const one = (name: string) => tags.find((x) => x[0] === name)?.[1];
  const known = new Set(['pubkeys', 'n_sigs', 'locktime', 'refund', 'n_sigs_refund', 'sigflag']);
  return {
    main: [data.data, ...all('pubkeys')].map((k) => k.toLowerCase()),
    nSigs: Number(one('n_sigs') ?? 1),
    locktime: one('locktime') === undefined ? undefined : Number(one('locktime')),
    refund: all('refund').map((k) => k.toLowerCase()),
    nSigsRefund: Number(one('n_sigs_refund') ?? 1),
    sigAll: one('sigflag') === 'SIG_ALL',
    other: tags.map((x) => x[0]!).filter((n) => !known.has(n)),
  };
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/** Is this secret exactly period p's lock to `payee` (for the piece `sha`) under these terms? Returns what is wrong, or undefined. */
export function checkSlotSecret(t: EndowmentTerms, period: number, payee: string, secret: string, sha?: string): string | undefined {
  const l = readLock(secret);
  if (!l) return 'not a P2PK proof';
  if (!sameSet(l.main, t.auditors)) return 'main path is not exactly the auditors';
  if (l.nSigs !== t.threshold) return `needs ${l.nSigs} auditor signatures, not ${t.threshold}`;
  if (l.locktime !== slotLocktime(t, period)) return `locktime is not the end of period ${period} plus grace`;
  if (!sameSet(l.refund, [payee.toLowerCase()]) || l.nSigsRefund !== 1) return 'refund path is not the payee alone';
  if (!l.sigAll) return 'not SIG_ALL (signatures would not bind the outputs)';
  const other = l.other.filter((n) => !(sha && n === 'piece'));
  if (other.length) return `unexpected tags: ${other.join(', ')}`;
  if (!plainlyWritten(secret)) return 'malformed lock';
  if (sha && !(JSON.parse(secret) as [string, { tags: string[][] }])[1].tags.some((x) => x[0] === 'piece' && x[1] === forPiece(t, period, payee, sha))) return 'made for another piece, or it does not say for which';
  return undefined;
}

export function checkSlotProofs(t: EndowmentTerms, period: number, payee: string, proofs: Proof[], sha?: string): string | undefined {
  if (!proofs.length) return 'no proofs';
  for (const p of proofs) {
    const why = checkSlotSecret(t, period, payee, p.secret, sha);
    if (why) return why;
  }
  return undefined;
}

// ---- money

// The fee arithmetic lives with the other pure money functions (the calculator uses it too).
export { afterSwaps, grossFor, swapFee } from './backup-math.ts';
import { afterSwaps } from './backup-math.ts';

export interface EndowmentBudget {
  /** Locked in total. */
  locked: number;
  /** What the payees net if nobody is ever replaced. */
  net: number;
  /** Mint fees: the payees' claims (the creator's funding swaps are extra). */
  claimFees: number;
  slots: number;
}

export function budget(specs: SlotSpec[], feePpk: number): EndowmentBudget {
  const locked = specs.reduce((s, x) => s + x.amount, 0);
  const net = specs.reduce((s, x) => s + afterSwaps(x.amount, feePpk), 0);
  return { locked, net, claimFees: locked - net, slots: specs.length };
}

// ---- funding

/** Outputs for every slot (P2PK-locked as `slotLock`), in order, each tagged with its slot. */
export function slotOutputs(t: EndowmentTerms, keyset: HasKeysetKeys, specs: SlotSpec[]): { spec: SlotSpec; outputs: OutputData[] }[] {
  return specs.map((spec) => ({ spec, outputs: OutputData.createP2PKData(slotLock(t, spec.period, spec.payee, spec.sha), spec.amount, keyset) }));
}

/** A wallet that can swap part of its balance into outputs someone prepared (ViewerWallet.sendToOutputs). */
export interface Funder {
  sendToOutputs(amount: number, outputs: OutputData[]): Promise<Proof[]>;
  /** May the mint still sign these, though it has not yet? The wallet sent them, and does not know what came of it. */
  unsettled?(outputs: OutputData[]): boolean;
}

/** How far the funding of an endowment has come: for each slot its outputs, and its proofs once the mint has made them. */
export interface Funding {
  outputs: SerializedOutputData[][];
  proofs: (string[] | null)[];
}

/**
 * Lock every slot's payment, in as few swaps as the mint allows
 * (`maxOutputs` per swap). Returns the slots with their proofs.
 *
 * Nobody can take back what is locked, and only these outputs lead to it: so
 * they go to `save` before the first swap, and what is done after each. A
 * mint that is away, limits us, or does not say what came of a swap, is waited for (some ten minutes); `saved`
 * goes on after a failure or a crash, asking first what the mint has signed.
 * `save(undefined)`: it failed with nothing locked.
 */
export async function fundEndowment(funder: Funder, wallet: Wallet, t: EndowmentTerms, specs: SlotSpec[], maxOutputs = 500, o: { saved?: Funding; save?: (f: Funding | undefined) => Promise<unknown>; log?: (m: string) => void } = {}): Promise<Slot[]> {
  const why = checkTerms(t);
  if (why) throw new Error(`bad endowment terms: ${why}`);
  // A host that was also an auditor would be one signature closer to taking others' pay, and its own early.
  if (specs.some((s) => s.role === 'host' && t.auditors.some((a) => a.slice(2) === s.payee.slice(2)))) throw new Error('a host cannot also be an auditor');
  if (t.mint !== wallet.mint.mintUrl) throw new Error('the wallet is for another mint');
  const keyset = wallet.getKeyset();
  // A keyset the mint will retire before the last payment can be claimed would strand it (NUT-02 final_expiry).
  const last = Math.max(...specs.map((s) => slotLocktime(t, s.period)));
  if (keyset.expiry !== undefined && keyset.expiry < last + 86_400) throw new Error(`the mint's keyset expires (${keyset.expiry}) before the last payment can be claimed (${last})`);
  const make = (which: SlotSpec[]) => slotOutputs(t, wallet.getKeyset(), which).map((x) => x.outputs.map((y) => OutputData.serialize(y)));
  const f: Funding = o.saved ?? { outputs: make(specs), proofs: specs.map(() => null) };
  if (f.outputs.length !== specs.length || f.proofs.length !== specs.length) throw new Error('this funding is of other payments');
  await o.save?.(f);
  /** One swap for these slots, however often it takes. */
  const lock = async (batch: number[]) => {
    let renewed = false;
    for (let tries = 0; ; tries++) {
      const outputs = batch.flatMap((i) => f.outputs[i]!);
      try {
        const got = ((o.saved || tries) && (await restoreOwnOutputs(wallet, outputs))) || (await funder.sendToOutputs(batch.reduce((x, i) => x + specs[i]!.amount, 0), outputs.map((x) => OutputData.deserialize(x))));
        const bySecret = new Map(got.map((p) => [p.secret, p]));
        for (const i of batch) {
          const mine = f.outputs[i]!.map((x) => bySecret.get(new TextDecoder().decode(OutputData.deserialize(x).secret)));
          if (mine.some((p) => !p) || mine.reduce((x, p) => x + p!.amount.toNumber(), 0) !== specs[i]!.amount) throw new Error(`slot ${i} was not funded in full`);
          f.proofs[i] = serializeProofs(mine as Proof[]);
        }
        return;
      } catch (e) {
        // (Not settled: the mint may be at work on it. "Insufficient balance" then says only that the first try holds the money.)
        const again = mintIsAway(e) || !!funder.unsettled?.(outputs.map((x) => OutputData.deserialize(x)));
        if (!again || tries >= 12) {
          const made = await restoreOwnOutputs(wallet, outputs).then((x) => !!x, () => undefined);
          if (made && tries < 12) continue; // (signed after all: taken at the next turn)
          const none = made === false;
          if (none && keysetRefused(e) && !renewed) {
            // The mint has changed its keyset: other outputs for all that is not locked yet.
            await wallet.loadMint(true);
            const left = specs.flatMap((_, i) => (f.proofs[i] ? [] : [i]));
            make(left.map((i) => specs[i]!)).forEach((x, j) => (f.outputs[left[j]!] = x));
            await o.save?.(f);
            renewed = true;
            continue;
          }
          if (none && !again && f.proofs.every((x) => !x)) await o.save?.(undefined);
          throw e;
        }
        // (A mint that limits us counts every try: a whole minute without one.)
        const { status, retryAfterMs } = e as { status?: number; retryAfterMs?: number };
        const wait = status === 429 ? Math.max(retryAfterMs ?? 0, 61_000) : Math.min(60_000, 1000 * 2 ** tries);
        o.log?.(`the mint did not lock ${batch.length} of the payments (${(e as Error).message}): once more in ${Math.ceil(wait / 1000)} s`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  };
  let batch: number[] = [];
  const flush = async () => {
    if (!batch.length) return;
    await lock(batch);
    batch = [];
    await o.save?.(f);
  };
  for (const i of specs.keys()) {
    if (f.proofs[i]) continue;
    if (batch.length && batch.reduce((x, j) => x + f.outputs[j]!.length, 0) + f.outputs[i]!.length > maxOutputs) await flush();
    batch.push(i);
  }
  await flush();
  return specs.map((s, i) => ({ period: s.period, payee: s.payee, role: s.role, ...(s.piece !== undefined && { piece: s.piece }), ...(s.sha && { sha: s.sha }), proofs: deserializeProofs(f.proofs[i]!) }));
}

// ---- spending a slot (claim, or redirect)

const strip = (p: Proof): Proof => ({ ...p, witness: undefined });

/** The SIG_ALL digest every signer of this swap signs. */
export const swapDigest = (inputs: Proof[], outputs: OutputData[]) =>
  SigAll.computeDigests(inputs.map(strip), outputs.map((o) => o.blindedMessage)).v0;

export const signDigest = (digest: string, sk: string) => SigAll.signDigest(digest, sk);

/** Swap `inputs` into `outputs` with these SIG_ALL signatures (in the first input's witness, as NUT-11 says). */
export async function spendWith(wallet: Wallet, inputs: Proof[], signatures: string[], outputs: OutputData[]): Promise<Proof[]> {
  const witnessed = inputs.map((p, i) => ({ ...strip(p), ...(i === 0 && { witness: JSON.stringify({ signatures }) }) }));
  const { signatures: sigs } = await wallet.mint.swap({ inputs: witnessed, outputs: outputs.map((o) => o.blindedMessage) });
  expectSignatures(sigs, outputs.length);
  return outputs.map((o, i) => checkedProof(o, sigs[i], wallet.getKeyset(sigs[i]!.id)));
}

/** Fresh outputs for claiming a slot into one's own wallet: its value less the input fee. Persist them before claiming. */
export function claimOutputs(wallet: Wallet, proofs: Proof[]): OutputData[] {
  const total = proofs.reduce((s, p) => s + p.amount.toNumber(), 0);
  const fee = wallet.getFeesForProofs(proofs).toNumber();
  if (total <= fee) throw new Error(`a slot worth ${total} does not cover the ${fee} fee to claim it`);
  return OutputData.createRandomData(total - fee, wallet.getKeyset());
}

/**
 * The payee's claim after the locktime, with its key alone (the refund path).
 * Pass `outputs` saved beforehand (claimOutputs) so a lost answer can be
 * restored with `restoreClaim`.
 */
export function claimSlot(wallet: Wallet, proofs: Proof[], payeeSk: string, outputs = claimOutputs(wallet, proofs)): Promise<Proof[]> {
  return spendWith(wallet, proofs, [signDigest(swapDigest(proofs, outputs), payeeSk)], outputs);
}

/** claimSlot with outputs that are kept in `saved` (and stored by `save`) before the claim goes out; new ones if the mint has changed its keyset since. */
export const claimSaved = (wallet: Wallet, proofs: Proof[], payeeSk: string, saved: { outputs?: SerializedOutputData[] }, save: () => Promise<unknown>): Promise<Proof[]> =>
  swapSaved(wallet, saved.outputs, {
    make: () => claimOutputs(wallet, proofs),
    save: (outputs) => ((saved.outputs = outputs), save()),
    swap: (outputs) => claimSlot(wallet, proofs, payeeSk, outputs),
  });

/** Outputs of a claim (or redirect) the mint already signed, fetched again (NUT-09); undefined if it never happened. */
export const restoreClaim = (wallet: Wallet, outputs: SerializedOutputData[]) => restoreOwnOutputs(wallet, outputs);

/** A slot's proofs, from the mint (NUT-07). `pending`: it is at work on a swap with them, ours or another's. */
export async function slotState(wallet: Wallet, proofs: Proof[]): Promise<'unspent' | 'spent' | 'pending' | 'mixed'> {
  const states = await wallet.checkProofsStates(proofs);
  if (states.every((s) => s.state === 'UNSPENT')) return 'unspent';
  if (states.every((s) => s.state === 'SPENT')) return 'spent';
  return states.some((s) => s.state === 'PENDING') ? 'pending' : 'mixed';
}

/**
 * What became of a claim (`claimSaved`) that failed: its proofs, if the mint
 * has signed them after all; else the state of what it was to claim
 * ('unknown': no answer). Only at 'spent' or 'mixed' was someone else first;
 * at anything else the claim may still be carried out, so what was `saved` for it
 * must be kept, and sent again as it was. (The state is asked first: a claim
 * that goes through in between is not taken for someone else's doing.)
 */
export async function afterClaim(wallet: Wallet, proofs: Proof[], saved: { outputs?: SerializedOutputData[] }): Promise<Proof[] | Awaited<ReturnType<typeof slotState>> | 'unknown'> {
  try {
    const state = await slotState(wallet, proofs);
    return (saved.outputs && (await restoreClaim(wallet, saved.outputs))) || state;
  } catch {
    return 'unknown';
  }
}

// ---- redirects (auditors)

/**
 * A proposal to move one slot's payment from `from` to `to`, before its
 * locktime: the slot's proofs, and outputs carrying the same period's lock
 * with `to` as the refund key. The outputs travel complete (secret and
 * blinding factor), so every auditor can check what it is signing; knowing
 * them gives nobody the money, which is locked like the original.
 */
export interface RedirectProposal {
  endowment: string;
  period: number;
  piece?: number;
  /** sha256 of that piece: named in the old locks and the new. */
  sha?: string;
  from: string;
  to: string;
  /** The new payee's address (a storage host URL), for auditors to check it holds the piece. */
  toUrl?: string;
  reason: string;
  inputs: string[];
  outputs: SerializedOutputData[];
}

export function proposeRedirect(wallet: Wallet, t: EndowmentTerms, slot: Slot, to: string, o: { reason: string; toUrl?: string }): RedirectProposal {
  const total = slot.proofs.reduce((s, p) => s + p.amount.toNumber(), 0);
  const fee = wallet.getFeesForProofs(slot.proofs).toNumber();
  if (total <= fee) throw new Error('slot does not cover the fee to move it');
  const outputs = OutputData.createP2PKData(slotLock(t, slot.period, to, slot.sha), total - fee, wallet.getKeyset());
  return {
    endowment: t.id, period: slot.period, ...(slot.piece !== undefined && { piece: slot.piece }), ...(slot.sha && { sha: slot.sha }), from: slot.payee, to, ...(o.toUrl && { toUrl: o.toUrl }), reason: o.reason,
    inputs: serializeProofs(slot.proofs.map(strip)), outputs: outputs.map((x) => OutputData.serialize(x)),
  };
}

export const proposalInputs = (p: RedirectProposal) => deserializeProofs(p.inputs);
export const proposalOutputs = (p: RedirectProposal) => p.outputs.map((o) => OutputData.deserialize(o));
export const proposalDigest = (p: RedirectProposal) => swapDigest(proposalInputs(p), proposalOutputs(p));

/**
 * Everything an auditor checks about a proposal before signing, apart from
 * the host checks (those are the auditor's own): the inputs are this slot's
 * lock to `from`; there is time left before the locktime (`marginSec`), so
 * a redirect never races the payee's claim; every output really is
 * (B_ recomputed from its secret and blinding factor) the same period's lock
 * to `to`, on a keyset of this mint, worth the inputs less the fee.
 */
export function checkRedirect(wallet: Wallet, t: EndowmentTerms, p: RedirectProposal, o: { now?: number; marginSec?: number } = {}): string | undefined {
  if (p.endowment !== t.id) return 'another endowment';
  if (!Number.isInteger(p.period) || p.period < 0 || p.period >= t.periods) return 'no such period';
  const now = o.now ?? Math.floor(Date.now() / 1000);
  if (now >= slotLocktime(t, p.period) - (o.marginSec ?? 0)) return 'too late: the payee may claim this period now';
  if (p.to.slice(2) === p.from.slice(2)) return 'redirect to the same payee';
  let inputs: Proof[];
  const outputs: OutputData[] = [];
  try {
    inputs = proposalInputs(p);
  } catch {
    return 'malformed proposal';
  }
  for (const o of p.outputs) {
    try {
      outputs.push(OutputData.deserialize(o));
    } catch (e) {
      // (cashu-ts recomputes B_ from the secret and blinding factor as it reads them; so do we below.)
      return /does not match its secret/.test((e as Error).message) ? 'an output is not what its secret says' : 'malformed output';
    }
  }
  const bad = checkSlotProofs(t, p.period, p.from, inputs, p.sha);
  if (bad) return `inputs: ${bad}`;
  if (!outputs.length) return 'no outputs';
  for (const x of outputs) {
    const secret = new TextDecoder().decode(x.secret);
    if (blindMessage(x.secret, x.blindingFactor).B_.toHex(true) !== x.blindedMessage.B_) return 'an output is not what its secret says';
    const why = checkSlotSecret(t, p.period, p.to, secret, p.sha);
    if (why) return `outputs: ${why}`;
    try {
      if (wallet.getKeyset(x.blindedMessage.id).unit !== t.unit) return 'an output is in another unit';
    } catch {
      return 'an output is on a keyset this mint does not have';
    }
  }
  const total = inputs.reduce((s, x) => s + x.amount.toNumber(), 0);
  const out = outputs.reduce((s, x) => s + x.blindedMessage.amount.toNumber(), 0);
  if (out !== total - wallet.getFeesForProofs(inputs).toNumber()) return 'outputs do not add up to the inputs less the fee';
  return undefined;
}

/** An auditor's signature on a proposal (call after checkRedirect and its own checks). */
export const cosignRedirect = (p: RedirectProposal, sk: string) => signDigest(proposalDigest(p), sk);

/** Submit with at least `threshold` signatures; returns the proofs now locked to `to`. */
export const submitRedirect = (wallet: Wallet, p: RedirectProposal, signatures: string[]) => spendWith(wallet, proposalInputs(p), signatures, proposalOutputs(p));

/** The new payee's proofs from a completed redirect, fetched from the mint (NUT-09): needs nobody who signed. */
export async function redirectedProofs(wallet: Wallet, p: RedirectProposal): Promise<Proof[] | undefined> {
  return restoreOwnOutputs(wallet, p.outputs);
}

/**
 * A payee's offline check of slots handed to it for the piece `sha`: its lock for each period,
 * proofs the mint really signed (DLEQ), worth at least `minNet` once claimed.
 */
export async function acceptSlots(wallet: Wallet, t: EndowmentTerms, payee: string, slots: { period: number; proofs: Proof[] }[], minNet: number, sha?: string): Promise<string | undefined> {
  const why = checkTerms(t);
  if (why) return why;
  if (t.mint !== wallet.mint.mintUrl) return 'another mint';
  const secrets = slots.flatMap((s) => s.proofs.map((p) => p.secret));
  if (new Set(secrets).size !== secrets.length) return 'a proof is there twice';
  await knowKeysets(wallet, slots.flatMap((s) => s.proofs));
  for (const s of slots) {
    if (!Number.isInteger(s.period) || s.period < 0 || s.period >= t.periods) return 'no such period';
    const bad = checkSlotProofs(t, s.period, payee, s.proofs, sha);
    if (bad) return `period ${s.period}: ${bad}`;
    const total = s.proofs.reduce((x, p) => x + p.amount.toNumber(), 0);
    if (total - wallet.getFeesForProofs(s.proofs).toNumber() < minNet) return `period ${s.period} pays less than ${minNet} ${t.unit} after the fee`;
  }
  // (One after the other, up to the first bad one: made-up payments cost whoever sends them nothing.)
  for (const s of slots) {
    const { invalid } = await verifyMintSignatures(s.proofs, (id) => wallet.getKeyset(id), { require: true });
    if (invalid.length) return 'missing or invalid DLEQ (not signed by the mint)';
  }
  return undefined;
}

// ---- handing slots to auditors

/** A slot as JSON (proofs serialized). */
export interface SlotJSON {
  period: number;
  payee: string;
  role: 'host' | 'auditor';
  piece?: number;
  sha?: string;
  proofs: string[];
}
export const slotToJSON = (s: Slot): SlotJSON => ({ ...s, proofs: serializeProofs(s.proofs.map(strip)) });
export const slotFromJSON = (s: SlotJSON): Slot => ({ ...s, proofs: deserializeProofs(s.proofs) });

/**
 * Copies of the slots for one auditor, encrypted to its key (NIP-44 v2, from
 * a throwaway sender key), one message per slot (NIP-44 caps a message at
 * 64 KiB). Knowing a slot gives nobody its money, but there is no reason for
 * anyone in between to learn the schedule.
 */
export function sealSlots(slots: Slot[], auditorPk: string): { from: string; sealed: string[] } {
  const sender = secp256k1.utils.randomSecretKey();
  const key = nip44.getConversationKey(sender, auditorPk.slice(2));
  return { from: bytesToHex(secp256k1.getPublicKey(sender, true)).slice(2), sealed: slots.map((s) => nip44.encrypt(JSON.stringify(slotToJSON(s)), key)) };
}

export function openSlots(box: { from: string; sealed: string[] }, auditorSk: string): Slot[] {
  const key = nip44.getConversationKey(hexToBytes(auditorSk), box.from);
  return box.sealed.map((x) => slotFromJSON(JSON.parse(nip44.decrypt(x, key)) as SlotJSON));
}
