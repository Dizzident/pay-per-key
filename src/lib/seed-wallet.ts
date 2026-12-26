/**
 * A wallet that can be rebuilt from 12 words (Node or browser): every secret
 * is derived from a BIP-39 seed (NUT-13), so after losing the device the mint
 * can re-sign everything we were given (NUT-09) and we keep what is unspent.
 * Standard parts only: @scure/bip39 for the words, cashu-ts for derivation
 * and the restore scan.
 */
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import type { CounterRange, CounterSource, Proof, Wallet } from '@cashu/cashu-ts';

export const newMnemonic = () => generateMnemonic(wordlist, 128);
export const isMnemonic = (words: string) => validateMnemonic(words.trim().toLowerCase().split(/\s+/).join(' '), wordlist);

/** Key-value persistence for counters (localStorage in the browser). */
export interface Kv {
  get(k: string): string | null;
  set(k: string, v: string): void;
}

/** A NUT-13 counter per keyset, kept in `kv` so a derived secret is never used twice. */
export function kvCounters(kv: Kv, prefix: string): CounterSource {
  const read = (id: string) => Number(kv.get(`${prefix}${id}`) ?? 0);
  const write = (id: string, n: number) => kv.set(`${prefix}${id}`, String(n));
  return {
    reserve: async (id: string, n: number): Promise<CounterRange> => {
      const start = read(id);
      if (n > 0) write(id, start + n);
      return { start, count: n };
    },
    reserveAt: async (id: string, start: number, count: number): Promise<CounterRange> => {
      if (start < read(id)) throw new Error(`counter ${start} already issued for keyset ${id}`);
      write(id, start + count);
      return { start, count };
    },
    advanceToAtLeast: async (id: string, minNext: number) => {
      if (read(id) < minNext) write(id, minNext);
    },
    snapshot: async () => ({}),
    setNext: async (id: string, n: number) => write(id, n),
  };
}

export function seedOptions(words: string, counters: CounterSource) {
  return { bip39seed: mnemonicToSeedSync(words.trim().toLowerCase().split(/\s+/).join(' ')), counterSource: counters, secretsPolicy: 'deterministic' as const };
}

/**
 * How many unsigned outputs in a row end the scan. The standard procedure stops after 300; a payment the mint refuses
 * can leave a gap of 500 (review 55, M5), and one too long here loses money.
 */
const GAP = 1500;

/**
 * Scan the mint for everything ever issued to this seed (every keyset of our
 * unit, gap limit as in the standard procedure) and return what is still
 * unspent; counters move past what was found, so new secrets never collide.
 */
export async function restoreFromSeed(wallet: Wallet, counters: CounterSource, unit: string): Promise<Proof[]> {
  return (await scanSeed(wallet, counters, unit)).unspent;
}

/**
 * As restoreFromSeed, and also the secrets of every proof the scan found
 * signed, spent or not (and of those spent): the proofs these words derive (within the scan's
 * reach). ViewerWallet.restoreFromWords replaces only those.
 */
export async function scanSeed(wallet: Wallet, counters: CounterSource, unit: string): Promise<{ unspent: Proof[]; signed: Set<string>; spent: Set<string> }> {
  const unspent: Proof[] = [];
  const signed = new Set<string>();
  const spent = new Set<string>();
  for (const ks of await wallet.keyChain.getKeysets()) {
    if (ks.unit !== unit) continue;
    const { proofs, lastCounterWithSignature } = await wallet.batchRestore(GAP, 100, 0, ks.id);
    if (lastCounterWithSignature !== undefined) await counters.advanceToAtLeast(ks.id, lastCounterWithSignature + 1);
    if (!proofs.length) continue;
    for (const p of proofs) signed.add(p.secret);
    const states = await wallet.checkProofsStates(proofs);
    unspent.push(...proofs.filter((_, i) => states[i]?.state === 'UNSPENT'));
    proofs.forEach((p, i) => states[i]?.state === 'SPENT' && spent.add(p.secret));
  }
  return { unspent, signed, spent };
}
