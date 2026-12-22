/**
 * Audit 2026-12-22 (docs/AUDIT-2026-12-22.md): the opt-in "Check later"
 * scheduler (scheduleChecks in src/web/give-away.ts), as the app runs it:
 * once per page (src/web/tube/app.ts), over the channels each page loaded
 * from the shared localStorage.
 *
 * THIS TEST FAILS ON PURPOSE on b9aa5a3: it states what should hold and
 * shows, in its failure message, what happens instead. It changes nothing
 * in src/.
 */
import { it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { scheduleChecks } from '../src/web/give-away.ts';
import type { ChannelPayer } from '../src/lib/channel-payer.ts';

const MIN = 60_000;

/**
 * One page (tab) of the app: the given channels it loaded from storage, and
 * its own scheduler. `checks` gets every check the mint receives, with its time.
 */
function tab(ids: string[], checks: { id: string; at: number }[], now: () => number) {
  const given = new Set(ids);
  const payer = {
    givenDue: () => [...given],
    checkGiven: async (id: string) => {
      checks.push({ id, at: now() });
      given.delete(id); // forgotten after its check (in this tab's memory)
      return { returned: 0, done: true };
    },
  } as unknown as ChannelPayer;
  return scheduleChecks(() => [payer], { busy: () => false });
}

it('G3: checks of two viewings never come together, also with the app open in two tabs ("each alone ... at least 10 minutes after the last")', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const trials = 200;
    /** Runs `trials` times: `tabs` pages opened 5 s apart, 3 hours of scheduler; how often A and B were checked within 10 minutes. */
    const run = async (tabs: number) => {
      let together = 0;
      let closest = Infinity;
      for (let t = 0; t < trials; t++) {
        const checks: { id: string; at: number }[] = [];
        const start = Date.now();
        const stops: (() => void)[] = [];
        for (let k = 0; k < tabs; k++) {
          if (k) mock.timers.tick(5_000);
          stops.push(tab(['A', 'B'], checks, () => Date.now() - start));
        }
        for (let m = 0; m < 180 * 6; m++) {
          mock.timers.tick(10_000); // 3 hours, in 10-second steps
          for (let i = 0; i < 5; i++) await Promise.resolve();
        }
        stops.forEach((s) => s());
        // Two different viewings checked within 10 minutes of each other: the mint can tie them (one device).
        let hit = false;
        for (const a of checks)
          for (const b of checks)
            if (a.id < b.id) {
              const gap = Math.abs(a.at - b.at);
              closest = Math.min(closest, gap);
              hit ||= gap < 10 * MIN;
            }
        if (hit) together++;
      }
      return { together, closest: Math.round(closest / 1000) };
    };
    // Control: one tab keeps its promise (each check at least 10 minutes after the last).
    const one = await run(1);
    assert.equal(one.together, 0, `control, one tab: ${JSON.stringify(one)}`);
    // Two tabs (two pages of the app, each with its own scheduler over the same stored channels).
    const two = await run(2);
    assert.equal(two.together, 0, `two tabs: ${two.together} of ${trials} runs checked viewing A and viewing B within 10 minutes of each other (closest: ${two.closest < 10 ? 'under 10 s' : `${two.closest} s`} apart)`);
  } finally {
    mock.timers.reset();
  }
});
