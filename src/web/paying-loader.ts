import Hls, { type HlsConfig, type Loader, type LoaderCallbacks, type LoaderConfiguration, type LoaderContext, type LoaderStats } from 'hls.js';
import type { KeySession } from './session.ts';

/**
 * Begin a load in the record hls.js already holds (`frag.stats = loader.stats`,
 * before load()): never another object, or hls.js reads a load that began at
 * 0, takes every segment for far too slow and picks qualities on that.
 */
const begin = (stats: LoaderStats): LoaderStats => {
  Object.assign(stats, { aborted: false, loaded: 0, total: 0, chunkCount: 0, bwEstimate: 0 });
  Object.assign(stats.loading, { start: performance.now(), first: 0, end: 0 });
  return stats;
};

/** Loader trace for debugging: enable with localStorage.ppkDebug = "1". */
const debug = (msg: string) => {
  if (globalThis.localStorage?.getItem('ppkDebug') === '1') console.log(`[ppk] ${msg}`);
};

/**
 * hls.js takes the speed of the line from the time between asking for a segment and having parsed it, and parses it only
 * once its key is here too: with keys that are bought, the time to pay counted as a slow line, and a viewer with 35 Mbit/s
 * was shown the lowest quality for ever. So the wait between the segment's arrival and its parsing is left out.
 */
export function leaveOutPaying(hls: Hls) {
  hls.on(Hls.Events.FRAG_PARSED, (_e, { frag }) => {
    const { loading, parsing } = frag.stats;
    if (parsing.start > loading.end && loading.end > 0) parsing.end = loading.end + Math.max(0, parsing.end - parsing.start);
  });
}

type LoaderCtor = new (config: HlsConfig) => Loader<LoaderContext>;

/**
 * An hls.js loader that routes AES-128 key requests through the KeySession
 * (which answers HTTP 402s by paying) and serves segments through the session,
 * which fetches them from any mirror and checks them against the signed
 * manifest. Everything else (the playlist) uses the default loader, unless
 * `playlists` answers for its URL: a live stream's playlist, written from the
 * entries checked so far each time hls.js reloads it (lib/live.ts).
 */
export function payingLoader(session: KeySession, playlists?: (url: string) => string | undefined): LoaderCtor {
  const Base = Hls.DefaultConfig.loader as unknown as LoaderCtor;
  return class PayingLoader extends Base {
    /** Bumped on every load() and abort(), so a late result from an older request is ignored. */
    private generation = 0;
    /** Our own (non-network) request in flight, so abort() can report back like the default loader does. */
    private pending?: { context: LoaderContext; stats: LoaderStats; callbacks: LoaderCallbacks<LoaderContext> };
    /** A live playlist answered on the next tick: aborting cancels it. */
    private abortPlaylist?: () => void;

    override load(context: LoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>): void {
      const generation = ++this.generation;
      const keyIndex = context.type === 'key' ? session.indexForKeyUrl(context.url) : undefined;
      const segIndex = context.type === 'media-fragment' ? session.indexForSegmentUrl(context.url) : undefined;
      const playlist = (context.type === 'manifest' || context.type === 'level') && playlists ? playlists(context.url) : undefined;
      if (playlist !== undefined) {
        this.context = context;
        const stats = begin(this.stats);
        const t = setTimeout(() => {
          stats.loading.first = stats.loading.end = performance.now();
          stats.loaded = stats.total = playlist.length;
          callbacks.onSuccess({ url: context.url, data: playlist }, stats, context, null);
        }, 0);
        this.pending = undefined;
        this.abortPlaylist = () => clearTimeout(t);
        return;
      }
      debug(`load ${context.type} ${context.url.split('/').slice(-2).join('/')} -> ${keyIndex !== undefined ? 'buy key' : segIndex !== undefined ? 'verified mirrors' : 'network'}`);
      if (keyIndex === undefined && segIndex === undefined) return super.load(context, config, callbacks);

      this.context = context;
      const stats = begin(this.stats);
      this.pending = { context, stats, callbacks };
      const current = () => generation === this.generation;
      const done = (data: ArrayBuffer) => {
        if (!current()) return debug(`drop stale result for ${context.url.split('/').pop()} (key stays cached)`);
        this.pending = undefined;
        stats.loading.first = stats.loading.end = performance.now();
        // A segment is often here already, fetched to check its key: what tells hls.js the link's speed is how long
        // its download took, not this hand-over.
        const took = segIndex && session.fetchTime(segIndex.index, segIndex.level);
        if (took !== undefined) stats.loading.first = stats.loading.start = stats.loading.end - took;
        stats.loaded = stats.total = data.byteLength;
        // Hand hls.js its own copy: it may transfer the buffer to its worker,
        // which would detach (empty) the copy we keep for re-use.
        callbacks.onSuccess({ url: context.url, data: data.slice(0) }, stats, context, null);
      };
      const work = keyIndex !== undefined ? session.buyKey(keyIndex) : session.fetchCipher(segIndex!.index, segIndex!.level);
      // Answer asynchronously even when cached, like a real network load would.
      work.then(
        (data) => setTimeout(() => done(data), 0),
        (e: Error) => {
          if (!current()) return;
          this.pending = undefined;
          callbacks.onError({ code: keyIndex !== undefined ? 402 : 404, text: e.message }, context, null, stats);
        },
      );
    }

    override abort(): void {
      debug(`abort ${this.context?.type} ${this.context?.url.split('/').pop()}`);
      this.generation++;
      this.abortPlaylist?.();
      this.abortPlaylist = undefined;
      const p = this.pending;
      this.pending = undefined;
      if (!p) return super.abort();
      // hls.js waits for onAbort before it will request this resource again
      // (the default loader calls it too). A purchase already under way still
      // completes and is cached, so the retry gets the key without paying twice.
      p.stats.aborted = true;
      p.callbacks.onAbort?.(p.stats, p.context, null);
    }
  };
}
