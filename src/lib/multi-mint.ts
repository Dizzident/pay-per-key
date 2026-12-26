/**
 * Money at several mints (GAPS P6). A mint can lose, freeze or steal what it
 * holds, so neither a viewer nor a creator should keep everything at one.
 * Standard Cashu only: each mint is an ordinary wallet, a payee says which
 * mints it accepts (the manifest's `mints`, a NUT-18 payment request's
 * `mints`), and value moves between mints over Lightning: a NUT-05 melt at
 * one pays a NUT-04 mint quote at the other.
 *
 * Isomorphic: the browser app uses it too.
 */
import { noEndSlashes } from './end-slashes.ts';
import { ViewerWallet, type InvoicePayment, type ProofStore } from './viewer-wallet.ts';
import { sha256Hex } from './iso.ts';

/** NUT-00 URL normalisation, as mints are compared everywhere: no trailing slash. */
export const normalizeMint = (url: string) => noEndSlashes(url.trim());
/** A short, stable name for a mint (table prefixes, logs): the first 12 hex of sha256 of its normalised URL. */
export const mintId = (url: string) => sha256Hex(normalizeMint(url)).slice(0, 12);

/**
 * Which mint to pay at: one the payee accepts that holds enough. The viewer's
 * preference first if it qualifies, otherwise the one holding the most, so
 * balances drain from where the most is at risk.
 */
export function chooseMint(balances: { mint: string; balance: number }[], accepted: string[], amount: number, prefer?: string): string | undefined {
  const ok = new Set(accepted.map(normalizeMint));
  const usable = balances.filter((b) => ok.has(normalizeMint(b.mint)) && b.balance >= amount);
  const preferred = prefer && usable.find((b) => normalizeMint(b.mint) === normalizeMint(prefer));
  if (preferred) return preferred.mint;
  return usable.sort((a, b) => b.balance - a.balance)[0]?.mint;
}

export interface MoveResult {
  /** moved: the ecash is at the destination. failed: nothing moved, the source kept its proofs. pending: the payment is in flight (see ViewerWallet.settlePending). */
  state: 'moved' | 'failed' | 'pending';
  amount: number;
  /** What the move cost the source beyond `amount` (Lightning fee and input fees). */
  fee: number;
  detail?: string;
}

/**
 * Move `amount` from one mint to another: the destination issues an invoice
 * (NUT-04 mint quote), the source pays it (NUT-05 melt), and once the
 * destination sees it paid the ecash is minted there. The destination quote
 * is only claimed after the source reports the payment made, so a failed
 * payment moves nothing.
 *
 * `invoiceDescription` goes into the destination invoice (NUT-04 `description`);
 * the tests use it to make a FakeWallet mint fail or stall the payment.
 */
export async function moveBetween(from: ViewerWallet, to: ViewerWallet, amount: number, opts: { invoiceDescription?: string; timeoutMs?: number } = {}): Promise<MoveResult> {
  if (normalizeMint(from.mintUrl) === normalizeMint(to.mintUrl)) throw new Error('source and destination are the same mint');
  if (from.unit !== to.unit) throw new Error(`cannot move ${from.unit} to a ${to.unit} wallet`);
  if (!(Number.isInteger(amount) && amount > 0)) throw new Error('amount must be a positive integer');
  const quote = await to.wallet.createMintQuoteBolt11(amount, opts.invoiceDescription);
  let paid: InvoicePayment;
  try {
    paid = await from.payInvoice(quote.request);
  } catch (e) {
    return { state: 'failed', amount, fee: 0, detail: (e as Error).message };
  }
  if (paid.state !== 'paid') return { state: paid.state, amount, fee: paid.fee, detail: paid.detail };
  await to.claimQuote(quote.quote, amount, opts.timeoutMs);
  return { state: 'moved', amount, fee: paid.fee };
}

export interface MultiMintOptions {
  unit?: string;
  /** Where each mint's proofs are kept (e.g. localStorage under a per-mint key). */
  store?: (mint: string) => ProofStore | undefined;
  walletOptions?: (mint: string) => NonNullable<Parameters<typeof ViewerWallet.open>[1]>['walletOptions'];
  /**
   * The most to hold at any one mint. Top-ups and incoming tokens that would
   * pass it are refused; rebalance() moves the excess to the mint with the
   * most room.
   */
  maxPerMint?: number;
  /** Pay at this mint whenever the payee accepts it and it holds enough. */
  prefer?: string;
}

/**
 * A viewer's balances at several mints, each an ordinary ViewerWallet. Pays
 * at one the payee accepts (see chooseMint), caps what any one mint holds,
 * and moves value between them over Lightning.
 */
