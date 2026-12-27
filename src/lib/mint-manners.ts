/**
 * How a program that runs unattended deals with its mint: it leaves a mint
 * alone that says it is asked too often, and it finds out which payment a
 * mint will not take without holding a fault of the mint against the others.
 */
import { HttpResponseError, MintOperationError, NetworkError, RateLimitError, setGlobalRequestOptions, type Proof } from '@cashu/cashu-ts';

/**
 * Nutshell's own limit (on unless switched off) is 20 swaps a minute for each
 * address, and every try starts the minute anew, also one that it refuses. So
 * asking again sooner than after a whole minute keeps the limit up for ever.
 */
export const REST_MS = 61_000;
const until = new Map<string, number>();
/** When each mint last limited us. */
const lastLimited = new Map<string, number>();
/** Has this mint limited us within a day? */
export const limitsUs = (mintUrl: string): boolean => Date.now() - (lastLimited.get(originOf(mintUrl)) ?? -Infinity) < 86_400_000;
/** Of each mint: when it answered our swaps of the last minute, and when it last answered more in one than Nutshell's own limit lets through. */
const answered = new Map<string, number[]>();
const manyAnswered = new Map<string, number>();
/** Has this mint been seen, within a day, to take more swaps in a minute than Nutshell does unless told otherwise? */
export const takesMore = (mintUrl: string): boolean => !limitsUs(mintUrl) && Date.now() - (manyAnswered.get(originOf(mintUrl)) ?? -Infinity) < 86_400_000;
/** Until when a mint that limits us is kept for what cannot wait (channels about to end). */
const kept = new Map<string, number>();
export const keepFor = (mintUrl: string, ms: number) => void kept.set(originOf(mintUrl), Date.now() + ms);
/** Refusals in a row, each after a rest, with nothing let through in between. */
const refusals = new Map<string, number>();
const originOf = (url: string) => new URL(url).origin;
// Every answer to any wallet in this program: they share its address.
setGlobalRequestOptions({
  // (Unless told otherwise the library waits five minutes for a mint that takes the connection and says nothing. What it
  // may have done by then is found out as after any lost answer.)
  requestTimeout: 60_000,
  onResponseMeta: (m) => {
    if (m.status === 429) limitedBy(m.endpoint, m.retryAfterMs);
    // (Let through, whatever the mint then said of the request itself.)
    else if (m.status === 200 || m.status === 400) letThrough(m.endpoint);
  },
});
function letThrough(endpoint: string): void {
  if (!/\/v1\/(swap|mint|melt)\b/.test(endpoint)) return;
  const [at, now] = [originOf(endpoint), Date.now()];
  refusals.delete(at);
  if (!endpoint.endsWith('/v1/swap')) return;
  const last = [...(answered.get(at) ?? []).filter((t) => now - t < 60_000), now];
  if (last.length > 20) manyAnswered.set(at, now);
  answered.set(at, last.slice(-20));
}
/** This mint said "too many requests" (to a request not made by one of our wallets, which are seen above). */
export function limitedBy(mintUrl: string, retryAfterMs = 0): void {
  const [at, now] = [originOf(mintUrl), Date.now()];
  lastLimited.set(at, now);
  // (Several asked at once and refused are one refusal.)
  if ((until.get(at) ?? 0) <= now) refusals.set(at, (refusals.get(at) ?? 0) + 1);
  // Refused again right after a rest: another program at this address asks too. Two that each rest a minute would keep
  // each other out for ever, so the rest is then longer, up to three minutes, and never the same twice.
  const rest = REST_MS * (1 + Math.random() * Math.min(2, (refusals.get(at) ?? 1) - 1));
  until.set(at, Math.max(until.get(at) ?? 0, now + Math.max(rest, Math.min(retryAfterMs, 3_600_000))));
}
/** How long this mint is to be left alone still (0: not). */
export const restMs = (mintUrl: string): number => Math.min(3_600_000, Math.max(0, (until.get(originOf(mintUrl)) ?? 0) - Date.now()));
/** Nothing was sent: the mint is being left alone. */
export class Resting extends RateLimitError {
  constructor(ms: number) {
    super(`the mint limits how often it is asked: asked again in ${Math.ceil(ms / 1000)} s`, ms);
    this.name = 'Resting';
  }
}
/** `urgent`: a channel about to end, whoever asked for its close (what is kept for closings never stands in their way). Payments that wait come first when the rest is over; a single one, which anyone can send, some seconds later. */
export function mayAskMint(mintUrl: string, single = false, urgent = false): void {
  const ms = restMs(mintUrl);
  if (ms) throw new Resting(ms);
  if (single && !urgent && limitsUs(mintUrl) && (kept.get(originOf(mintUrl)) ?? 0) > Date.now()) throw new Resting(kept.get(originOf(mintUrl))! - Date.now());
  if (single && !urgent && Date.now() - (until.get(originOf(mintUrl)) ?? 0) < 3000) throw new Resting(3000);
}

