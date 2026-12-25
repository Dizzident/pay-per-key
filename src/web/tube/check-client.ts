/**
 * Checking Nostr events off the page's thread (ObliviousOptions.check), in a
 * Web Worker (check-worker.js, next to app.js): so however many events a page
 * has to check, none of its requests leaves later for it, and whoever sees
 * when they leave (the OHTTP relay) learns nothing of how many there were
 * (review 2026-12-24 round 5). The worker starts with the page, not with the
 * first events, so its script is fetched at the same moment by everyone. If
 * it cannot start, or stops, each call rejects and the pool checks on the
 * page's thread, in slices.
 */
import type { NostrEvent } from '../../tube/nostr.ts';

export type Checker = (events: unknown[]) => Promise<(NostrEvent | undefined)[]>;

/** The page's checker, or undefined where there are no workers. */
export function workerChecker(): Checker | undefined {
  if (typeof Worker === 'undefined') return undefined;
  const waiting = new Map<number, { resolve: (r: (NostrEvent | undefined)[]) => void; reject: (e: Error) => void }>();
  let worker: Worker | undefined;
  let n = 0;
  const broken = (why: string) => {
    worker?.terminate();
    worker = undefined;
    for (const w of waiting.values()) w.reject(new Error(why));
    waiting.clear();
  };
  try {
    worker = new Worker(new URL('./check-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<{ id: number; checked: (NostrEvent | undefined)[] }>) => {
      waiting.get(e.data.id)?.resolve(e.data.checked);
      waiting.delete(e.data.id);
    };
    worker.onerror = (e) => broken(e.message || 'the check worker failed');
  } catch {
    return undefined;
  }
  return (events) =>
    new Promise((resolve, reject) => {
      if (!worker) return reject(new Error('no check worker'));
      const id = n++;
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, events });
    });
}