export class MultiMintWallet {
  readonly wallets = new Map<string, ViewerWallet>();
  /** Mints that could not be opened, and why. */
  readonly offline = new Map<string, string>();
  prefer?: string;
  maxPerMint?: number;

  private constructor(opts: MultiMintOptions) {
    this.prefer = opts.prefer;
    this.maxPerMint = opts.maxPerMint;
  }

  /** Open a wallet at each mint; an unreachable mint is noted in `offline` and skipped. */
  static async open(mints: string[], opts: MultiMintOptions = {}): Promise<MultiMintWallet> {
    const mw = new MultiMintWallet(opts);
    const urls = [...new Set(mints.map(normalizeMint))];
    const opened = await Promise.all(
      urls.map((url) =>
        ViewerWallet.open(url, { unit: opts.unit, store: opts.store?.(url), walletOptions: opts.walletOptions?.(url) }).then(
          (w) => ({ url, w }),
          (e: Error) => ({ url, e }),
        ),
      ),
    );
    for (const r of opened) {
      if ('w' in r) mw.wallets.set(r.url, r.w);
      else mw.offline.set(r.url, r.e.message);
    }
    return mw;
  }

  get(mint: string): ViewerWallet | undefined {
    return this.wallets.get(normalizeMint(mint));
  }

  get mints(): string[] {
    return [...this.wallets.keys()];
  }

  get balance(): number {
    return [...this.wallets.values()].reduce((t, w) => t + w.balance, 0);
  }

  balances(): { mint: string; balance: number }[] {
    return [...this.wallets.entries()].map(([mint, w]) => ({ mint, balance: w.balance }));
  }

  /** How much more `mint` may hold under the cap (Infinity without one). */
  room(mint: string): number {
    const w = this.get(mint);
    if (!w) return 0;
    return this.maxPerMint === undefined ? Infinity : Math.max(0, this.maxPerMint - w.balance - w.pendingBalance);
  }

  /** The wallet to pay `amount` to a payee that accepts `accepted` (undefined: no accepted mint holds enough). */
  choose(accepted: string[], amount: number, prefer = this.prefer): ViewerWallet | undefined {
    const mint = chooseMint(this.balances(), accepted, amount, prefer);
    return mint ? this.get(mint) : undefined;
  }

  /** Top up at `mint`, or at the mint with the most room. Refused if it would pass the cap. */
  async topUp(amount: number, mint?: string, onInvoice?: (bolt11: string) => void): Promise<{ mint: string; balance: number }> {
    const target = mint ? normalizeMint(mint) : this.mints.sort((a, b) => this.room(b) - this.room(a) || (this.get(a)!.balance - this.get(b)!.balance))[0];
    const w = target && this.get(target);
    if (!w || !target) throw new Error(mint ? `no wallet at ${mint}` : 'no mint is reachable');
    if (amount > this.room(target)) throw new Error(`${target} would hold more than the ${this.maxPerMint} cap; top up elsewhere or move money first`);
    return { mint: target, balance: await w.topUp(amount, onInvoice) };
  }

  /** Take in a token at its own mint (it must be one of ours), unless that would pass the cap. */
  async receive(token: string, mint: string, privkey?: string): Promise<number> {
    const w = this.get(mint);
    if (!w) throw new Error(`no wallet at ${mint}`);
    return w.receive(token, privkey);
  }

  /** Move `amount` from one of our mints to another over Lightning (see moveBetween). */
  move(from: string, to: string, amount: number, opts?: { invoiceDescription?: string }): Promise<MoveResult> {
    const a = this.get(from);
    const b = this.get(to);
    if (!a || !b) throw new Error('both mints must be open');
    return moveBetween(a, b, amount, opts);
  }

  /**
   * Bring every mint back under the cap: move each one's excess to the mint
   * with the most room. Moves smaller than `minMove` are skipped (the
   * Lightning fee reserve would eat them). Returns what was attempted.
   */
  async rebalance(minMove = 10): Promise<(MoveResult & { from: string; to: string })[]> {
    const out: (MoveResult & { from: string; to: string })[] = [];
    if (this.maxPerMint === undefined) return out;
    for (const from of this.mints) {
      const w = this.get(from)!;
      const excess = w.balance + w.pendingBalance - this.maxPerMint;
      if (excess <= 0) continue;
      const to = this.mints.filter((m) => m !== from).sort((a, b) => this.room(b) - this.room(a))[0];
      if (!to) break;
      // The source also pays the fee reserve out of what it holds, so it can always cover the move.
      const amount = Math.min(excess, this.room(to));
      if (amount < minMove) continue;
      out.push({ from, to, ...(await this.move(from, to, amount)) });
    }
    return out;
  }
}
