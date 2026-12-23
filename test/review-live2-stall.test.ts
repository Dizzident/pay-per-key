/**
 * Review round 2 (17b5ac4, M2 + P4): the watch page's stall rule for a stream (app.ts, the `if (stream)` block
 * that sets startLivePoll). The block is taken from app.ts as it is, compiled, and run against a stubbed video
 * element, session and window fetch, on mocked timers.
 *
 *  - lastNew is set when the player is built (app.ts:1118), but polling starts only at the first play (P4).
 *    A viewer who reads the page for longer than the stale span (20 s at S = 2) before pressing play is
 *    stopped, and the viewing settled, at the first tick, before any fetch: on a healthy stream.
 *  - The rule is judged on the time since the last tick that saw a new entry, before fetching. A tab whose
 *    timers did not run for a while (a hidden tab under Chrome's intensive throttling: one wake-up a minute; a
 *    laptop asleep) is stopped at its next tick, also on a healthy stream.
 *  - Controls: a stream that really stops is stopped and settled (M2); a pause is not a stall, and nothing is
 *    asked of the key server while paused (P4).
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
const build = new Function(
  'env',
  `let { stream, s, video, liveStaleSeconds, span, settleOnce, liveFetch, m, addCell, addLog, LiveRejected, started } = env;
   let startLivePoll;
   ${BLOCK}
   return { play: () => startLivePoll?.(), dispose: () => clearInterval(livePoll) };`,
) as (env: object) => { play: () => void; dispose: () => void };

const S = 2;
const flush = () => new Promise((r) => setImmediate(r));

/** A page with a stream whose entries appear every S seconds (on the mocked clock) while `alive()`. */
function page(alive: () => boolean = () => true) {
  const t0 = Date.now();
  let made = 10; // entries the stream has made so far
  let lastMadeAt = t0;
  const stream = { start: { segmentSeconds: S, price: 1 } as never, first: 6, next: 10, ended: false as boolean, total: undefined };
  const s = { stopped: undefined as string | undefined, stop(r: string) { this.stopped ??= r; }, extend() {}, keys: new Map() };
  const video = { paused: true, ended: false };
  let settled = 0;
  let fetches = 0;
  const env = {
    stream, s, video, liveStaleSeconds, m: {},
    span: (sec: number) => `${Math.round(sec)} s`,
    settleOnce: async () => void settled++,
    addCell() {}, addLog() {},
    LiveRejected: class extends Error {},
    started: false,
    liveFetch: async (_m: unknown, st: typeof stream, _from: number, add: (seg: unknown) => void) => {
      fetches++;
      while (alive() && lastMadeAt + S * 1000 <= Date.now()) (made++, (lastMadeAt += S * 1000));
      if (!alive()) lastMadeAt = Date.now();
      while (st.next < made) add({ index: st.next++ });
    },
  };
  const p = build(env);
  return { ...p, s, video, stream, settled: () => settled, fetches: () => fetches };
}

/** Advance the mocked clock by ms in steps of 100 ms, letting each tick's fetch finish. */
async function run(ms: number) {
  for (let t = 0; t < ms; t += 100) {
    mock.timers.tick(100);
    await flush();
  }
}

describe('review round 2: a stream\'s stall rule on the watch page', () => {
  afterEach(() => mock.timers.reset());

  it('a viewer who presses play 30 s after the page is ready is not stopped on a healthy stream', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_800_000_000_000 });
    const p = page();
    await run(30_000); // reading the page, the checks and the price first
    p.video.paused = false;
    p.play();
    await run(4_000);
    p.dispose();
    assert.equal(p.s.stopped, undefined, `stopped at the first tick after play (${p.fetches()} fetches, settled ${p.settled()}×)`);
  });

  it('a tab whose timers were held back for a minute is not stopped on a healthy stream', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_800_000_000_000 });
    const p = page();
    p.video.paused = false;
    p.play();
    await run(10_000);
    assert.equal(p.s.stopped, undefined, 'plays at first');
    // Hidden and throttled, or asleep: no timer runs for 60 s; the stream goes on meanwhile.
    mock.timers.setTime(Date.now() + 60_000);
    await run(4_000);
    p.dispose();
    assert.equal(p.s.stopped, undefined, `stopped after the gap without asking whether the stream went on (${p.fetches()} fetches)`);
  });

  it('control: a stream that stops making segments is stopped and settled (M2)', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_800_000_000_000 });
    const t0 = Date.now();
    const p = page(() => Date.now() < t0 + 10_000);
    p.video.paused = false;
    p.play();
    await run(10_000 + liveStaleSeconds({ segmentSeconds: S } as never) * 1000 + 2_000);
    p.dispose();
    assert.match(p.s.stopped ?? '', /stopped sending segments/);
    assert.equal(p.settled(), 1);
  });

  it('control: a pause is not a stall, and nothing is fetched while paused (P4)', async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_800_000_000_000 });
    const p = page();
    p.video.paused = false;
    p.play();
    await run(5_000);
    p.video.paused = true;
    const before = p.fetches();
    await run(60_000);
    assert.equal(p.fetches(), before, 'no window fetch while paused');
    p.video.paused = false;
    await run(4_000);
    p.dispose();
    assert.equal(p.s.stopped, undefined);
  });
});
