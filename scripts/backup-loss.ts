/**
 * The chance of losing a backed-up video, with the assumptions of BACKUPS.md
 * taken away one at a time (docs/BACKUPS_INVESTIGATION.md).
 *
 *   npx tsx scripts/backup-loss.ts [--trials 1000000]
 *
 * 1. Noticing. The model (lib/backup-math.ts) and scripts/backup-sim.ts say a
 *    vanished host is noticed at the next check. The agent marks a host that
 *    does not answer lost only after two checks in a row (`unreachableLimit`,
 *    backup.ts), so it takes one to two intervals, not nought to one. An
 *    exact chain for that rule, checked against a Monte Carlo; then other
 *    rules.
 * 2. One operator. What the layout is worth when all pieces, or a share of
 *    them, are with someone who fails as a whole.
 * 3. A copy of the creator's own.
 * 4. How much redundancy an operator with a share of the market forces.
 * 5. One missed check. Hosts delete a piece two periods after its last payment;
 *    the agent, turned away once, asks again two periods and a few seconds
 *    after it. Who is first depends on the timers alone (measured with real
 *    hosts in test/backup-attacks.test.ts, "one missed check").
 */
import { parseArgs } from 'node:util';
import { annualLoss } from '../src/lib/backup-math.ts';

const { values: a } = parseArgs({ options: { trials: { type: 'string', default: '1000000' } } });
const TRIALS = Number(a.trials);

const LAYOUTS = [[2, 1], [3, 1], [6, 4], [10, 6], [16, 10], [30, 20]] as const;
const perDay = (monthly: number) => -Math.log(1 - monthly) / 30;
const name = (n: number, k: number) => (k === 1 ? `${n} copies` : `${n}, any ${k}`);
const odds = (p: number) => (p >= 0.01 ? `${(p * 100).toFixed(p >= 0.1 ? 0 : 1)}%` : p > 0 ? `1 in ${Number((1 / p).toPrecision(2)).toLocaleString('en-US')}` : 'none seen');

function binom(n: number, i: number) {
  let r = 1;
  for (let j = 1; j <= i; j++) r = (r * (n - i + j)) / j;
  return r;
}
const pmf = (n: number, p: number) => Array.from({ length: n + 1 }, (_, i) => binom(n, i) * p ** i * (1 - p) ** (n - i));

/**
 * The agent's rule for a host that stops answering: a first missed check, then
 * a second one, then the repair (`repairDays` later). State after a check: x
 * pieces that missed one check, y being repaired. As annualLoss otherwise.
 */
export function annualLossTwoStrikes(o: { n: number; k: number; monthlyChurn: number; checkDays: number; repairDays: number; days?: number }): number {
  const m = o.n - o.k + 1;
  const lambda = perDay(o.monthlyChurn);
  let state = new Map<string, number>([['0,0', 1]]);
  let lost = 0;
  const d = Math.min(o.repairDays, o.checkDays);
  const qd = 1 - Math.exp(-lambda * d);
  const qr = 1 - Math.exp(-lambda * (o.checkDays - d));
  for (let i = 0; i < Math.round((o.days ?? 365) / o.checkDays); i++) {
    const next = new Map<string, number>();
    for (const [key, p] of state) {
      const [x, y] = key.split(',').map(Number) as [number, number];
      const up = o.n - x - y;
      pmf(up, qd).forEach((pa, a) => {
        if (x + y + a >= m) return void (lost += p * pa);
        const pc = pmf(y, qr); // the y replacements, once in place
        pmf(up - a, qr).forEach((pb, b) =>
          pc.forEach((pw, c) => {
            const w = p * pa * pb * pw;
            if (x + a + b + c >= m) lost += w;
            else next.set(`${a + b + c},${x}`, (next.get(`${a + b + c},${x}`) ?? 0) + w);
          }),
        );
      });
    }
    state = next;
  }
  return lost;
}

