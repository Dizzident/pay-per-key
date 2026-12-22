/**
 * How much load one Nutshell mint takes, in the request mix the app makes
 * (docs/PERFORMANCE.md, "Mint capacity").
 *
 *   tsx scripts/bench-mint.ts --mint http://127.0.0.1:3338 --container ppk-mint
 *   tsx scripts/bench-mint.ts --mint http://127.0.0.1:3350 --container ppk-regtest-mint-a --regtest
 *
 * Phases, each at several concurrency levels for --seconds:
 *   online     one key bought in `online` mode = the viewer's send swap
 *              (1 sat plus the receiver's fee) + the key server's receive swap;
 *   restore    NUT-09 restore of fresh (unsigned) outputs, the shape of the
 *              key server's batched blocked-close checks (--batches 100,990);
 *   checkstate NUT-07 for 10 proofs.
 * Load comes from --workers processes (cashu-ts blinds and unblinds in
 * JavaScript, so one process would limit the test, not the mint). Each
 * mint request is timed at fetch(), body included; the mint container's CPU
 * is sampled with `docker stats` during each run.
 *
 * Test money only: on FakeWallet the top-ups pay themselves; with --regtest
 * they are paid over Lightning by the other regtest node.
 */
import { fork, execFileSync, type ChildProcess } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Wallet, type Proof } from '@cashu/cashu-ts';

const { values: a } = parseArgs({
  options: {
    mint: { type: 'string', default: 'http://127.0.0.1:3338' },
    container: { type: 'string', default: '' },
    regtest: { type: 'boolean', default: false },
    workers: { type: 'string', default: '8' },
    lanes: { type: 'string', default: '8' },
    levels: { type: 'string', default: '1,4,16,64' },
    seconds: { type: 'string', default: '12' },
    fund: { type: 'string', default: '1500' },
    batches: { type: 'string', default: '100,990' },
    phases: { type: 'string', default: 'online,restore,checkstate' },
    worker: { type: 'boolean', default: false },
  },
});

type Lat = Record<string, number[]>;
interface RunMsg { cmd: 'run'; phase: string; lanes: number; seconds: number; batch: number }

