import type { ProofStore } from '../lib/viewer-wallet.ts';

/** How long a finished operation is remembered: far longer than a write takes to reach another tab. */
const FINISHED_MS = 10 * 60_000;
let db: Promise<IDBDatabase> | undefined;
const finishedDb = () =>
  (db ??= new Promise<IDBDatabase>((done, fail) => {
    const r = indexedDB.open('ppk-finished', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('ops');
    r.onsuccess = () => done(r.result);
    r.onerror = r.onblocked = () => fail(r.error ?? new Error('blocked'));
  }).catch((e) => ((db = undefined), Promise.reject(e))));
async function inFinished<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const d = await finishedDb();
  return new Promise((done, fail) => {
    const t = d.transaction('ops', mode);
    const r = run(t.objectStore('ops'));
    t.oncomplete = () => done(r?.result);
    t.onerror = t.onabort = () => fail(t.error);
  });
}
/** The old ones go: at every operation, and whenever the site is opened. */
function prune(s: IDBObjectStore) {
  const c = s.openCursor();
  c.onsuccess = () => {
    if (!c.result) return;
    if (!(Date.now() - (c.result.value as number) < FINISHED_MS)) c.result.delete();
    c.result.continue();
  };
}
/** Entries.finished, for the store `key`: in IndexedDB, whose transactions the browser orders over all tabs. */
const finished = (key: string) => ({
  add: async (id: string) => {
    await inFinished('readwrite', (s) => {
      s.put(Date.now(), `${key}#${id}`);
      prune(s);
    });
  },
  has: async (id: string) => (await inFinished<unknown>('readonly', (s) => s.get(`${key}#${id}`))) !== undefined,
});

/**
 * A wallet's proofs, or a ChannelPayer's channels, in localStorage, shared by
 * the app's tabs (ProofStore). Each item is a key of its own, `<key>#<id>`:
 * each proof, each Lightning payment in flight, each channel. A tab writes
 * only the keys of what it added, changed or removed, at once.
 *
 * Why one key per item (audit 2026-12-22, R1): Chromium gives each tab's
 * renderer process its own copy of localStorage, and a write reaches another
 * tab's copy only later, as a message. With one key for the whole list, two
 * tabs that read, merge and write at the same moment (two payments answered
 * together, or two tabs closed together) each merged into the same old copy,
 * and the second write erased the first: a tab's change was lost, a spent
 * proof came back, a channel given away came back as open. With a key per
 * item they write different keys. A Web Lock would not do: it is
 * asynchronous, and the give-away at pagehide cannot wait for one.
 *
 * `key` itself holds only data from before (one list), which the wallet and
 * the channel payer move into the items' keys when they load.
 */
export function localStore(key: string): ProofStore {
  const prefix = `${key}#`;
  if (typeof indexedDB !== 'undefined') void inFinished('readwrite', prune).catch(() => undefined);
  return {
    load: async () => localStorage.getItem(key),
    save: async (data) => (data ? localStorage.setItem(key, data) : localStorage.removeItem(key)),
    entries: {
      all: () => {
        const out = new Map<string, string>();
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k === null || !k.startsWith(prefix)) continue;
          const v = localStorage.getItem(k);
          if (v !== null) out.set(k.slice(prefix.length), v);
        }
        return out;
      },
      get: (id) => localStorage.getItem(prefix + id),
      set: (id, data) => localStorage.setItem(prefix + id, data),
      remove: (id) => localStorage.removeItem(prefix + id),
      ...(typeof indexedDB !== 'undefined' && { finished: finished(key) }),
    },
  };
}

/** Remove everything a localStore(key) holds (the vault's restore from words starts from nothing). */
export function clearLocalStore(key: string) {
  const prefix = `${key}#`;
  const gone: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k === key || k?.startsWith(prefix)) gone.push(k);
  }
  for (const k of gone) localStorage.removeItem(k);
}
