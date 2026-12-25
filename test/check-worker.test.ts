/**
 * Events checked off the page's thread (web/tube/check-client.ts,
 * check-worker.ts), and what the pool does with them (review 2026-12-24
 * round 5, the check of 2b954ae): each of these failed there.
 *
 *   node --import tsx --test test/check-worker.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey, verifiedSymbol } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { KIND, sign, type NostrEvent } from '../src/tube/nostr.ts';
import { ObliviousRelayPool } from '../src/tube/nostr-ohttp.ts';
import { workerChecker } from '../src/web/tube/check-client.ts';
import { threadChecker } from './check-thread.ts';

const event = (i: number) => sign({ kind: KIND.comment, content: `c${i}`, tags: [] }, bytesToHex(generateSecretKey()));
const plain = (e: NostrEvent) => JSON.parse(JSON.stringify(e)) as NostrEvent;

/** A stand-in for the browser's Worker: what each does with its messages is `behave`'s. */
type Fake = { onmessage?: (e: { data: unknown }) => void; onerror?: (e: { message: string }) => void; terminated: boolean };
async function withWorkers<T>(behave: (w: Fake, m: { id: number; events: unknown[] }, nth: number) => void, fn: (made: Fake[]) => Promise<T>): Promise<T> {
  const made: Fake[] = [];
  const g = globalThis as { Worker?: unknown };
  const real = g.Worker;
  g.Worker = class {
    terminated = false;
    nth = made.push(this as unknown as Fake) - 1;
    postMessage(m: { id: number; events: unknown[] }) {
      behave(this as unknown as Fake, m, this.nth);
    }
    terminate() {
      this.terminated = true;
    }
  };
  try {
    return await fn(made);
  } finally {
    g.Worker = real;
  }
}
const answer = (w: Fake, m: { id: number; events: unknown[] }) => setTimeout(() => w.onmessage!({ data: { id: m.id, checked: m.events } }), 0);

describe('events checked off the page thread', () => {
  it('a worker that never answers is given up: the caller checks for itself, and later calls do not wait', async () => {
    await withWorkers(
      () => undefined,
      async (made) => {
        const check = workerChecker(50)!;
        await assert.rejects(Promise.race([check([1], false), new Promise((r) => setTimeout(() => r('still waiting'), 2000))]) as Promise<unknown>, /does not answer/);
        await assert.rejects(check([2], false), /no check worker/);
        assert.equal(made.filter((w) => w.terminated).length, 1);
      },
    );
  });

  it('a read the page waits for is checked apart: not behind what else is queued', async () => {
    let stuck: number | undefined;
    await withWorkers(
      (w, m, nth) => (m.events[0] === 'flood' ? void (stuck = nth) : nth === stuck ? undefined : void answer(w, m)),
      async () => {
        const check = workerChecker(60_000)!;
        void check(['flood'], false).catch(() => undefined);
        assert.deepEqual(await Promise.race([check(['release'], true), new Promise((r) => setTimeout(() => r('behind the flood'), 1000))]), ['release']);
      },
    );
  });

  it("the pool's events carry the mark of a check done, bad ones are dropped, each in its place, and only a waited read says so", async () => {
    const good = [event(0), event(1), event(2)];
    const forged = { ...plain(event(3)), content: 'changed' };
    const events = [plain(good[0]!), forged, { id: { toString: 1 } }, null, plain(good[1]!), plain(good[2]!)];
    const thread = threadChecker();
    const asked: boolean[] = [];
    const pool = new ObliviousRelayPool(['ws://relay.example'], {
      pollMs: 600_000,
      check: (e, waited) => (asked.push(waited), thread.check(e, waited)),
      fetch: async () => new Response(JSON.stringify({ events, eose: true, more: false })),
    });
    try {
      const got = (await pool.query([{ kinds: [KIND.comment] }], undefined, { waited: true })).events;
      assert.deepEqual(new Set(got.map((e) => e.id)), new Set(good.map((e) => e.id)));
      for (const e of got) assert.equal(e.content, good.find((g) => g.id === e.id)!.content);
      assert.ok(got.every((e) => e[verifiedSymbol] === true), 'checked again on the page thread by whoever asks (NetworkPrivacy.learn)');
      await pool.query([{ kinds: [KIND.comment] }]);
      assert.deepEqual(asked, [true, false]);
    } finally {
      pool.close();
      await thread.close();
    }
  });
});
