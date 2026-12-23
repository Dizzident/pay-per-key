import type { ProofStore } from '../lib/viewer-wallet.ts';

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
