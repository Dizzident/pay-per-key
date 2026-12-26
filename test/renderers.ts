/**
 * localStorage as Chromium has it: each tab (renderer process) reads and
 * writes its own copy, and another tab's write reaches that copy only later,
 * as a message (audit 2026-12-22, R1). Web Locks, by contrast, are held by
 * the browser for every tab at once: in Node, the tabs of one test share
 * Node's navigator.locks, as tabs in two renderers share the browser's.
 * Used by cross-tab-stress and cross-renderer.
 */
import type { ProofStore } from '../src/lib/viewer-wallet.ts';

export type Msg = [key: string, value: string | null];

/** The browser's copy (what a page loaded now would read, and what the disk gets), and a copy per tab. */
export class Origin {
  readonly shared = new Map<string, string>();
  readonly tabs: Tab[] = [];
  /** IndexedDB's: one for all tabs, in order. */
  readonly finished = new Set<string>();
  /** A new tab: its copy is what the browser holds now. */
  tab(): Tab {
    const t = new Tab(this);
    this.tabs.push(t);
    return t;
  }
  /** Every message delivered: every tab's copy is the browser's. */
  settle() {
    for (const t of this.tabs) t.deliver(Infinity);
  }
}

export class Tab {
  readonly copy: Map<string, string>;
  readonly inbox: Msg[] = [];
  /** Without IndexedDB (or with it failing), as before Entries.finished. */
  noFinished = false;
  constructor(private readonly origin: Origin) {
    this.copy = new Map(origin.shared);
  }
  get(k: string) {
    return this.copy.get(k) ?? null;
  }
  /** Written to this tab's copy and the browser's at once; to the other tabs' copies later (their inboxes, in order). */
  write(k: string, v: string | null) {
    for (const m of [this.copy, this.origin.shared]) v === null ? m.delete(k) : m.set(k, v);
    for (const t of this.origin.tabs) if (t !== this) t.inbox.push([k, v]);
  }
  /** Take the first `n` messages waiting (between two of this tab's tasks). */
  deliver(n: number) {
    for (const [k, v] of this.inbox.splice(0, n)) v === null ? this.copy.delete(k) : this.copy.set(k, v);
  }
  /** The app's store (src/web/local-store.ts), over this tab's copy. */
  store(key: string): ProofStore {
    const prefix = `${key}#`;
    return {
      load: async () => this.get(key),
      save: async (d) => this.write(key, d || null),
      entries: {
        all: () => new Map([...this.copy].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v])),
        get: (id) => this.get(prefix + id),
        set: (id, d) => this.write(prefix + id, d),
        remove: (id) => this.write(prefix + id, null),
        ...(!this.noFinished && { finished: { add: async (id) => void this.origin.finished.add(prefix + id), has: async (id) => this.origin.finished.has(prefix + id) } }),
      },
    };
  }
  /** The store of before R1's fix: one entry, read, merged and written at once. */
  single(key: string): ProofStore {
    return { load: async () => this.get(key), save: async (d) => this.write(key, d || null), read: () => this.get(key) };
  }
}