/** Time between rounds, once several running have brought nothing. */
export const SPACED_MS = 119_000;
/** Node's and SQLite's own errors: ENOSPC, ERR_SQLITE_ERROR. */
const ourOwn = (e: unknown) => /^(ERR_|E[A-Z]+$)/.test(String((e as { code?: unknown } | undefined)?.code));
/** A limit on how often the mint is asked, in its own words or ours. */
const limited = (e: unknown) => e instanceof RateLimitError;
/**
 * Does this say something of the payment itself? The mint's own codes do, and
 * what the wallet finds before it asks. Not code 0, which Nutshell answers to
 * any error of its own (a locked database), nor "pending", nor a 4xx without
 * a code, which may be from a proxy in front of the mint; nor a fault of this
 * computer (its disk is full).
 */
export const aboutPayment = (e: unknown): boolean => !ourOwn(e) && (e instanceof MintOperationError ? !!e.code && e.code !== 11002 && e.code !== 11004 : !(e instanceof HttpResponseError || e instanceof NetworkError));

export interface Swapped {
  amount: number;
  /** Came in, or found spent. */
  done: Proof[];
  spent: Proof[];
  /** The mint will not take these, each by itself. */
  refused: Proof[];
  /** Not decided: tried again at the next round. */
  left: Proof[];
  /** Tried alone and failed, but so did everything else: not held against them. */
  alone: Proof[];
  /** It failed for no reason of the payments', while the mint answered other questions. */
  odd: boolean;
  error?: Error;
}

/**
 * Swap these payments in one go; if the mint refuses, in halves, so that one
 * it will not take holds up no other. `odd`: also if it fails for no reason
 * that the mint says is the payments' (several rounds running, that is: one
 * bad minute is waited out). In that case a payment that fails alone is
 * refused only if another came in at the same time; and if none does after
 * the first few, it is the mint, which is then not asked for each of them.
 */
export async function swapInHalves(proofs: Proof[], o: { swap: (ps: Proof[]) => Promise<number>; states: (ps: Proof[]) => Promise<{ state: string }[]>; odd: boolean }): Promise<Swapped> {
  const r: Swapped = { amount: 0, done: [], spent: [], refused: [], left: [], alone: [], odd: false };
  let [won, stop, failures] = [false, false, 0];
  const patience = Math.ceil(Math.log2(Math.max(2, proofs.length))) + 1;
  const go = async (ps: Proof[]): Promise<void> => {
    if (!ps.length) return;
    if (stop) return void r.left.push(...ps);
    try {
      r.amount += await o.swap(ps);
      r.done.push(...ps);
      won = true;
    } catch (e) {
      r.error ??= e as Error;
      if (limited(e)) return (stop = true), void r.left.push(...ps);
      const states = await o.states(ps).catch(() => []);
      const spent = ps.filter((_, i) => states[i]?.state === 'SPENT');
      r.spent.push(...spent);
      r.done.push(...spent);
      const rest = spent.length ? ps.filter((p) => !spent.includes(p)) : ps;
      const theirs = aboutPayment(e);
      if (!states.length) stop = true; // (it answers nothing now)
      else if (!theirs && !spent.length) {
        r.odd = true;
        if (!o.odd || (++failures > patience && !won)) stop = true;
      }
      if (!rest.length) return;
      if (stop) return void r.left.push(...rest);
      if (ps.length === 1) return void (theirs ? r.refused : r.alone).push(...rest);
      const half = Math.ceil(rest.length / 2);
      await go(rest.slice(0, half));
      await go(rest.slice(half));
    }
  };
  await go(proofs);
  if (won) r.refused.push(...r.alone.splice(0));
  return r;
}
