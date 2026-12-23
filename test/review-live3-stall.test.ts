/**
 * Review round 3 (77c5e6f): the stall rule judged in the poll's `.finally`, after a fetch that brought nothing
 * new (app.ts, the `if (stream)` block that sets startLivePoll; taken from app.ts as it is, compiled, and run
 * on mocked timers against a stubbed video element, session and window fetch, as in review-live2-stall).
 *
 * The failing-fetch cases:
 *  - a key server that cannot be reached for less than the stale span, on a healthy stream: not stopped;
 *  - one that cannot be reached for longer: stopped and settled (it sells the keys too; as designed);
 *  - a window request that never answers (OHTTP off: a plain fetch has no time limit; through OHTTP the relay
 *    gives up after 30 s): `busy` stays set, `.finally` never runs, so the viewing is never stopped or settled;
 *  - a window that fails its check (LiveRejected): stopped, but not settled, unlike a stall. In channel mode the
 *    channel then stays open, and closing the tab gives what is left in it to the key server that served the bad
 *    window (the pagehide give-away).
 */
import { describe, it, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { transformSync } from 'esbuild';
import { liveStaleSeconds } from '../src/lib/live.ts';

const APP = readFileSync(join(import.meta.dirname, '..', 'src', 'web', 'tube', 'app.ts'), 'utf8');
const from = APP.indexOf('  let livePoll: ReturnType<typeof setInterval> | undefined;');
const to = APP.indexOf('    if (started) startLivePoll();', from);
assert.ok(from > 0 && to > from, 'the stream polling block is where it was in app.ts');
const BLOCK = transformSync(APP.slice(from, to) + '    if (started) startLivePoll();\n  }\n', { loader: 'ts' }).code;
const LiveRejected = class extends Error {};
const build = new Function(
  'env',
  `let { stream, s, video, liveStaleSeconds, span, settleOnce, liveFetch, m, addCell, addLog, LiveRejected, started } = env;
   let startLivePoll;
   ${BLOCK}
   return { play: () => startLivePoll?.(), dispose: () => clearInterval(livePoll) };`,
) as (env: object) => { play: () => void; dispose: () => void };

const S = 2;
const STALE = liveStaleSeconds({ segmentSeconds: S } as never) * 1000;
const flush = () => new Promise((r) => setImmediate(r));
async function run(ms: number) {
  for (let t = 0; t < ms; t += 100) {
    mock.timers.tick(100);
    await flush();
  }
}

/** A healthy stream (an entry every S s on the mocked clock); `answer()` says how its key server answers now. */
function page(answer: () => 'ok' | 'fail' | 'hang' | 'reject') {
  let made = 10;
  let lastMadeAt = Date.now();
  const stream = { start: { segmentSeconds: S, price: 1 } as never, first: 6, next: 10, ended: false as boolean, total: undefined };
  const s = { stopped: undefined as string | undefined, stop(r: string) { this.stopped ??= r; }, extend() {}, keys: new Map() };
  const video = { paused: true, ended: false };
  let settled = 0;
  const p = build({
    stream, s, video, liveStaleSeconds, m: {}, LiveRejected,
    span: (sec: number) => `${Math.round(sec)} s`,
    settleOnce: async () => void settled++,
    addCell() {}, addLog() {},
    started: false,
    liveFetch: (_m: unknown, st: typeof stream, _f: number, add: (seg: unknown) => void) => {
      while (lastMadeAt + S * 1000 <= Date.now()) (made++, (lastMadeAt += S * 1000));
      const a = answer();
      if (a === 'hang') return new Promise(() => {});
      if (a === 'fail') return Promise.reject(new TypeError('Failed to fetch'));
      if (a === 'reject') return Promise.reject(new LiveRejected('segment entry 12: bad signature'));
      while (st.next < made) add({ index: st.next++ });
      return Promise.resolve();
    },
  });
  video.paused = false;
  p.play();
  return { ...p, s, settled: () => settled };
}

describe('review round 3: the stall rule when the window cannot be fetched', () => {
  afterEach(() => mock.timers.reset());

  it('control: the key server unreachable for 10 s, on a healthy stream: not stopped', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_800_000_000_000 });
    const t0 = Date.now();
    const p = page(() => (Date.now() - t0 > 5_000 && Date.now() - t0 < 15_000 ? 'fail' : 'ok'));
    await run(30_000);
    p.dispose();
    assert.equal(p.s.stopped, undefined);
  });

  it('control: unreachable for longer than the stale span: stopped and settled', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_800_000_000_000 });
    const t0 = Date.now();
    const p = page(() => (Date.now() - t0 > 5_000 ? 'fail' : 'ok'));
    await run(5_000 + STALE + 3_000);
    p.dispose();
    assert.match(p.s.stopped ?? '', /stopped sending segments/);
    assert.equal(p.settled(), 1);
  });

  it('a window request that never answers: the viewing is stopped and settled after the stale span', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_800_000_000_000 });
    const t0 = Date.now();
    const p = page(() => (Date.now() - t0 > 5_000 ? 'hang' : 'ok'));
    await run(5_000 + STALE * 3);
    p.dispose();
    assert.ok(p.s.stopped, `after ${(STALE * 3) / 1000} s with a window request hanging: not stopped, settled ${p.settled()}×`);
    assert.equal(p.settled(), 1);
  });

  it('a window that fails its check: stopped and settled, as a stall is', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_800_000_000_000 });
    const t0 = Date.now();
    const p = page(() => (Date.now() - t0 > 5_000 ? 'reject' : 'ok'));
    await run(10_000);
    p.dispose();
    assert.match(p.s.stopped ?? '', /failed a check/);
    assert.equal(p.settled(), 1, 'stopped but not settled: its channel stays open until the page goes (then given to the creator)');
  });
});
