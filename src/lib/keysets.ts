/**
 * A service that runs for months outlives its mint's keysets. Its wallet
 * reads them when it starts; here they are read again when a token names one
 * it does not know, and now and then before it tells others which it takes.
 */
import { HttpResponseError, MintOperationError, NetworkError, StaleKeysetError, type Logger, type Proof, type Wallet } from '@cashu/cashu-ts';

const read = new WeakMap<Wallet, { at: number; going?: Promise<boolean> }>();

/** The mint's keysets, read again unless that was done within `ageMs`; whether they were. (Anyone can name an unknown one: that costs the mint one look each 10 s at most.) */
export function newKeysets(wallet: Wallet, ageMs = 10_000): Promise<boolean> {
  const r = read.get(wallet) ?? { at: ageMs > 60_000 ? Date.now() : 0 }; // (for a look now and then, the first is not due yet)
  read.set(wallet, r);
  if (r.going) return r.going;
  if (Date.now() - r.at < ageMs) return Promise.resolve(false);
  r.at = Date.now();
  return (r.going = wallet.loadMint(true).then(() => true, () => false).finally(() => (r.going = undefined)));
}

/**
 * Leaves in each proof only what makes it ecash. Whatever else its sender
 * put there would go to the mint with it, and a mint may refuse a whole swap
 * for one field it does not expect (a witness too long, one of its own).
 */
export function onlyEcash(proofs: Proof[]): Proof[] {
  for (const p of proofs) {
    for (const k of Object.keys(p) as (keyof Proof)[]) if (!['id', 'amount', 'secret', 'C', 'dleq'].includes(k)) delete p[k];
    if (p.dleq) p.dleq = { e: p.dleq.e, s: p.dleq.s, ...(p.dleq.r !== undefined && { r: p.dleq.r }) };
  }
  return proofs;
}

/** Most proofs in one swap of ours: mints take so many at once (Nutshell 1000), and refuse a swap of more whole. */
export const SWAP_PROOFS = 250;
/** In as few parts of at most that many as will do, all about the same size. */
export function inSwaps<T>(all: T[]): T[][] {
  const n = Math.ceil(all.length / SWAP_PROOFS);
  return Array.from({ length: n }, (_, i) => all.slice(Math.floor((i * all.length) / n), Math.floor(((i + 1) * all.length) / n)));
}

/** A token's proofs, all of keysets the mint has; throws if it is malformed or names another. */
export async function tokenProofs(wallet: Wallet, token: string): Promise<Proof[]> {
  const decode = () => {
    const { proofs } = wallet.decodeToken(token);
    wallet.getFeesForProofs(proofs); // (throws for a keyset not known here)
    return onlyEcash(proofs);
  };
  try {
    return decode();
  } catch (e) {
    if (!(await newKeysets(wallet))) throw e;
    return decode();
  }
}

/** The keys that check these proofs' signatures (a keyset gone inactive has none here until they are asked for). Only for known keysets (`tokenProofs`); if they cannot be had, the check that follows fails. */
export const withKeysFor = (wallet: Wallet, proofs: Proof[]) => wallet.ensureOperableKeysets([...new Set(proofs.map((p) => p.id))]).catch(() => undefined);

/** Reads the mint's keysets again if one of these is not known here (it may have come after this program's start), and the keys of all of them. */
export async function knowKeysets(wallet: Wallet, proofs: Proof[], others: string[] = []): Promise<void> {
  try {
    wallet.getFeesForProofs(proofs);
    for (const id of others) wallet.getKeyset(id);
  } catch {
    await newKeysets(wallet);
  }
  await withKeysFor(wallet, proofs);
}

/** The mint is at work on a swap with these proofs or outputs (11002, 11004): this one, sent before, or another. */
export const pendingAtMint = (e: unknown): boolean => e instanceof MintOperationError && (e.code === 11002 || e.code === 11004);

/**
 * Did the mint refuse, so that this request surely did nothing? Its own error
 * codes say so, and so does any other 4xx: it did not like what it was sent (a
 * secret too long, say). Not "try later" (408, 425, 429), a 5xx, or no answer;
 * nor 401, 403 or 404, which a proxy says while the mint behind it is away;
 * nor "pending", which it may say of this very request, sent before. (One that
 * was sent before: `Resends`.)
 */
export const refusedByMint = (e: unknown): boolean => (e instanceof MintOperationError ? !pendingAtMint(e) : e instanceof HttpResponseError && e.status >= 400 && e.status < 500 && ![401, 403, 404, 408, 425, 429].includes(e.status));

/** The mint signs nothing in these outputs' keyset any more (12001, 12002): it has changed it since they were made. */
export const keysetRefused = (e: unknown): boolean => (e instanceof MintOperationError && (e.code === 12001 || e.code === 12002)) || e instanceof StaleKeysetError;

/**
 * For a wallet's `logger`: counts the requests that cashu-ts has sent again by
 * itself. It does so with a swap, a claim or a melt after no answer or a 5xx,
 * at a mint that keeps its answers (NUT-19), and tells nobody but its logger.
 * What the last try is told then says nothing of the ones before: those may be
 * on their way still, or the mint at work on them. (Should it stop saying so,
 * test/maxreview10-late2.test.ts notices: "its database locked".)
 */
export class Resends implements Logger {
  n = 0;
  info(_: string, context?: Record<string, unknown>) {
    if (context && 'retries' in context) this.n++;
  }
  error() {}
  warn() {}
  debug() {}
  trace() {}
  log() {}
}

/** The mint does not answer, or with a fault of its own (Nutshell: code 0, for a locked database): worth another try later. */
export const mintIsAway = (e: unknown): boolean => (e instanceof MintOperationError ? !e.code : (e instanceof NetworkError || e instanceof HttpResponseError) && !refusedByMint(e));

/**
 * What a service needs of its mint before it can start (`what` changes
 * nothing if it fails), asked for until the mint is there: after a power cut
 * all start at once, and nobody should have to start this one again. Not if
 * the mint refuses: then the address is wrong, or the unit.
 */
export async function onceMintAnswers<T>(what: () => Promise<T>, log: (m: string) => void): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      const got = await what();
      if (i) log('the mint answers: starting');
      return got;
    } catch (e) {
      if (!mintIsAway(e)) throw e;
      if (i % 60 === 0) log(`waiting for the mint: ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, Math.min(60_000, 1000 * 1.5 ** Math.min(i, 12))));
    }
  }
}
