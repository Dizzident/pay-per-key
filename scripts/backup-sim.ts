/**
 * How safe are paid backups, really?
 *
 *   npx tsx scripts/backup-sim.ts [--trials 100000] [--live-periods 60]
 *
 * Part 1, Monte Carlo (no network): years of a video stored as n pieces
 * (any k rebuild it). Hosts vanish at random; a loss is noticed only at the
 * next check, and the repair takes time. Compared with the formula the
 * calculator uses. Then correlated failure: one operator running many hosts.
 *
 * Part 2, live (real hosts, real channel payments on the test mint, time
 * compressed so one period is one second): checks, payments, a cheating
 * host, hosts vanishing, repairs, and a restore at the end.
 */
import { parseArgs } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { generateSecretKey } from 'nostr-tools/pure';
import { annualLoss } from '../src/lib/backup-math.ts';
import { bytesToHex } from '../src/lib/iso.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KIND, RelayPool, parseStorageOffer } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { BackupAgent, restore } from '../src/tube/backup.ts';

const { values: a } = parseArgs({ options: { trials: { type: 'string', default: '100000' }, 'live-periods': { type: 'string', default: '60' }, mint: { type: 'string', default: 'http://127.0.0.1:3338' } } });
const TRIALS = Number(a.trials);

// ------------------------------------------------------------------ part 1: Monte Carlo

interface Scenario {
  n: number;
  k: number;
  monthlyChurn: number;
  checkDays: number;
  repairDelayDays: number;
  /** Correlated failure: a share of all hosts belongs to one operator, which can fail as a whole. */
  bigOperator?: { share: number; monthlyChurn: number; spread: boolean };
}

const rate = (monthly: number) => -Math.log(1 - monthly) / 30; // per day
const expo = (r: number) => -Math.log(1 - Math.random()) / r;

/** One video-year; true if the video was lost. */
function year(s: Scenario): boolean {
  const hostRate = rate(s.monthlyChurn);
  const big = s.bigOperator;
  // Per slot: when its host fails, whether it is with the big operator, and (if dead) when it is replaced.
  const failAt: number[] = [];
  const onBig: boolean[] = [];
  const repairAt: number[] = [];
  let bigUsed = false;
  const assign = (i: number, now: number) => {
    failAt[i] = now + expo(hostRate);
    // Careless placement: any host might be the big operator's. Spread: at most one piece with it.
    onBig[i] = !!big && (big.spread ? !bigUsed && Math.random() < big.share : Math.random() < big.share);
    if (onBig[i]) bigUsed = true;
    repairAt[i] = Infinity;
  };
  for (let i = 0; i < s.n; i++) assign(i, 0);
  let bigFail = big ? expo(rate(big.monthlyChurn)) : Infinity;
  let alive = s.n;
  for (;;) {
    // Next event: a host failure, the big operator failing, or a repair finishing.
    let t = bigFail;
    let kind: 'big' | 'fail' | 'repair' = 'big';
    let slot = -1;
    for (let i = 0; i < s.n; i++) {
      if (repairAt[i] === Infinity && failAt[i]! < t) [t, kind, slot] = [failAt[i]!, 'fail', i];
      if (repairAt[i]! < t) [t, kind, slot] = [repairAt[i]!, 'repair', i];
    }
    if (t > 365) return false;
    const kill = (i: number) => {
      alive--;
      if (onBig[i]) bigUsed = false;
      // Noticed at the next check, replaced after the repair delay.
      repairAt[i] = Math.ceil(t / s.checkDays) * s.checkDays + s.repairDelayDays;
      failAt[i] = Infinity;
    };
    if (kind === 'big') {
      for (let i = 0; i < s.n; i++) if (onBig[i] && repairAt[i] === Infinity) kill(i);
      bigFail = t + expo(rate(big!.monthlyChurn));
    } else if (kind === 'fail') kill(slot);
    else {
      if (alive < s.k) return true; // too late: not enough pieces left to rebuild from
      assign(slot, t);
      alive++;
    }
    if (alive < s.k) return true;
  }
}

function simulate(s: Scenario, trials = TRIALS) {
  let lost = 0;
  for (let i = 0; i < trials; i++) if (year(s)) lost++;
  return lost / trials;
}
const fmt = (p: number) => (p === 0 ? `0 (< ${(3 / TRIALS).toExponential(0)})` : p.toExponential(2));

console.log(`Part 1: ${TRIALS.toLocaleString()} simulated years per row\n`);
/** The first, simpler formula: loss only if more than n - k hosts fail inside one fixed block of `window` days. */
function blockFormula(n: number, k: number, churn: number, window: number) {
  const q = 1 - (1 - churn) ** (window / 30);
  let p = 0;
  for (let i = n - k + 1; i <= n; i++) {
    let c = 1;
    for (let j = 1; j <= i; j++) c = (c * (n - i + j)) / j;
    p += c * q ** i * (1 - q) ** (n - i);
  }
  return 1 - (1 - p) ** (365 / window);
}

console.log('Independent hosts. A lost piece is noticed at the next check and replaced after the repair time.\n');
console.log('| host churn | layout | check every | repair takes | simulated loss / year (losses seen) | model used by the calculator | first formula (fixed blocks of check + repair) |');
console.log('|---|---|---|---|---|---|---|');
for (const churn of [0.2, 0.05]) {
  for (const [n, k] of [[1, 1], [2, 1], [3, 1], [6, 4], [10, 6]] as const) {
    for (const [check, delay] of [[7, 1], [1, 0.5]] as const) {
      if (n === 1 && check === 1) continue;
      const sim = simulate({ n, k, monthlyChurn: churn, checkDays: check, repairDelayDays: delay });
      const model = annualLoss({ n, k, monthlyChurn: churn, checkDays: check, repairDays: delay });
      console.log(`| ${churn * 100}%/month | ${n === 1 ? 'one copy' : `${n} pieces, any ${k}`} | ${check} d | ${delay} d | ${fmt(sim)} (${Math.round(sim * TRIALS)}) | ${model.toExponential(2)} | ${blockFormula(n, k, churn, check + delay).toExponential(2)} |`);
    }
  }
}

