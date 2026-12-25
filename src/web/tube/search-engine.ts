/**
 * The page's side of the search worker (fullsearch-worker.ts).
 *
 * The worker's script is fetched with every page, whatever the setting, at the
 * same moment for everyone, and kept as text; workers are started from that.
 * Fetched when needed, it would tell the site, which sees the viewer's
 * address, that this viewer has turned the setting on, or is searching now.
 */
import type { Engine, EngineHit } from './full-search.ts';

/** A worker silent this long over one search is given up; opening an index of gigabytes may take longer. */
const SEARCH_MS = 30_000;
const OPEN_MS = 300_000;

export function workerEngine(script: Promise<string>): Engine {
  let worker: Worker | undefined;
  let url = '';
  let n = 0;
  const waiting = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  const broken = (why: string) => {
    worker?.terminate();
    worker = undefined;
    if (url) URL.revokeObjectURL(url);
    url = '';
    for (const w of waiting.values()) w.reject(new Error(why));
    waiting.clear();
  };
  async function ask<T>(m: object, ms: number): Promise<T> {
    const text = worker ? '' : await script;
    if (!worker) {
      url = URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
      worker = new Worker(url, { type: 'module' });
      worker.onmessage = (e: MessageEvent<{ id: number; ok?: never; error?: string }>) => {
        const w = waiting.get(e.data.id);
        waiting.delete(e.data.id);
        if (e.data.error !== undefined) w?.reject(new Error(e.data.error));
        else w?.resolve(e.data.ok!);
      };
      worker.onerror = (e) => broken(e.message || 'the search worker failed (perhaps out of memory)');
      worker.onmessageerror = () => broken('the search worker answered something unreadable');
    }
    const id = n++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => broken('the search worker does not answer'), ms);
      const end = <A>(f: (a: A) => void) => (a: A) => (clearTimeout(timer), f(a));
      waiting.set(id, { resolve: end(resolve) as never, reject: end(reject) });
      worker!.postMessage({ id, ...m });
    });
  }
  return {
    open: (manifest, sha, extra) => ask({ open: { manifest, sha, ...(extra?.size && { extra }) } }, OPEN_MS),
    search: (q, limit) => ask<EngineHit[]>({ search: { q, limit } }, SEARCH_MS),
    close: () => broken('the index was closed'),
  };
}
