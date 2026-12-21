/**
 * Does the storage market work at scale? A year, one step per day, no network.
 *
 *   npx tsx scripts/market-sim.ts [--seed 1] [--days 365]
 *
 * Hosts price by their supply curve (lib/market.ts): floor = their cost,
 * ceiling 3×, rising with how full they are. New hosts join when the going
 * price is well above what it would cost them, so supply follows price.
 * Most hosts are reliable; a sixth are flaky and lose pieces often.
 *
 * Every day 20 creators back up a 0.5 GB video as 6 pieces (any 4 rebuild
 * it). Each piece is checked daily; a lost piece is rebuilt elsewhere (a
 * repair costs about 10 days of that piece's price in bandwidth and new
 * contracts). Three ways of choosing hosts are compared on the same draws:
 *   price:   cheapest list price (no memory)
 *   own:     each creator's own ledger of hosts it checked (lib/market.ts)
 *   shared:  ledgers pooled through attestations among creators who trust each other
 */
import { parseArgs } from 'node:util';
import { HostLedger, curvePrice, effectivePrice, hostFailure, type HostRecord } from '../src/lib/market.ts';

const { values: a } = parseArgs({ options: { seed: { type: 'string', default: '1' }, days: { type: 'string', default: '365' } } });
const DAYS = Number(a.days);

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
/** A uniform draw fixed by its arguments, so every policy meets the same luck (common random numbers). */
function draw(...xs: number[]) {
  let h = 2166136261;
  for (const x of xs) {
    h = Math.imul(h ^ (x >>> 0), 16777619);
    h = Math.imul(h ^ (h >>> 15), 2246822519);
  }
  h ^= h >>> 13;
  return (h >>> 0) / 2 ** 32;
}

interface Host { id: string; floor: number; capacity: number; used: number; flaky: boolean; joined: number }
interface Piece { video: number; host: string; perGBMonth: number; banned: Set<string> }
type Policy = 'price' | 'own' | 'shared';

const PIECE_GB = 0.125;
const N = 6;
const REPAIR_DAYS = 10;

function run(policy: Policy, seed: number) {
  const r = rng(seed);
  // Every policy meets the same hosts, in the same order of joining.
  const hosts: Host[] = [];
  const addHost = (day: number) => {
    const i = hosts.length;
    hosts.push({ id: `h${i}`, floor: 5 + draw(seed, i, 1) * 10, capacity: 20 + draw(seed, i, 2) * 80, used: 0, flaky: draw(seed, i, 3) < 1 / 6, joined: day });
  };
  for (let i = 0; i < 40; i++) addHost(0);
  const price = (h: Host, extra = 0) => curvePrice({ floor: h.floor, ceiling: h.floor * 3 }, (h.used + extra) / h.capacity);
  const pieces: Piece[] = [];
  const own = new Map<number, HostLedger>(); // per creator (one per video here)
  const shared = HostLedger.from(null);
  const ledgerFor = (video: number) => (policy === 'shared' ? shared : (own.get(video) ?? own.set(video, HostLedger.from(null)).get(video)!));
  const none = new Map<string, HostRecord[]>();
  let spent = 0;
  let repairs = 0;
  let lost = 0;
  let pieceDays = 0;
  let flakyPieceDays = 0;
  const priceByMonth: number[][] = [];

  const choose = (video: number, banned: Set<string>, used: Set<string>) => {
    let best: { h: Host; cost: number; p: number } | undefined;
    for (const h of hosts) {
      if (banned.has(h.id) || used.has(h.id) || h.used + PIECE_GB > h.capacity) continue;
      const p = price(h, PIECE_GB);
      // Failure chance is per daily check and a repair costs REPAIR_DAYS of price: the units agree.
      const cost = policy === 'price' ? p : effectivePrice(p, hostFailure(h.id, ledgerFor(video), none), REPAIR_DAYS);
      if (!best || cost < best.cost) best = { h, cost, p };
    }
    return best;
  };
  const place = (piece: Omit<Piece, 'host' | 'perGBMonth'>, used: Set<string>, day: number): Piece | undefined => {
    const c = choose(piece.video, piece.banned, used);
    if (!c) return undefined;
    c.h.used += PIECE_GB;
    (priceByMonth[Math.floor(day / 30)] ??= []).push(c.p);
    return { ...piece, host: c.h.id, perGBMonth: c.p };
  };

  let video = 0;
  const slot = new Map<Piece, number>();
  for (let day = 0; day < DAYS; day++) {
    // New creators.
    for (let i = 0; i < 20; i++, video++) {
      const used = new Set<string>();
      for (let j = 0; j < N; j++) {
        const p = place({ video, banned: new Set() }, used, day);
        if (p) {
          used.add(p.host);
          pieces.push(p);
          slot.set(p, j);
        }
      }
    }
    // Daily checks: a reliable host loses a piece 1 day in 1,000; a flaky one 1 in 20.
    const byVideo = new Map<number, Piece[]>();
    for (const p of pieces) (byVideo.get(p.video) ?? byVideo.set(p.video, []).get(p.video)!).push(p);
    for (const [v, ps] of byVideo) {
      const ledger = ledgerFor(v);
      for (const p of ps) {
        const h = hosts.find((x) => x.id === p.host)!;
        pieceDays++;
        if (h.flaky) flakyPieceDays++;
        spent += (p.perGBMonth * PIECE_GB) / 30;
        const failed = draw(seed, Number(h.id.slice(1)), v, slot.get(p)!, day) < (h.flaky ? 0.05 : 0.001);
        ledger.record(h.id, !failed, day);
        if (failed) {
          h.used -= PIECE_GB;
          p.banned.add(h.id);
          spent += (p.perGBMonth * PIECE_GB * REPAIR_DAYS) / 30;
          repairs++;
          const used = new Set(ps.filter((x) => x !== p).map((x) => x.host));
          const np = place(p, used, day);
          if (np) Object.assign(p, np);
          else lost++;
        }
      }
    }
    // Supply follows price: when new contracts clear well above a typical cost, hosts join.
    const recent = priceByMonth[Math.floor(day / 30)] ?? [];
    const going = recent.length ? recent.reduce((t, x) => t + x, 0) / recent.length : 0;
    if (going > 15 && draw(seed, day, 9) < Math.min(1, (going - 15) / 10)) addHost(day);
  }
  const months = priceByMonth.map((ps) => ps.reduce((t, x) => t + x, 0) / ps.length);
  void r;
  const flakyCapacity = hosts.filter((h) => h.flaky).reduce((t, h) => t + h.capacity, 0) / hosts.reduce((t, h) => t + h.capacity, 0);
  return {
    policy,
    flakyCapacity,
    hosts: hosts.length,
    full: hosts.reduce((t, h) => t + h.used, 0) / hosts.reduce((t, h) => t + h.capacity, 0),
    months,
    costPerGBMonth: (spent / pieceDays / PIECE_GB) * 30,
    repairsPer1000: (repairs / pieceDays) * 1000,
    onFlaky: flakyPieceDays / pieceDays,
    unplaced: lost,
  };
}

