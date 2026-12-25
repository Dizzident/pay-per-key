/** The app's check worker (web/tube/check-worker.ts) as a Node thread, each check `slowMs` slower (a phone's). For tests. */
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { checkedEvent } from '../src/tube/nostr-ohttp.ts';
import type { Checker } from '../src/web/tube/check-client.ts';

if (!isMainThread && workerData?.checkThread)
  parentPort!.on('message', (m: { id: number; events: unknown[] }) => {
    const checked = m.events.map((x) => {
      for (const end = performance.now() + workerData.slowMs; performance.now() < end; );
      return checkedEvent(x);
    });
    parentPort!.postMessage({ id: m.id, checked });
  });

export function threadChecker(slowMs = 0): { check: Checker; close: () => Promise<number> } {
  const w = new Worker(new URL(import.meta.url), { execArgv: ['--import', 'tsx'], workerData: { checkThread: true, slowMs } });
  const waiting = new Map<number, (r: Awaited<ReturnType<Checker>>) => void>();
  let n = 0;
  w.on('message', (m: { id: number; checked: Awaited<ReturnType<Checker>> }) => (waiting.get(m.id)?.(m.checked), waiting.delete(m.id)));
  return { check: (events, _waited) => new Promise((r) => (waiting.set(n, r), w.postMessage({ id: n++, events }))), close: () => w.terminate() };
}