console.log('\nCorrelated failure: one operator runs 30% of all hosts and goes down as a whole 5% of months; hosts churn 5%/month; checks weekly, repairs take a day.\n');
console.log('| layout | pieces placed anywhere | at most one piece per operator |');
console.log('|---|---|---|');
for (const [n, k] of [[3, 1], [6, 4], [10, 6]] as const) {
  const base = { n, k, monthlyChurn: 0.05, checkDays: 7, repairDelayDays: 1 };
  const careless = simulate({ ...base, bigOperator: { share: 0.3, monthlyChurn: 0.05, spread: false } });
  const spread = simulate({ ...base, bigOperator: { share: 0.3, monthlyChurn: 0.05, spread: true } });
  console.log(`| ${n} ${k === 1 ? 'full copies' : `pieces, any ${k}`} | ${fmt(careless)} | ${fmt(spread)} |`);
}

// ------------------------------------------------------------------ part 2: live

const PERIODS = Number(a['live-periods']);
const MINT = a.mint!;
const newSk = () => bytesToHex(generateSecretKey());

/**
 * One live run. Each period each host holding a piece vanishes with
 * probability `vanish`; if `joins`, a new host starts in its place (as on a
 * network where operators come and go), otherwise the pool shrinks.
 */
async function live(joins: boolean, vanish: number) {
  console.log(`\n${joins ? 'A: hosts leave and new ones join' : 'B: hosts leave and nobody joins'} (${PERIODS} periods of 1 s, 12 hosts, 6 pieces any 4 rebuild, ${vanish * 100}% of hosts holding a piece vanish each period, one host cheats at period 10)\n`);
  const root = await mkdtemp(join(tmpdir(), 'ppk-backup-sim-'));
  const relay = await startRelay({ name: 'relay' });
  const pool = new RelayPool([relay.url]);
  let made = 0;
  const host = () =>
    startSeeder({
      name: `Host ${made}`, dir: join(root, `h${made++}`), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, price: 1,
      relays: new RelayPool([relay.url]), seedOnDemand: false, checkMs: 3_600_000, storage: { pricePerGBMonth: 10, periodSec: 1, graceSec: 3 },
    });
  const hosts = await Promise.all(Array.from({ length: 12 }, host));
  const all = [...hosts];
  const blobs = Array.from({ length: 5 }, () => new Uint8Array(randomBytes(400_000)));
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(1000);
  const payer = await ChannelPayer.load(wallet);
  let period = 0;
  const offers = () => pool.query([{ kinds: [KIND.storageOffer] }]).then((r) => r.events.map(parseStorageOffer).filter((x) => !!x).filter((o) => hosts.some((h) => h.url === o.url)));
  const say = (m: string) => console.log(`  [${String(period).padStart(3)}] ${m}`);
  const agent = await BackupAgent.create({
    blobs, manifestSha256: createHash('sha256').update(blobs[0]!).digest('hex'), title: 'Live test', k: 4, n: 6, offers: await offers(), mint: MINT, unit: 'sat', payer, samples: 16,
    log: (m) => say(m.replace('backup of "Live test": ', '')),
  });
  let vanished = 0;
  for (period = 1; period <= PERIODS; period++) {
    await new Promise((r) => setTimeout(r, 1000));
    for (const h of [...hosts]) {
      if ((h.storage?.pieces().length ?? 0) > 0 && Math.random() < vanish) {
        vanished++;
        await h.storage!.wipe();
        await h.close();
        hosts.splice(hosts.indexOf(h), 1);
        say(`${h.url} vanished with its piece${joins ? '; a new host joins' : ''}`);
        if (joins) {
          const n = await host();
          hosts.push(n);
          all.push(n);
        }
      }
    }
    if (period === 10) {
      const h = hosts.find((x) => (x.storage?.pieces().length ?? 0) > 0)!;
      await h.storage!.corrupt(h.storage!.pieces()[0]!.sha256, 0.1);
      say(`${h.url} silently damaged 10% of its piece and keeps answering`);
    }
    await agent.check();
    await agent.repair(await offers(), MINT, 'sat');
  }
  const r = agent.report;
  const back = await restore(agent.descriptor).then((m) => blobs.every((b) => Buffer.from(m.get(createHash('sha256').update(b).digest('hex')) ?? []).equals(b)), () => false);
  const mintCalls = all.reduce((t, h) => t + h.stats.mintRedemptions, 0);
  await payer.settle();
  console.log(`\n${vanished} hosts vanished; ${r.checks} checks, ${r.failedChecks} failed; ${r.repairs} repairs; ${r.spent} sat paid for ${r.spent} proven host-periods (failed checks are not paid)`);
  console.log(`restore at the end: ${back ? 'every blob byte-identical' : 'FAILED: the video is lost'}; pieces still held: ${r.pieces.filter((p) => p.state === 'ok').length} of 6`);
  console.log(`mint calls by the hosts while being paid: ${mintCalls}`);
  for (const h of hosts) await h.close();
  pool.close();
  await relay.close();
  await rm(root, { recursive: true, force: true });
}

if (PERIODS > 0) {
  console.log('\nPart 2: live, with real hosts and channel payments; one period is one second (in practice it would be a day or a week)');
  await live(true, 0.03);
  await live(false, 0.03);
}
process.exit(0);
