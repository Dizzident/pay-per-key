/**
 * What an hour of watching costs to deliver, on today's public prices, and so
 * the least that can be charged (docs/COSTS.md). Prices are inputs, below:
 * change them and run again.
 *
 * Usage: tsx scripts/cost-model.ts [--btc 50000]
 */
import { parseArgs } from 'node:util';
const { values: a } = parseArgs({ options: { btc: { type: 'string', default: '50000' } } });
const SAT = Number(a.btc) / 1e8; // $ per sat

// Prices, December 2026 (sources in docs/COSTS.md).
const EGRESS = { 'cheap server ($1.20/TB)': 1.2 / 1000, 'budget CDN ($5/TB)': 5 / 1000 }; // $ per GB sent
// Assumed, not sourced: a small server core at $5 a month, busy a third of the time.
const CORE_SECOND = 5 / (30.4 * 86_400) / 0.33;

// Measured here (docs/PERFORMANCE.md).
const PADDING = 1.019; // OHTTP on large segments
const RELAY_CPU_S_PER_GB = 4; // 4 ms per MB
const SEGMENTS = 900; // an hour in 4-second segments
const KEY_CPU_S = SEGMENTS * 0.37e-3;
const MINT_CPU_S = { 'a token per key (default)': 14.6, 'a channel per viewing': 1.6 };

const QUALITY = { '480p, 1 Mbit/s': 1, '720p, 2.5 Mbit/s': 2.5, '1080p, 5 Mbit/s': 5 };

const rows = [];
for (const [q, mbit] of Object.entries(QUALITY))
  for (const [e, perGb] of Object.entries(EGRESS))
    for (const [mode, mintS] of Object.entries(MINT_CPU_S)) {
      const gb = (mbit * 3600) / 8 / 1000;
      const sent = gb * PADDING * 2 * perGb; // paid twice: host to relay, relay to viewer
      const cpu = (gb * PADDING * RELAY_CPU_S_PER_GB + KEY_CPU_S + mintS) * CORE_SECOND;
      const total = sent + cpu;
      rows.push({ quality: q, bandwidth: e, payment: mode, 'GB': gb.toFixed(2), 'bandwidth $': sent.toFixed(5), 'CPU $': cpu.toFixed(5), 'total $/hour': total.toFixed(4), 'sat/hour': (total / SAT).toFixed(1), 'msat/segment': ((total / SAT / SEGMENTS) * 1000).toFixed(1) });
    }
console.log(`1 sat = $${SAT.toFixed(5)}`);
console.table(rows);

// Fees a mint takes, on top: its input fee is rounded up to a whole unit per swap.
const swaps = 57 * 4; // an hour of 16-key channels: open, close, and both sweeps
console.log(`mint fees an hour, 16-key channels, mint charging 100 ppk: at least ${swaps} sat ($${(swaps * SAT).toFixed(3)}) on a sat mint; ${swaps} msat ($${((swaps / 1000) * SAT).toFixed(5)}) on a msat mint; 0 on a fee-free one`);
for (const p of [0.45, 0.05, 0.02, 0.01]) console.log(`charging $${p}/hour = ${(p / SAT).toFixed(0)} sat/hour = ${((p / SAT / SEGMENTS) * 1000).toFixed(0)} msat/segment`);
