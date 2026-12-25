/**
 * Holds a downloaded search index and searches it, in a Web Worker: reading,
 * checking and searching tens of megabytes must not hold up the page. Reads
 * the packs from IndexedDB itself (index-store.ts), checks each against the
 * publisher's manifest (WebCrypto), and makes no request of any kind. Bundled
 * to tube/fullsearch-worker.js (src/web/build.ts); used by search-engine.ts.
 */
import { openHeld, readManifest, type HeldIndex } from '../../tube/dsearch/held.ts';
import { readPack } from './index-store.ts';
import { webHash } from './web-hash.ts';

export type Ask = { id: number } & ({ open: { manifest: Uint8Array; sha: string; extra?: Map<string, Uint8Array> } } | { search: { q: string; limit: number } });

const scope = globalThis as unknown as { postMessage(m: unknown): void; onmessage: ((e: MessageEvent<Ask>) => void) | null };
let index: HeldIndex | undefined;
let last: Promise<unknown> = Promise.resolve();

async function answer(m: Ask): Promise<unknown> {
  if ('open' in m) {
    const { manifest, sha, extra } = m.open;
    const r = await openHeld(readManifest(manifest, sha), (s) => extra?.get(s) ?? readPack(s), webHash);
    if ('missing' in r) return r;
    index = r.index; // (the one before answers until now)
    return { docs: index.manifest.docs };
  }
  if (!index) throw new Error('no index is open');
  return index.search(m.search.q, m.search.limit).map((h) => ({ e: h.v.event, n: h.name, score: h.score }));
}

// One at a time, in order.
scope.onmessage = (e) => {
  last = last.then(() => answer(e.data)).then(
    (ok) => scope.postMessage({ id: e.data.id, ok }),
    (err: Error) => scope.postMessage({ id: e.data.id, error: err.message }),
  );
};