/** Monte Carlo of the same: hosts fail at random; replaced `strikes` checks later plus the repair time. */
function simulate(o: { n: number; k: number; monthlyChurn: number; checkDays: number; repairDays: number; strikes: number }, trials: number) {
  const lambda = perDay(o.monthlyChurn);
  let lost = 0;
  const fail = new Float64Array(o.n);
  const back = new Float64Array(o.n);
  for (let t = 0; t < trials; t++) {
    for (let i = 0; i < o.n; i++) {
      fail[i] = -Math.log(1 - Math.random()) / lambda;
      back[i] = Infinity;
    }
    let down = 0;
    for (;;) {
      let at = Infinity;
      let who = -1;
      let isFail = false;
      for (let i = 0; i < o.n; i++) {
        if (back[i] === Infinity) {
          if (fail[i]! < at) [at, who, isFail] = [fail[i]!, i, true];
        } else if (back[i]! < at) [at, who, isFail] = [back[i]!, i, false];
      }
      if (at > 365) break;
      if (isFail) {
        down++;
        if (o.n - down < o.k) {
          lost++;
          break;
        }
        back[who] = (Math.floor(at / o.checkDays) + o.strikes) * o.checkDays + o.repairDays;
      } else {
        down--;
        back[who] = Infinity;
        fail[who] = at - Math.log(1 - Math.random()) / lambda;
      }
    }
  }
  return lost / trials;
}

const base = { monthlyChurn: 0.05, checkDays: 7, repairDays: 1 };
console.log('1. Hosts fail independently, 5% a month; weekly checks; a repair takes a day. Chance of losing the video in a year.\n');
console.log(`| layout | BACKUPS.md | noticed as the agent does (two missed checks) | the same, simulated (${TRIALS.toLocaleString('en-US')} years; losses seen) | times worse |`);
console.log('|---|---|---|---|---|');
for (const [n, k] of LAYOUTS) {
  const doc = annualLoss({ n, k, ...base });
  const real = annualLossTwoStrikes({ n, k, ...base });
  const sim = simulate({ n, k, ...base, strikes: 2 }, TRIALS);
  console.log(`| ${name(n, k)} | ${odds(doc)} | ${odds(real)} | ${odds(sim)} (${Math.round(sim * TRIALS)}) | ${(real / doc).toFixed(0)} |`);
}
const again = simulate({ n: 6, k: 4, ...base, strikes: 1 }, TRIALS);
console.log(`\n(Control: the same simulation, noticing at the next check, 6 any 4: ${odds(again)}, against the model's ${odds(annualLoss({ n: 6, k: 4, ...base }))}.)`);

console.log('\n   How soon a vanished host is replaced decides the rest. Simulated as above (losses seen); a repair takes a day:\n');
console.log('| the agent looks | counts a silent host as lost | 3 copies | 6, any 4 | 10, any 6 |');
console.log('|---|---|---|---|---|');
for (const [every, after, checkDays, strikes, extra] of [
  ['every week', 'at the second look, a week later (today)', 7, 2, 0],
  ['every week', 'at once (what BACKUPS.md assumes)', 7, 1, 0],
  ['every week, then hourly', 'after a day of silence', 7, 1, 1],
  ['every day', 'after a day of silence', 1, 2, 0],
  ['every day', 'after three days of silence', 1, 4, 0],
] as const) {
  const cell = (n: number, k: number) => {
    const x = simulate({ n, k, monthlyChurn: base.monthlyChurn, checkDays, repairDays: base.repairDays + extra, strikes }, TRIALS);
    return `${odds(x)} (${Math.round(x * TRIALS)})`;
  };
  console.log(`| ${every} | ${after} | ${cell(3, 1)} | ${cell(6, 4)} | ${cell(10, 6)} |`);
}

console.log('\n2. The same layouts when one operator has all the pieces, and fails as a whole as often as any host (5% a month):\n');
const op = 1 - 0.95 ** (365 / 30);
console.log(`   any layout: ${odds(op)} a year; an operator that fails once in ten years: ${odds(1 - Math.exp(-0.1))}.\n`);

