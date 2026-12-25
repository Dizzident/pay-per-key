/**
 * Checks Nostr events (shape, id, signature) in a Web Worker: a fresh object
 * for each that is good, else undefined, in order. Batches take turns, one
 * event each. Bundled to tube/check-worker.js (src/web/build.ts); used by
 * check-client.ts.
 */
import { checkedEvent } from '../../tube/nostr-ohttp.ts';

/** How long it checks before it looks for new batches. */
const SLICE_MS = 10;

const scope = globalThis as unknown as { postMessage(m: unknown): void; onmessage: ((e: MessageEvent<{ id: number; events: unknown[] }>) => void) | null };
const batches: { id: number; events: unknown[]; checked: unknown[] }[] = [];
let running = false;

const step = () => {
  for (const end = performance.now() + SLICE_MS; performance.now() < end; ) {
    const b = batches.shift();
    if (!b) return void (running = false);
    if (b.checked.length < b.events.length) b.checked.push(checkedEvent(b.events[b.checked.length]));
    if (b.checked.length < b.events.length) batches.push(b);
    else scope.postMessage({ id: b.id, checked: b.checked });
  }
  setTimeout(step, 0); // (lets a batch that has come meanwhile take its turn)
};

scope.onmessage = (e) => {
  batches.push({ ...e.data, checked: [] });
  if (!running) (running = true), step();
};
