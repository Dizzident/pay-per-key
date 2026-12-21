import Hls, { type HlsConfig, type Loader, type LoaderCallbacks, type LoaderConfiguration, type LoaderContext, type LoaderStats } from 'hls.js';
import type { KeySession } from './session.ts';

const freshStats = (): LoaderStats => {
  const now = performance.now();
  return {
    aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0, bwEstimate: 0,
    loading: { start: now, first: 0, end: 0 },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
  };
};

type LoaderCtor = new (config: HlsConfig) => Loader<LoaderContext>;

/**
 * An hls.js loader that routes AES-128 key requests through the KeySession
 * (which answers HTTP 402s by paying) and serves segments the session already
 * downloaded and verified from memory. Everything else uses the default loader.
 */
export function payingLoader(session: KeySession): LoaderCtor {
  const Base = Hls.DefaultConfig.loader as unknown as LoaderCtor;
  return class PayingLoader extends Base {
    private aborted = false;

    override load(context: LoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>): void {
      const index = context.type === 'key' ? session.indexForKeyUrl(context.url) : undefined;
      const cached = context.type === 'media-fragment' ? session.ciphers.get(context.url) : undefined;
      if (index === undefined && !cached) return super.load(context, config, callbacks);

      this.context = context;
      this.stats = freshStats();
      const stats = this.stats;
      const done = (data: ArrayBuffer) => {
        if (this.aborted) return;
        stats.loading.first = stats.loading.end = performance.now();
        stats.loaded = stats.total = data.byteLength;
        callbacks.onSuccess({ url: context.url, data }, stats, context, null);
      };
      if (cached) return queueMicrotask(() => done(cached));
      session.buyKey(index!).then(done, (e: Error) => {
        if (!this.aborted) callbacks.onError({ code: 402, text: e.message }, context, null, stats);
      });
    }

    override abort(): void {
      this.aborted = true;
      super.abort();
    }
  };
}