// ---------------- worker ----------------
if (a.worker) {
  const lat: Lat = {};
  const orig = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const t = performance.now();
    const r = await orig(input, init);
    const body = await r.arrayBuffer();
    const path = new URL(url).pathname.replace(/\/[0-9a-f-]{20,}$/, '/:id');
    (lat[path] ??= []).push(performance.now() - t);
    return new Response(body, { status: r.status, statusText: r.statusText, headers: r.headers });
  };
  const wallet = new Wallet(a.mint!, { unit: 'sat', bip39seed: randomBytes(64), secretsPolicy: 'deterministic' });
  await wallet.loadMint();
  const pools: Proof[][] = [];
  let counterHigh = 1_000_000;
  const pay = a.regtest ? (await import('../test/lib/regtest.ts')).payMintInvoice : undefined;

  // One lane at a time, retried: Nutshell on SQLite answers "database is locked" to many concurrent quotes.
  async function fund(lanes: number, amount: number) {
    for (let i = 0; i < lanes; i++) {
      for (let attempt = 0; ; attempt++) {
        try {
          const q = await wallet.createMintQuoteBolt11(amount);
          if (pay) await pay(a.mint!, q.request);
          for (let k = 0; k < 120; k++) {
            const s = await wallet.checkMintQuoteBolt11(q.quote);
            if (s.state === 'PAID') break;
            await new Promise((r) => setTimeout(r, 500));
          }
          pools[i] = await wallet.mintProofsBolt11(amount, q.quote);
          break;
        } catch (e) {
          if (attempt >= 5) throw e;
          process.send!({ log: `funding retry: ${(e as Error).message.split('\n')[0]}` });
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        }
      }
    }
  }

  async function lane(i: number, m: RunMsg, end: number, count: { ops: number; errors: number }) {
    while (performance.now() < end) {
      try {
        if (m.phase === 'online') {
          const pool = pools[i]!;
          const { keep, send } = await wallet.send(1, pool, { includeFees: true });
          const got = await wallet.receive(send);
          pools[i] = [...keep, ...got];
        } else if (m.phase === 'restore') {
          // Fresh outputs far beyond anything used: unsigned, like a clean channel's commitment outputs.
          const start = (counterHigh += m.batch);
          await wallet.restore(start, m.batch);
        } else if (m.phase === 'checkstate') {
          await wallet.checkProofsStates(pools[i]!.slice(0, 10));
        }
        count.ops++;
      } catch (e) {
        count.errors++;
        if (count.errors < 3) process.send!({ log: `${m.phase}: ${(e as Error).message}` });
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  process.on('message', async (m: { cmd: 'fund'; lanes: number; amount: number } | RunMsg | { cmd: 'exit' }) => {
    if (m.cmd === 'exit') process.exit(0);
    if (m.cmd === 'fund') {
      await fund(m.lanes, m.amount);
      process.send!({ funded: pools.length });
      return;
    }
    for (const k of Object.keys(lat)) delete lat[k];
    const count = { ops: 0, errors: 0 };
    const end = performance.now() + m.seconds * 1000;
    await Promise.all(Array.from({ length: m.lanes }, (_, i) => lane(i, m, end, count)));
    process.send!({ lat, ...count });
  });
  process.send!({ ready: true });
} else {
  // ---------------- parent ----------------
  const workers = Number(a.workers);
  const lanesPer = Number(a.lanes);
  const seconds = Number(a.seconds);
  const children: ChildProcess[] = [];
  const self = fileURLToPath(import.meta.url);
  const ask = (c: ChildProcess, msg: object) =>
    new Promise<any>((res) => {
      const on = (r: any) => {
        if (r.log) return console.log(`  worker: ${r.log}`);
        c.off('message', on);
        res(r);
      };
      c.on('message', on);
      c.send(msg);
    });
  for (let i = 0; i < workers; i++) {
    const c = fork(self, ['--worker', '--mint', a.mint!, ...(a.regtest ? ['--regtest'] : [])], { execArgv: ['--import', 'tsx'] });
    await new Promise((r) => c.once('message', r));
    children.push(c);
  }
  console.log(`mint ${a.mint}: funding ${workers * lanesPer} lanes with ${a.fund} sat each${a.regtest ? ' (paid over regtest Lightning)' : ''}`);
  const t0 = performance.now();
  await Promise.all(children.map((c) => ask(c, { cmd: 'fund', lanes: lanesPer, amount: Number(a.fund) })));
  console.log(`  funded in ${((performance.now() - t0) / 1000).toFixed(1)} s`);

  const pct = (xs: number[], p: number) => {
    if (!xs.length) return NaN;
    const s = [...xs].sort((x, y) => x - y);
    return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
  };
  const cpu = () => {
    if (!a.container) return NaN;
    try {
      return parseFloat(execFileSync('docker', ['stats', '--no-stream', '--format', '{{.CPUPerc}}', a.container], { encoding: 'utf8' }));
    } catch {
      return NaN;
    }
  };
  const results: object[] = [];
  const levels = a.levels!.split(',').map(Number).filter((n) => n <= workers * lanesPer);
  for (const phase of a.phases!.split(',')) {
    for (const batch of phase === 'restore' ? a.batches!.split(',').map(Number) : [0]) {
      for (const level of levels) {
        // Spread `level` lanes over the workers.
        const per = children.map((_, i) => Math.floor(level / workers) + (i < level % workers ? 1 : 0));
        const cpus: number[] = [];
        const sampler = setInterval(() => cpus.push(cpu()), 3000);
        const outs = await Promise.all(children.map((c, i) => (per[i] ? ask(c, { cmd: 'run', phase, lanes: per[i], seconds, batch }) : Promise.resolve({ lat: {}, ops: 0, errors: 0 }))));
        clearInterval(sampler);
        const lat: Lat = {};
        for (const o of outs) for (const [k, v] of Object.entries(o.lat as Lat)) (lat[k] ??= []).push(...v);
        const ops = outs.reduce((t, o) => t + o.ops, 0);
        const errors = outs.reduce((t, o) => t + o.errors, 0);
        const ep = phase === 'online' ? '/v1/swap' : phase === 'restore' ? '/v1/restore' : '/v1/checkstate';
        const reqs = lat[ep] ?? [];
        const row = {
          phase: phase + (batch ? ` ${batch}` : ''),
          concurrency: level,
          [phase === 'online' ? 'keys/s' : 'ops/s']: +(ops / seconds).toFixed(1),
          'requests/s': +(reqs.length / seconds).toFixed(1),
          p50: +pct(reqs, 50).toFixed(1),
          p90: +pct(reqs, 90).toFixed(1),
          p99: +pct(reqs, 99).toFixed(1),
          'mint CPU %': cpus.length ? Math.round(cpus.filter((x) => !isNaN(x)).reduce((t, x) => t + x, 0) / cpus.length) : '–',
          errors,
        };
        results.push(row);
        console.log(JSON.stringify(row));
      }
    }
  }
  console.table(results);
  for (const c of children) c.send({ cmd: 'exit' });
}
