/**
 * An endowment is fixed in sats when it is locked; a host's costs are in
 * dollars. What would have happened to one started in any month since 2014?
 *
 *   npx tsx scripts/backup-money.ts
 *
 * Bitcoin in US dollars on the first day of each month (blockchain.com's
 * market-price chart, fetched 2026-12-25).
 * The host is paid the same number of sats every month and its costs stay the
 * same in dollars. A backtest, not a forecast: bitcoin rose more than a
 * hundredfold over these years, which flatters every long term here.
 */
const USD: Record<number, number[]> = {
  2014: [732, 803, 553, 457, 452, 626, 639, 582, 479, 390, 338, 376],
  2015: [321, 219, 254, 244, 236, 228, 262, 284, 230, 236, 310, 377],
  2016: [431, 368, 437, 415, 449, 532, 668, 624, 571, 608, 697, 742],
  2017: [965, 964, 1191, 1073, 1355, 2298, 2477, 2863, 4733, 4354, 6416, 9988],
  2018: [13796, 10204, 10332, 6938, 9240, 7490, 6409, 7735, 7019, 6611, 6339, 4014],
  2019: [3738, 3445, 3850, 4114, 5270, 8554, 10738, 10085, 9601, 8308, 9148, 7558],
  2020: [7168, 9334, 8531, 6428, 8629, 9451, 9134, 11344, 11660, 10778, 13810, 19710],
  2021: [28983, 33136, 45114, 58735, 57797, 37311, 35047, 41659, 47156, 43758, 61373, 57026],
  2022: [46250, 38522, 43226, 45539, 37661, 31776, 19866, 23326, 20048, 19427, 20499, 17171],
  2023: [16527, 23134, 23128, 28480, 29264, 27214, 30472, 29228, 25933, 26970, 34662, 37712],
  2024: [42250, 42557, 61172, 71332, 60603, 67485, 62676, 64622, 58969, 63324, 70219, 96450],
  2025: [93407, 102406, 84380, 82531, 94206, 104655, 107130, 115754, 108235, 114035, 109553, 90376],
  2026: [87494, 78586, 67006, 68217, 76286, 73571, 58534, 62811, 78550, 83571, 77437, 59528],
};
const LAST = 49347; // 25 December 2026 (CoinGecko)
const p = Object.values(USD).flat();
const month = (i: number) => `${2014 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
const quantile = (x: number[], q: number) => [...x].sort((a, b) => a - b)[Math.min(x.length - 1, Math.floor(q * x.length))]!;

console.log('Fixed sats a month, costs fixed in dollars. "Below cost" means the pay fell under the cost it was set to cover.\n');
console.log('| term | started | starts | below cost at some point | below half of it | lock this many times today’s price to have covered 9 starts in 10 | all starts | worst start |');
console.log('|---|---|---|---|---|---|---|---|');
for (const years of [1, 3, 5])
  for (const from of [2014, 2020]) {
    const low: { r: number; i: number }[] = [];
    for (let i = (from - 2014) * 12; i + years * 12 < p.length; i++) low.push({ i, r: Math.min(...p.slice(i, i + years * 12 + 1)) / p[i]! });
    const share = (f: number) => `${Math.round((100 * low.filter((x) => x.r < f).length) / low.length)}%`;
    const worst = low.reduce((a, b) => (b.r < a.r ? b : a));
    console.log(`| ${years} year${years > 1 ? 's' : ''} | since ${from} | ${low.length} | ${share(0.999)} | ${share(0.5)} | ${(1 / quantile(low.map((x) => x.r), 0.1)).toFixed(1)}× | ${(1 / worst.r).toFixed(1)}× | ${month(worst.i)}: down to ${Math.round(100 * worst.r)}% |`);
  }

const start = USD[2025]![7]!;
const disk = 48.7 / 23.1; // a new 12 TB drive in the US, $ per TB, July 2025 to December 2026 (pcserverandparts.com, from PCPartPicker)
console.log(`\nThe last such case: sats fixed in August 2025 ($${start} a bitcoin) bought ${Math.round((100 * LAST) / start)}% of the same dollars on 25 December 2026 ($${LAST}).`);
console.log(`Over about the same months the drives themselves went up ${disk.toFixed(1)}×, so in disks they bought ${Math.round((100 * LAST) / start / disk)}%.`);

console.log('\nThe calculator’s "once, for good" price, in years of today’s cost, c × (1 + d) / (d + g):\n');
console.log('| storage gets cheaper by, a year | money earns 5% (the calculator’s default) | 0% (ecash) |');
console.log('|---|---|---|');
for (const g of [0.3, 0.1, 0.05, 0.005, 0]) console.log(`| ${g * 100}% | ${(1.05 / (0.05 + g)).toFixed(0)} | ${g ? (1 / g).toFixed(0) : 'no sum is enough'} |`);