const SEEDS = Array.from({ length: 5 }, (_, i) => Number(a.seed) + i);
const mean = (xs: number[]) => xs.reduce((t, x) => t + x, 0) / xs.length;
const results = (['price', 'own', 'shared'] as Policy[]).map((policy) => {
  const rs = SEEDS.map((sd) => run(policy, sd));
  return {
    policy,
    flakyCapacity: mean(rs.map((x) => x.flakyCapacity)),
    hosts: mean(rs.map((x) => x.hosts)),
    full: mean(rs.map((x) => x.full)),
    months: rs[0]!.months.map((_, i) => mean(rs.map((x) => x.months[i] ?? 0))),
    costPerGBMonth: mean(rs.map((x) => x.costPerGBMonth)),
    repairsPer1000: mean(rs.map((x) => x.repairsPer1000)),
    onFlaky: mean(rs.map((x) => x.onFlaky)),
    unplaced: mean(rs.map((x) => x.unplaced)),
  };
});
console.log(`A year of a storage market: 20 videos a day (6 pieces of 0.125 GB), 40 hosts to start, a sixth of them flaky; mean of ${SEEDS.length} runs\n`);
console.log('Average price of new contracts (sat per GB-month), by month:');
console.log(`| policy | ${results[0]!.months.map((_, i) => `m${i + 1}`).join(' | ')} |`);
console.log(`|---|${results[0]!.months.map(() => '---').join('|')}|`);
for (const r of results) console.log(`| ${r.policy} | ${r.months.map((x) => x.toFixed(1)).join(' | ')} |`);
console.log('\n| policy | hosts at the end | space used | flaky share of space | pieces on flaky hosts | repairs per 1,000 piece-days | cost incl. repairs (sat per GB-month) | pieces that found no host |');
console.log('|---|---|---|---|---|---|---|---|');
for (const r of results)
  console.log(`| ${r.policy} | ${r.hosts.toFixed(0)} | ${(r.full * 100).toFixed(0)}% | ${(r.flakyCapacity * 100).toFixed(0)}% | ${(r.onFlaky * 100).toFixed(1)}% | ${r.repairsPer1000.toFixed(2)} | ${r.costPerGBMonth.toFixed(2)} | ${r.unplaced} |`);
