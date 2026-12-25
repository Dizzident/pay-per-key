/**
 * Checking Nostr events off the page's thread (ObliviousOptions.check), in
 * Web Workers (check-worker.js, next to app.js): so however many events a page
 * has to check, none of its requests leaves later for it, and whoever sees
 * when they leave (the OHTTP relay) learns nothing of how many there were
 * (review 2026-12-24 round 5). Two workers: one only for reads the page waits
 * for before its next request (`waited`), which would else come after
 * whatever a flooded video has queued. They start with the page, not with the
 * first events, so their script is fetched at the same moment by everyone. If
 * one cannot start, fails, or says nothing for `silentMs`, its calls reject
 * and the pool checks on the page's thread, in slices.
 */
import type { NostrEvent } from '../../tube/nostr.ts';

type Checked = (NostrEvent | undefined)[];
export type Checker = (events: unknown[], waited: boolean) => Promise<Checked>;

/** A worker that has events and answers none for this long is given up. (The largest answer's 195, at 20 ms each on a slow phone, take 4 s.) */
const SILENT_MS = 20_000;

function lane(silentMs: number): (events: unknown[]) => Promise<Checked> {
  const waiting = new Map<number, { resolve: (r: Checked) => void; reject: (e: Error) => void }>();
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let n = 0;
  const watch = () => {
    clearTimeout(timer);
    if (waiting.size) timer = setTimeout(() => broken('the check worker does not answer'), silentMs);
  };
  const broken = (why: string) => {
    clearTimeout(timer);
    worker?.terminate();
    worker = undefined;
    for (const w of waiting.values()) w.reject(new Error(why));
    waiting.clear();
  };
  try {
    worker = new Worker(new URL('./check-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<{ id: number; checked: Checked }>) => {
      waiting.get(e.data.id)?.resolve(e.data.checked);
      waiting.delete(e.data.id);
      watch();
    };
    worker.onerror = (e) => broken(e.message || 'the check worker failed');
    worker.onmessageerror = () => broken('the check worker answered something unreadable');
  } catch {
    worker = undefined;
  }
  return (events) =>
    new Promise((resolve, reject) => {
      if (!worker) return reject(new Error('no check worker'));
      const id = n++;
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, events });
      if (waiting.size === 1) watch();
    });
}

/** The page's checker, or undefined where there are no workers. */
export function workerChecker(silentMs = SILENT_MS): Checker | undefined {
  if (typeof Worker === 'undefined') return undefined;
  const waited = lane(silentMs);
  const rest = lane(silentMs);
  return (events, w) => (w ? waited : rest)(events);
}
