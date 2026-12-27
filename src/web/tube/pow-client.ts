/**
 * Proof of work in the browser (GAPS D2, D8): how much a relay asks, mining
 * without freezing the page, and which comments to show.
 *
 * Mining runs in Web Workers (pow-worker.js, next to app.js), split by nonce
 * across up to four cores; if workers cannot start, it runs on the main
 * thread in slices of ~12 ms with a yield between them. Either way the page
 * stays responsive and the caller gets progress.
 */
import { mineSliced, creditedPow, type Mined, type UnsignedEvent } from '../../lib/pow.ts';
import { KIND, POW, now, pubkeyOf, sign, type NostrEvent } from '../../tube/nostr.ts';
import type { SitePolicy } from '../../tube/site.ts';
import type { EventTemplate } from 'nostr-tools/pure';

/** Past this a relay's ask is not met (it would cost minutes); the relay may then refuse. */
export const MAX_POW = 24;

const asks = new Map<string, { p: Promise<Record<string, number>>; at: number }>();

/**
 * What a relay asks, per kind, from its NIP-11 document
 * (`limitation.min_pow_by_kind`, or `min_pow_difficulty` for every kind).
 * Through OHTTP the page's own read brings it (or the last read well, if the
 * page's failed: OhttpClient), so asking adds no request; within 2 s, else
 * nothing is known (powFor then has the site's configured work).
 */
export function relayPow(url: string): Promise<Record<string, number>> {
  // (Asked again after five minutes: a relay may ask only while it is nearly full.)
  const known = asks.get(url);
  if (known && Date.now() - known.at < 300_000) return known.p;
  const p = (async () => {
      try {
        const res = await fetch(url.replace(/^ws/, 'http'), { headers: { Accept: 'application/nostr+json' }, signal: AbortSignal.timeout(2000) });
        if (!res.ok) throw new Error(`NIP-11: ${res.status}`);
        const lim = ((await res.json()) as { limitation?: { min_pow_difficulty?: number; min_pow_by_kind?: Record<string, number> } }).limitation ?? {};
        return { '*': Number(lim.min_pow_difficulty) || 0, ...(lim.min_pow_by_kind ?? {}) };
      } catch {
        // Not kept: the next post asks again (through OHTTP, from the page's own read once it comes).
        asks.delete(url);
        return {};
      }
  })();
  asks.set(url, { p, at: Date.now() });
  return p;
}

/**
 * Bits to mine for `kind` so every one of these relays takes it: our own
 * default or the site's (`site`: what the site's relay asks, sitePow), or
 * more if a relay asks (up to MAX_POW). Where a relay's ask is not known in
 * time, the site's is what is mined: a relay that asks more then refuses it,
 * and its gateway says so at once (the post is not sent; review-dec4 10).
 */
export async function powFor(kind: number, relays: string[], site = 0): Promise<number> {
  const all = await Promise.all(relays.map(relayPow));
  return Math.min(MAX_POW, Math.max(POW[kind] ?? 0, site, ...all.map((a) => Number(a[kind] ?? a['*'] ?? 0) || 0)));
}

export interface MineProgress {
  tried: number;
  expected: number;
  ms: number;
  threads: number;
}

/** A line for the UI while mining. */
export const progressText = (p: MineProgress) =>
  `proof of work against spam: ${(p.tried / 1e6).toFixed(1)} M of ~${(p.expected / 1e6).toFixed(1)} M hashes expected, ${(p.ms / 1000).toFixed(1)} s on ${p.threads} thread${p.threads === 1 ? '' : 's'}…`;

let workersBroken = false;
let script: Promise<string> | undefined;
/**
 * Fetch the workers' script, with every page, and keep it: fetched when a post
 * is mined, it would tell the site, which sees the viewer's address, that this
 * viewer is posting now (review 55, H4). Not called, or failed: mined on the
 * page's thread, never fetched later.
 */
export function loadPowWorker(url: URL): void {
  script = fetch(url).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`pow-worker.js: ${r.status}`))));
  script.catch(() => undefined);
}

/** Mine without blocking the page. */
export async function mine(ev: UnsignedEvent, difficulty: number, onProgress?: (p: MineProgress) => void): Promise<Mined> {
  const t0 = performance.now();
  const expected = 2 ** difficulty;
  const text = await script?.catch(() => undefined);
  if (text !== undefined && !workersBroken && typeof Worker !== 'undefined') {
    const n = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
    const url = URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
    try {
      return await new Promise<Mined>((resolve, reject) => {
        const tried = new Array<number>(n).fill(0);
        const workers: Worker[] = [];
        const stop = () => workers.forEach((w) => w.terminate());
        for (let k = 0; k < n; k++) {
          const w = new Worker(url, { type: 'module' });
          workers.push(w);
          w.onmessage = (e: MessageEvent<{ tried: number; mined?: Mined }>) => {
            tried[k] = e.data.tried;
            if (e.data.mined) {
              stop();
              resolve(e.data.mined);
            } else onProgress?.({ tried: tried.reduce((a, b) => a + b, 0), expected, ms: performance.now() - t0, threads: n });
          };
          w.onerror = (e) => {
            stop();
            reject(new Error(e.message || 'worker failed'));
          };
          w.postMessage({ ev, difficulty, start: k, stride: n });
        }
      });
    } catch {
      workersBroken = true; // e.g. pow-worker.js missing: fall back to the main thread from now on
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return mineSliced(ev, difficulty, { onProgress: (tried) => onProgress?.({ tried, expected, ms: performance.now() - t0, threads: 1 }) });
}

/** Sign with `difficulty` bits of proof of work (NIP-13), mined off the main thread. */
export async function signWithWork(template: Omit<EventTemplate, 'created_at'>, skHex: string, difficulty: number, onProgress?: (p: MineProgress) => void): Promise<NostrEvent> {
  if (!(difficulty > 0)) return sign(template, skHex);
  const m = await mine({ pubkey: pubkeyOf(skHex), created_at: now(), kind: template.kind, tags: template.tags, content: template.content }, difficulty, onProgress);
  return sign({ kind: m.kind, created_at: m.created_at, tags: m.tags, content: m.content }, skHex);
}

/** Work a comment needs to be shown on this site without trust: the site's own minimum, or the app's default. */
export const commentPow = (site: SitePolicy) => site.spam?.pow?.comment ?? POW[KIND.comment]!;

export const POW_COMMENT_HINT = 'Posting one costs your browser about a second of proof of work (NIP-13), which makes bulk spam expensive; comments without it are hidden unless you follow the author.';

/**
 * Which comments to show: those from people the viewer or the site trusts
 * (follows, the video's creator, the viewer), and those carrying at least
 * `minPow` bits of committed work. The rest are hidden, not deleted: an open
 * relay may carry them, and the viewer can still look.
 */
export function splitComments(events: NostrEvent[], o: { minPow: number; trusted: Set<string> }): { shown: NostrEvent[]; hidden: NostrEvent[] } {
  const shown: NostrEvent[] = [];
  const hidden: NostrEvent[] = [];
  for (const ev of events) (o.trusted.has(ev.pubkey) || creditedPow(ev) >= o.minPow ? shown : hidden).push(ev);
  return { shown, hidden };
}
