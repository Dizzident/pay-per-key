/**
 * Mines one NIP-13 event in a Web Worker: tries nonces start, start + stride,
 * … and reports how many it has tried every ~100 ms. Bundled to
 * tube/pow-worker.js (src/web/build.ts); used by pow-client.ts.
 */
import { Miner, type UnsignedEvent } from '../../lib/pow.ts';

const scope = globalThis as unknown as { postMessage(m: unknown): void; onmessage: ((e: MessageEvent<{ ev: UnsignedEvent; difficulty: number; start: number; stride: number }>) => void) | null };

scope.onmessage = (e) => {
  const { ev, difficulty, start, stride } = e.data;
  const m = new Miner(ev, difficulty, { start, stride });
  let batch = 4096;
  let last = performance.now();
  for (;;) {
    const t = performance.now();
    const mined = m.run(batch);
    if (mined) return scope.postMessage({ tried: m.tries, mined });
    const took = performance.now() - t;
    batch = Math.max(256, Math.min(1 << 20, Math.round(batch * (took > 0 ? Math.min(4, 25 / took) : 4)))); // ~25 ms per batch
    if (t - last > 100) {
      last = t;
      scope.postMessage({ tried: m.tries });
    }
  }
};
