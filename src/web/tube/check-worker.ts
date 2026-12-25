/**
 * Checks Nostr events (shape, id, signature) in a Web Worker: a fresh object
 * for each that is good, else undefined, in order. Bundled to
 * tube/check-worker.js (src/web/build.ts); used by check-client.ts.
 */
import { checkedEvent } from '../../tube/nostr-ohttp.ts';

const scope = globalThis as unknown as { postMessage(m: unknown): void; onmessage: ((e: MessageEvent<{ id: number; events: unknown[] }>) => void) | null };

scope.onmessage = (e) => scope.postMessage({ id: e.data.id, checked: e.data.events.map(checkedEvent) });
