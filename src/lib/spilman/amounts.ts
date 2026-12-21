/**
 * Deterministic selection of amounts and the fee arithmetic
 * (NUT-XX "Deterministic selection of amounts", "Alice pays the fees",
 * "Creating the funding token").
 */
import { SpilmanError } from './params.ts';

/**
 * Most proofs a channel may need in one swap (funding inputs, commitment
 * outputs, a sweep's inputs): mints cap request arrays (NUT-06
 * `max_array_length`, 1000 in Nutshell), and a channel whose close the mint
 * would refuse is worthless to the receiver.
 */
export const DEFAULT_MAX_PROOFS = 990;

/**
 * The keyset's denominations, largest first. Denominations above 2^53 are
 * dropped: every target here is a JS safe integer, so the greedy algorithm
 * can never select them and dropping them changes no result.
 */
export function keysetAmounts(keys: Record<string, string>): number[] {
  const out = Object.keys(keys)
    .filter((k) => /^[1-9][0-9]*$/.test(k))
    .map(Number)
    .filter((a) => Number.isSafeInteger(a));
  return [...new Set(out)].sort((a, b) => b - a);
}

export class AmountRules {
  /** Denominations the selection may use (after the per-output maximum), largest first. */
  readonly available: number[];

  constructor(
    keysetAmountsDesc: number[],
    readonly maximumAmountForOneOutput: number,
    readonly inputFeePpk: number,
  ) {
    this.available = keysetAmountsDesc.filter((a) => maximumAmountForOneOutput === 0 || a <= maximumAmountForOneOutput);
  }

  /**
   * `compute_the_set_of_deterministic_amounts(target)`: greedy, largest first.
   * Returns undefined if the target cannot be reached exactly (the draft's
   * `assert target == 0`).
   */
  trySelect(target: number): number[] | undefined {
    if (!Number.isSafeInteger(target) || target < 0) return undefined;
    const out: number[] = [];
    for (const amount of this.available) {
      // Same as the draft's `while amount <= target` loop.
      const n = Math.floor(target / amount);
      for (let i = 0; i < n; i++) out.push(amount);
      target -= n * amount;
    }
    return target === 0 ? out : undefined;
  }

  select(target: number): number[] {
    const s = this.trySelect(target);
    if (!s) throw new SpilmanError('unreachable_amount', `amount ${target} cannot be made from the keyset's denominations`);
    return s;
  }

  /**
   * How many outputs `trySelect(target)` would make, without making them
   * (constant memory: safe on untrusted amounts). Undefined if not exact.
   */
  countFor(target: number): number | undefined {
    if (!Number.isSafeInteger(target) || target < 0) return undefined;
    let n = 0;
    for (const amount of this.available) {
      const k = Math.floor(target / amount);
      n += k;
      target -= k * amount;
    }
    return target === 0 ? n : undefined;
  }

  /** Fee the mint takes to spend `n` proofs of this keyset: `ceil(input_fee_ppk * n / 1000)`. */
  feeForInputs(n: number): number {
    return Math.floor((this.inputFeePpk * n + 999) / 1000);
  }

  /** `deterministic_value_after_fees(x)`. */
  valueAfterFees(x: number): number {
    const n = this.countFor(x);
    if (n === undefined) throw new SpilmanError('unreachable_amount', `amount ${x} cannot be made from the keyset's denominations`);
    return x - this.feeForInputs(n);
  }

  /**
   * An upper bound on the number of outputs the greedy selection makes for
   * any amount up to `x`: `floor(x / largest)` plus, for each smaller
   * denomination, at most `ceil(previous / it) - 1` of it.
   */
  countBound(x: number): number {
    const a = this.available;
    if (!a.length) return Infinity;
    let n = Math.floor(x / a[0]!);
    for (let i = 1; i < a.length; i++) n += Math.ceil(a[i - 1]! / a[i]!) - 1;
    return n;
  }

  /**
   * `inverse_deterministic_value(y)`: the smallest x with
   * `deterministic_value_after_fees(x) >= y`. The function is not monotonic,
   * so this scans upwards from y, up to the first x past which no larger x can
   * be the first answer: once `x - fee(countBound(x)) >= y`, every exact
   * amount from there on qualifies, so the scan ends within two largest
   * denomination after that. If fees grow as fast as amounts (each largest
   * output costs at least its own value), nothing ever qualifies.
   */
  inverseValue(y: number): number {
    if (!Number.isSafeInteger(y) || y < 0) throw new SpilmanError('bad_amount', `bad amount ${y}`);
    const a = this.available;
    if (!a.length) throw new SpilmanError('unreachable_amount', 'keyset has no usable denominations');
    if (this.inputFeePpk >= 1000 * a[0]!) throw new SpilmanError('unreachable_amount', `no amount covers ${y} after fees: each output costs its own value in fees`);
    let settledAt: number | undefined;
    for (let x = y; Number.isSafeInteger(x); x++) {
      const n = this.countFor(x);
      if (n !== undefined && x - this.feeForInputs(n) >= y) return x;
      if (settledAt === undefined && x - this.feeForInputs(this.countBound(x)) >= y) settledAt = x;
      if (settledAt !== undefined && x > settledAt + 2 * a[0]!) break;
    }
    throw new SpilmanError('unreachable_amount', `no amount covers ${y} after fees`);
  }

  /** The smallest `funding_token_amount` for `capacity`: `inverse(inverse(capacity))`. */
  minimumFundingAmount(capacity: number): number {
    return this.inverseValue(this.inverseValue(capacity));
  }

  /** The draft's constraint `capacity <= dvaf(dvaf(funding_token_amount))`. */
  fundingCovers(fundingTokenAmount: number, capacity: number): boolean {
    const once = this.countFor(fundingTokenAmount);
    if (once === undefined) return false;
    const after1 = fundingTokenAmount - this.feeForInputs(once);
    const twice = this.countFor(after1);
    if (twice === undefined) return false;
    return capacity <= after1 - this.feeForInputs(twice);
  }
}
