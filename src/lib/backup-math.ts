/**
 * What a backup costs, how safe it is, and what it is worth. Pure functions,
 * shared by the backup agent, the simulations and the calculator in ppk·tube.
 * See docs/BACKUPS.md for the reasoning.
 */

const SECONDS_PER_MONTH = 30 * 86400;
const GB = 1e9;

function binom(n: number, i: number): number {
  let r = 1;
  for (let j = 1; j <= i; j++) r = (r * (n - i + j)) / j;
  return r;
}

/** Probability that one host is gone within `days`, given its chance of vanishing per month. */
export const hostLossWithin = (monthlyChurn: number, days: number) => 1 - (1 - monthlyChurn) ** (days / 30);

function binomialPmf(n: number, p: number): number[] {
  const out: number[] = [];
  for (let i = 0; i <= n; i++) out.push(binom(n, i) * p ** i * (1 - p) ** (n - i));
  return out;
}

/**
 * Chance of losing a video within `days` (default a year) when it is stored
 * as n pieces, any k of which rebuild it.
 *
 * Model (scripts/backup-sim.ts checks the arithmetic): hosts vanish
 * independently at `monthlyChurn`; a lost piece is noticed at the end of a
 * `checkDays` interval, 3.5 days later on average for 7, and its replacement is in place `repairDays` after that check. The
 * video is lost the moment n - k + 1 pieces are missing at once. The chain is
 * stepped one check interval at a time: pieces lost during an interval are
 * all noticed together at its end, which is why their downtimes overlap more
 * than a simple Markov model (independent repairs) assumes.
 *
 * The agent looks daily and gives a silent host three days: as long without
 * the piece, on average, as `checkDays: 7, repairDays: 1` here. Simulating
 * the agent's own rule gives the same odds or a little better
 * (scripts/backup-loss.ts). Independent hosts are an assumption nobody can check.
 */
export function annualLoss(o: { n: number; k: number; monthlyChurn: number; checkDays: number; repairDays: number; days?: number }): number {
  const m = o.n - o.k + 1; // pieces missing at once that lose the video
  const lambda = -Math.log(1 - o.monthlyChurn) / 30;
  const days = o.days ?? 365;
  let state = Array<number>(m).fill(0); // probability of j pieces down at a check (being repaired)
  state[0] = 1;
  let lost = 0;
  const interval = (len: number) => {
    const d = Math.min(o.repairDays, len);
    const qd = 1 - Math.exp(-lambda * d); // an up host failing before the repairs land
    const qr = 1 - Math.exp(-lambda * (len - d)); // failing in the rest of the interval
    const next = Array<number>(m).fill(0);
    for (let j = 0; j < m; j++) {
      const pj = state[j]!;
      if (pj === 0) continue;
      const up = o.n - j;
      binomialPmf(up, qd).forEach((pa, a) => {
        if (j + a >= m) return void (lost += pj * pa);
        const pb = binomialPmf(up - a, qr);
        const pc = binomialPmf(j, qr); // the j replacements, once in place
        pb.forEach((wb, b) =>
          pc.forEach((wc, c) => {
            const w = pj * pa * wb * wc;
            if (a + b + c >= m) lost += w;
            else next[a + b + c]! += w;
          }),
        );
      });
    }
    state = next;
  };
  const full = Math.floor(days / o.checkDays);
  for (let i = 0; i < full; i++) interval(o.checkDays);
  const rest = days - full * o.checkDays;
  if (rest > 1e-9) interval(rest);
  return Math.min(1, lost);
}

/** Storage bought per year, in the price's unit: size × n/k × price per GB-month × 12. */
export const annualCost = (o: { sizeBytes: number; n: number; k: number; pricePerGBMonth: number }) => (o.sizeBytes / GB) * (o.n / o.k) * o.pricePerGBMonth * 12;

