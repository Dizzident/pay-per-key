/**
 * Stores with `entries` over one quota, as an origin's localStorage has
 * one: the characters of every key and value. A write that would go over
 * is refused (QuotaExceededError); one that takes no more room is not. For
 * tests of a full storage (audit Q1, Q2).
 */
import type { ProofStore } from '../src/lib/viewer-wallet.ts';

export class Quota {
  limit = Infinity;
  private readonly maps: Map<string, string>[] = [];
  used(): number {
    return this.maps.reduce((t, m) => t + [...m].reduce((u, [k, v]) => u + k.length + v.length, 0), 0);
  }
  /** No more room than is used now. */
  full(extra = 0) {
    this.limit = this.used() + extra;
  }
  store(): ProofStore & { m: Map<string, string> } {
    const m = new Map<string, string>();
    this.maps.push(m);
    let single: string | null = null;
    return {
      m,
      load: async () => single,
      save: async (d: string) => void (single = d || null),
      entries: {
        all: () => new Map(m),
        get: (id: string) => m.get(id) ?? null,
        set: (id: string, v: string) => {
          const was = m.get(id);
          const delta = v.length - (was === undefined ? -id.length : was.length);
          if (delta > 0 && this.used() + delta > this.limit) throw Object.assign(new Error('the quota has been exceeded'), { name: 'QuotaExceededError' });
          m.set(id, v);
        },
        remove: (id: string) => void m.delete(id),
      },
    };
  }
}
