/**
 * Deterministic selection of amounts and the fee arithmetic
 * (NUT-XX "Deterministic selection of amounts", "Alice pays the fees",
 * "Creating the funding token").
 */
import { SpilmanError } from './params.ts';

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

  /** Fee the mint takes to spend `n` proofs of this keyset: `ceil(input_fee_ppk * n / 1000)`. */
  feeForInputs(n: number): number {
    return Math.floor((this.inputFeePpk * n + 999) / 1000);
  }

  /** `deterministic_value_after_fees(x)`. */
  valueAfterFees(x: number): number {
    return x - this.feeForInputs(this.select(x).length);
  }

  /** `inverse_deterministic_value(y)`: the smallest x with `deterministic_value_after_fees(x) >= y`. */
  inverseValue(y: number): number {
    if (!Number.isSafeInteger(y) || y < 0) throw new SpilmanError('bad_amount', `bad amount ${y}`);
    // valueAfterFees(x) <= x, so x >= y; the function is not monotonic, so scan.
    for (let x = y; ; x++) {
      const s = this.trySelect(x);
      if (s && x - this.feeForInputs(s.length) >= y) return x;
      if (x > y + 64 + 2 * y) throw new SpilmanError('unreachable_amount', `no amount covers ${y} after fees`);
    }
  }

  /** The smallest `funding_token_amount` for `capacity`: `inverse(inverse(capacity))`. */
  minimumFundingAmount(capacity: number): number {
    return this.inverseValue(this.inverseValue(capacity));
  }

  /** The draft's constraint `capacity <= dvaf(dvaf(funding_token_amount))`. */
  fundingCovers(fundingTokenAmount: number, capacity: number): boolean {
    const once = this.trySelect(fundingTokenAmount);
    if (!once) return false;
    const after1 = fundingTokenAmount - this.feeForInputs(once.length);
    const twice = this.trySelect(after1);
    if (!twice) return false;
    return capacity <= after1 - this.feeForInputs(twice.length);
  }
}
