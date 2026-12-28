/**
 * What discovery remembers about the viewer, kept only in this browser's
 * storage and never sent anywhere (GAPS D3): the watch history (off unless
 * the viewer turns it on), the curator lists they follow, and their choices
 * about relay search and crediting curators.
 *
 * Storage is injected so the tests can run it in Node.
 */
import type { Watched } from '../../tube/discovery.ts';

export interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

/**
 * Keep a watch history by default? No: the most private default (the user's
 * rule). Recommendations still work from subscriptions, followed lists and
 * public popularity; the viewer can turn history on, and off again, which
 * forgets it.
 */
export const KEEP_HISTORY_BY_DEFAULT = false;
/** At most this many entries, none older than this. */
export const HISTORY_MAX = 200;
export const HISTORY_MAX_AGE_DAYS = 90;

const K = {
  on: 'tube:history:on',
  list: 'tube:history',
  lists: 'tube:curators',
  searchRelays: 'tube:search-relays',
  creditCurators: 'tube:credit-curators',
  curatorSk: 'tube:curator-sk',
  index: 'tube:index',
};

function read<T>(kv: KV, k: string, d: T): T {
  try {
    const v = kv.getItem(k);
    return v === null ? d : (JSON.parse(v) as T);
  } catch {
    return d;
  }
}

export class LocalState {
  constructor(private readonly kv: KV) {}

  // ---- history

  get keepHistory(): boolean {
    const v = this.kv.getItem(K.on);
    return v === null ? KEEP_HISTORY_BY_DEFAULT : v === '1';
  }

  /** Turning history off forgets what was kept. */
  setKeepHistory(on: boolean) {
    this.kv.setItem(K.on, on ? '1' : '0');
    if (!on) this.forgetHistory();
  }

  history(now = Math.floor(Date.now() / 1000)): Watched[] {
    if (!this.keepHistory) return [];
    return read<Watched[]>(this.kv, K.list, []).filter((w) => now - w.at < HISTORY_MAX_AGE_DAYS * 86_400);
  }

  /** Record a viewing, if the viewer keeps a history; otherwise nothing is written. */
  recordWatch(v: { address: string; pubkey: string; hashtags: string[] }, now = Math.floor(Date.now() / 1000)) {
    if (!this.keepHistory) return;
    const list = this.history(now).filter((w) => w.address !== v.address);
    list.unshift({
      address: v.address,
      author: v.pubkey,
      tags: v.hashtags.slice(0, 20),
      at: now,
    });
    try {
      this.kv.setItem(K.list, JSON.stringify(list.slice(0, HISTORY_MAX)));
    } catch {
      // (No room in this browser: the video plays all the same, and is not in the history.)
    }
  }

  forgetHistory() {
    this.kv.removeItem(K.list);
  }

  // ---- curator lists followed (by list address)

  get followedLists(): Set<string> {
    return new Set(read<string[]>(this.kv, K.lists, []));
  }

  setFollowList(address: string, on: boolean) {
    const s = this.followedLists;
    if (on) s.add(address);
    else s.delete(address);
    this.kv.setItem(K.lists, JSON.stringify([...s]));
  }

  // ---- choices

  /** Send search queries to relays (NIP-50)? Default no: they would see the query. */
  get searchRelays(): boolean {
    return this.kv.getItem(K.searchRelays) === '1';
  }
  set searchRelays(on: boolean) {
    this.kv.setItem(K.searchRelays, on ? '1' : '0');
  }

  /**
   * Credit a curator when a paid viewing came through its list? Default no:
   * it tells the creator's key server which curator's list led the viewer
   * there, with every key bought. With it off, the site is credited as
   * before.
   */
  get creditCurators(): boolean {
    return this.kv.getItem(K.creditCurators) === '1';
  }
  set creditCurators(on: boolean) {
    this.kv.setItem(K.creditCurators, on ? '1' : '0');
  }

  /** A key for publishing the viewer's own list: separate from the comment key, so lists and comments are not linked (GAPS V4). */
  curatorKey(make: () => string): string {
    let sk = this.kv.getItem(K.curatorSk);
    if (!sk) {
      sk = make();
      this.kv.setItem(K.curatorSk, sk);
    }
    return sk;
  }

  // ---- the local search index (public listings, not views)

  loadIndex<T>(): T | undefined {
    return read<T | undefined>(this.kv, K.index, undefined);
  }
  saveIndex(index: unknown) {
    try {
      this.kv.setItem(K.index, JSON.stringify(index));
    } catch {
      // Storage full: search falls back to what is in memory this session.
    }
  }
  forgetIndex() {
    this.kv.removeItem(K.index);
  }
}