/** What one host charges per period for a piece (at least `minimum`, e.g. one whole unit). */
export const periodPrice = (bytes: number, pricePerGBMonth: number, periodSec: number, minimum = 1) =>
  Math.max(minimum, Math.ceil((bytes / GB) * pricePerGBMonth * (periodSec / SECONDS_PER_MONTH)));

/**
 * What the video is worth now: its future earnings, falling by `yearlyDecay`
 * each year after `firstYear`, discounted at `discountRate`, plus whatever the
 * creator values it at beyond money. Earnings already made are not at risk.
 */
export function videoValue(o: { nextYearEarnings: number; yearlyDecay: number; discountRate: number; extra?: number; years?: number }): number {
  let v = o.extra ?? 0;
  for (let t = 0; t < (o.years ?? 50); t++) v += (o.nextYearEarnings * (1 - o.yearlyDecay) ** t) / (1 + o.discountRate) ** (t + 1);
  return v;
}

/**
 * A single payment that keeps a video stored for good: the yearly cost,
 * falling as storage gets cheaper (`priceDecline` a year), discounted:
 * c × Σ ((1-g)/(1+d))^t = c × (1+d) / (d+g).
 */
export const oneTimePrice = (o: { annualCost: number; priceDecline: number; discountRate: number }) =>
  (o.annualCost * (1 + o.discountRate)) / (o.discountRate + o.priceDecline);

export interface Layout {
  n: number;
  k: number;
  label: string;
}

export const LAYOUTS: Layout[] = [
  { n: 1, k: 1, label: 'one copy (no backup)' },
  { n: 2, k: 1, label: '2 full copies' },
  { n: 3, k: 1, label: '3 full copies' },
  { n: 6, k: 4, label: '6 pieces, any 4' },
  { n: 10, k: 6, label: '10 pieces, any 6' },
  { n: 16, k: 10, label: '16 pieces, any 10' },
  { n: 30, k: 20, label: '30 pieces, any 20' },
];

export interface PlanInput {
  sizeBytes: number;
  pricePerGBMonth: number;
  monthlyChurn: number;
  /** The longest a vanished host goes unnoticed (annualLoss). */
  checkDays: number;
  /** From noticing a lost piece to its replacement being in place. */
  repairDays: number;
  /** The video's value (videoValue), in the same unit as the price. */
  value: number;
  /** Loss chance per year without any backup (e.g. the creator's own mirror). */
  baselineLoss?: number;
  priceDecline?: number;
  discountRate?: number;
  /**
   * How often each host is paid, and what each payment costs in fees besides.
   * A payment is a whole unit at least, so for small pieces these decide the
   * cost, and "more, smaller pieces" does not always win. Without them, the
   * cost is of the storage alone.
   */
  payment?: { everyDays: number; fee: number };
}

export interface PlanRow extends Layout {
  storage: number;
  loss: number;
  cost: number;
  /** Expected loss avoided per year, against the baseline. */
  avoided: number;
  worth: boolean;
  oneTime: number;
}

/** Every layout, costed; the baseline is one copy at the same churn unless given. */
export function plan(o: PlanInput, layouts = LAYOUTS): PlanRow[] {
  const model = { monthlyChurn: o.monthlyChurn, checkDays: o.checkDays, repairDays: o.repairDays };
  const baseline = o.baselineLoss ?? annualLoss({ n: 1, k: 1, ...model });
  return layouts.map((l) => {
    const loss = l.n === 1 && o.baselineLoss !== undefined ? baseline : annualLoss({ ...l, ...model });
    const cost = l.n === 1 ? 0 : !o.payment ? annualCost({ ...l, sizeBytes: o.sizeBytes, pricePerGBMonth: o.pricePerGBMonth }) : l.n * (365 / o.payment.everyDays) * (periodPrice(o.sizeBytes / l.k, o.pricePerGBMonth, o.payment.everyDays * 86_400) + o.payment.fee);
    const avoided = Math.max(0, baseline - loss) * o.value;
    return {
      ...l,
      storage: l.n / l.k,
      loss,
      cost,
      avoided,
      worth: l.n > 1 && avoided > cost,
      oneTime: oneTimePrice({ annualCost: cost, priceDecline: o.priceDecline ?? 0.1, discountRate: o.discountRate ?? 0.05 }),
    };
  });
}

