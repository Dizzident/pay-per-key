/**
 * A service that runs for months outlives its mint's keysets. Its wallet
 * reads them when it starts; here they are read again when a token names one
 * it does not know, and now and then before it tells others which it takes.
 */
import { HttpResponseError, MintOperationError, type Proof, type Wallet } from '@cashu/cashu-ts';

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

/** A token's proofs, all of keysets the mint has; throws if it is malformed or names another. */
export async function tokenProofs(wallet: Wallet, token: string): Promise<Proof[]> {
  const decode = () => {
    const { proofs } = wallet.decodeToken(token);
    wallet.getFeesForProofs(proofs); // (throws for a keyset not known here)
    return proofs;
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

/**
 * Did the mint refuse, so that it surely did nothing? Its own error codes say
 * so, and so does any other 4xx: it did not like what it was sent (a secret
 * too long, say). Not "try later" (408, 425, 429), a 5xx, or no answer.
 */
export const refusedByMint = (e: unknown): boolean => e instanceof MintOperationError || (e instanceof HttpResponseError && e.status >= 400 && e.status < 500 && ![408, 425, 429].includes(e.status));