console.log('   Pieces placed at random in a market where one operator has a share of the offers: chance that it gets enough of one video to lose it alone.\n');
const tail = (n: number, need: number, s: number) => pmf(n, s).slice(need).reduce((t, p) => t + p, 0);
const placed = [...LAYOUTS, [10, 4]] as const;
console.log(`| share of the market | ${placed.map(([n, k]) => name(n, k)).join(' | ')} |`);
console.log(`|---|${placed.map(() => '---').join('|')}|`);
for (const s of [0.05, 0.1, 0.2, 0.3, 0.5]) console.log(`| ${s * 100}% | ${placed.map(([n, k]) => odds(tail(n, n - k + 1, s))).join(' | ')} |`);

console.log('\n3. A copy of the creator’s own as well (a disk that fails 5% of years; either side is put back from the other within the time shown).\n');
/** Two ways to lose it: the network goes while the own copy is out, or the own copy while the network is out. */
const both = (netPerDay: number, netOut: number, ownYear: number, ownOut: number) => {
  const own = -Math.log(1 - ownYear) / 365;
  return 1 - Math.exp(-365 * netPerDay * own * (netOut + ownOut));
};
console.log('| the paid hosts are | without an own copy | with one (missed twice, back in 12 days on average) | with one (looked at again within the hour, back in 5) |');
console.log('|---|---|---|---|');
for (const [label, monthly] of [['one operator, failing 5% of months', 0.05], ['one operator, failing 20% of months', 0.2]] as const)
  console.log(`| ${label} | ${odds(1 - (1 - monthly) ** (365 / 30))} | ${odds(both(perDay(monthly), 11.5, 0.05, 7))} | ${odds(both(perDay(monthly), 4.5, 0.05, 7))} |`);

console.log('\n4. What it takes to be safe from an operator with a share of the market, pieces placed at random: least storage for a chance under 1 in 1,000 (and 1 in 100) that it holds enough to lose the video.\n');
console.log('| share | hosts | under 1 in 1,000 | under 1 in 100 |');
console.log('|---|---|---|---|');
const least = (n: number, s: number, eps: number) => {
  for (let k = n; k >= 1; k--) if (tail(n, n - k + 1, s) < eps) return `any ${k}: ${(n / k).toFixed(1)}×`;
  return 'not with this many';
};
for (const s of [0.1, 0.2, 0.3]) for (const n of [6, 10, 20, 30, 60]) console.log(`| ${s * 100}% | ${n} | ${least(n, s, 1e-3)} | ${least(n, s, 1e-2)} |`);

console.log('\n5. One check (or payment) that does not get through, with the default timers: the agent looks every 5 s, hosts clear up every 5 s. Chance that at least 3 hosts of a 6-any-4 backup have deleted their piece by the time it asks again:\n');
/** Chance that at least 3 of 6 hosts clear up first. `paidAfter`: seconds from the start of a check to its payment. */
function race(paidAfter: number, trials = 400_000) {
  let lost = 0;
  for (let t = 0; t < trials; t++) {
    const back = 5 * Math.random() + 5 * Math.random(); // seconds past two periods: each look comes up to 5 s after it is due
    let gone = 0;
    for (let i = 0; i < 6; i++) if (paidAfter + 5 * Math.random() < back) gone++;
    if (gone >= 3) lost++;
  }
  return lost / trials;
}
console.log('| a payment lands, after its check began | the video is lost | in a year of weekly checks, if 1 in 1,000 is missed | 1 in 100 | 1 in 20 |');
console.log('|---|---|---|---|---|');
for (const sec of [0.5, 1, 2]) {
  const r = race(sec);
  console.log(`| ${sec} s | ${(r * 100).toFixed(0)}% | ${[1e-3, 1e-2, 0.05].map((q) => odds(1 - (1 - q * r) ** 52)).join(' | ')} |`);
}
