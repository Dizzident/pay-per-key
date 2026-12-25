/**
 * The downloaded search index between visits: IndexedDB (localStorage holds
 * about 5 MB). Packs by their sha256, their sizes beside them (to say how much
 * is kept without reading it all), and one record of the index they make.
 * Used by the page (writes, counts) and by the search worker (`readPack`).
 *
 * What is here is public data, but that it is here says this viewer
 * downloaded an index: to this site's own scripts and whoever uses this
 * browser. "Delete it" in Network & wallet removes all of it.
 */
import type { HeldRecord, IndexStore } from './full-search.ts';

const DB = 'ppk-search-index';
const HELD = 'held';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      for (const s of ['packs', 'sizes', 'meta']) r.result.createObjectStore(s);
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB did not open'));
    r.onblocked = () => reject(new Error('IndexedDB is held by another version of this page'));
  });
}
/** One transaction: `fn` queues its requests at once; settled when all of it is on disk, or none of it. */
function write(db: IDBDatabase, fn: (s: (name: string) => IDBObjectStore) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(['packs', 'sizes', 'meta'], 'readwrite', { durability: 'strict' });
    t.oncomplete = () => resolve();
    t.onabort = () => reject(t.error ?? new Error('IndexedDB refused the write'));
    fn((name) => t.objectStore(name));
  });
}
const ask = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => ((r.onsuccess = () => resolve(r.result)), (r.onerror = () => reject(r.error))));

let shared: Promise<IDBDatabase> | undefined;
/** A pack as kept (checked by whoever reads it). */
export async function readPack(sha: string): Promise<Uint8Array | undefined> {
  const db = await (shared ??= open());
  return (await ask(db.transaction('packs').objectStore('packs').get(sha))) as Uint8Array | undefined;
}

export class BrowserIndexStore implements IndexStore {
  private db?: IDBDatabase;
  private opening?: Promise<void>;
  private sizes = new Map<string, number>();
  private held?: HeldRecord;

  /** False if IndexedDB cannot be used here (some private windows): `init` says. */
  get lasting() {
    return !!this.db;
  }

  init(): Promise<void> {
    return (this.opening ??= this.read());
  }
  refresh(): Promise<void> {
    return (this.opening = this.read());
  }
  private async read() {
    try {
      this.db ??= await open();
    } catch {
      return; // nothing is kept, and nothing can be
    }
    const t = this.db.transaction(['sizes', 'meta']);
    const [shas, sizes, held] = await Promise.all([ask(t.objectStore('sizes').getAllKeys()), ask(t.objectStore('sizes').getAll()), ask(t.objectStore('meta').get(HELD))]);
    this.sizes = new Map(shas.map((s, i) => [String(s), Number(sizes[i])]));
    this.held = held as HeldRecord | undefined;
  }

  has(sha: string) {
    return this.sizes.has(sha);
  }
  get(sha: string) {
    return this.db ? readPack(sha) : Promise.resolve(undefined);
  }
  async set(sha: string, pack: Uint8Array) {
    if (!this.db) throw new Error('nothing can be kept in this browser');
    await write(this.db, (s) => (s('packs').put(pack, sha), s('sizes').put(pack.length, sha)));
    this.sizes.set(sha, pack.length);
  }
  record() {
    return this.held;
  }
  bytes() {
    return [...this.sizes.values()].reduce((a, b) => a + b, 0);
  }
  async hold(r: HeldRecord, keep: Set<string>) {
    if (!this.db) throw new Error('nothing can be kept in this browser');
    const gone = [...this.sizes.keys()].filter((x) => !keep.has(x));
    await write(this.db, (s) => {
      s('meta').put(r, HELD);
      for (const x of gone) s('packs').delete(x), s('sizes').delete(x);
    });
    this.held = r;
    for (const x of gone) this.sizes.delete(x);
  }
  async drop(shas: string[]) {
    if (!this.db) return;
    await write(this.db, (s) => {
      for (const x of shas) s('packs').delete(x), s('sizes').delete(x);
    });
    for (const x of shas) this.sizes.delete(x);
  }
  async clear() {
    if (this.db) await write(this.db, (s) => (s('packs').clear(), s('sizes').clear(), s('meta').clear()));
    this.sizes.clear();
    this.held = undefined;
  }
  async free() {
    const e = await navigator.storage?.estimate?.();
    return e?.quota !== undefined && e.usage !== undefined ? Math.max(0, e.quota - e.usage) : undefined;
  }
}