/** The cheapest layout whose yearly loss is at most `target`. */
export function cheapestFor(rows: PlanRow[], target: number): PlanRow | undefined {
  return rows.filter((r) => r.n > 1 && r.loss <= target).sort((a, b) => a.cost - b.cost || a.n - b.n)[0];
}

// ---- endowments (lib/endowment.ts): paying for years up front, in locked ecash

const popcount = (n: number) => {
  let c = 0;
  for (let x = n; x > 0; x = Math.floor(x / 2)) c += x % 2;
  return c;
};

/** The mint's input fee for spending `proofCount` proofs in one swap (NUT-02: rounded up per swap). */
export const swapFee = (proofCount: number, feePpk: number) => Math.ceil((proofCount * feePpk) / 1000);

/** What is left of `amount` (in power-of-two proofs) after `swaps` swaps, each paying the input fee. */
export function afterSwaps(amount: number, feePpk: number, swaps = 1): number {
  let a = amount;
  for (let i = 0; i < swaps; i++) a = a - swapFee(popcount(a), feePpk);
  return a;
}

/** The smallest amount to lock so the payee nets at least `net` after `swaps` swaps (1: its claim; 2: a redirect, then a claim). */
export function grossFor(net: number, feePpk: number, swaps = 1): number {
  for (let a = net; ; a++) if (afterSwaps(a, feePpk, swaps) >= net) return a;
}

/**
 * What an endowment locks to keep a backup for `years`, against the
 * calculator's one-time price. The calculator discounts future payments at
 * `discountRate` (money set aside earns it) and lets them fall by
 * `priceDecline` a year (storage gets cheaper). Locked ecash does neither: it
 * earns nothing, and each period's amount is fixed when it is locked, so the
 * endowment pays today's price every period, plus a mint fee for every claim
 * (and a margin for one redirect, if `movable`), plus the auditors.
 */
export function endowmentCost(o: {
  annualCost: number;
  years: number;
  periodsPerYear: number;
  hosts: number;
  auditors: number;
  /** Each auditor's net fee per period. */
  auditorFee: number;
  feePpk: number;
  movable?: boolean;
  priceDecline?: number;
  discountRate?: number;
}) {
  const periods = Math.round(o.years * o.periodsPerYear);
  // One host's price per period: at least one whole unit (GAPS D12).
  const price = Math.max(1, Math.ceil(o.annualCost / o.periodsPerYear / o.hosts));
  const hostSlot = grossFor(price, o.feePpk, o.movable === false ? 1 : 2);
  const auditorSlot = o.auditorFee > 0 ? grossFor(o.auditorFee, o.feePpk) : 0;
  const storage = periods * o.hosts * price;
  const locked = periods * (o.hosts * hostSlot + o.auditors * auditorSlot);
  return {
    periods,
    /** What the hosts are paid, at today's price, for the whole term. */
    storage,
    /** Mint fees and the margin to move a payment once. */
    fees: periods * o.hosts * (hostSlot - price),
    auditors: periods * o.auditors * auditorSlot,
    locked,
    /** The calculator's "once, for good" (a perpetuity, earning `discountRate`, prices falling). */
    calculator: oneTimePrice({ annualCost: o.annualCost, priceDecline: o.priceDecline ?? 0.1, discountRate: o.discountRate ?? 0.05 }),
    /** The same perpetuity if the money earns nothing (ecash): annualCost × 1 / priceDecline. Only reachable if hosts accept falling amounts. */
    calculatorNoInterest: oneTimePrice({ annualCost: o.annualCost, priceDecline: o.priceDecline ?? 0.1, discountRate: 0 }),
  };
}
