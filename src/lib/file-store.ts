import { readFile } from 'node:fs/promises';
import { StateDb } from './state-db.ts';
import { writeWhole } from './write-whole.ts';
import { WalletTaken, type ProofStore } from './viewer-wallet.ts';

/** What a file holds; null only if there is none. Any other error is thrown: whoever took that for "nothing yet" would soon write over it. */
export const readIfThere = (path: string): Promise<string | null> =>
  readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw new Error(`cannot read ${path}, which was left as it is: ${e.message}`);
  });

/** Node proof store: a JSON file readable only by its owner. */
export const fileStore = (path: string): ProofStore => ({
  load: () => readIfThere(path),
  save: (data) => writeWhole(path, data),
});

/**
 * The wallet of a program: like `fileStore`, but each proof and each
 * operation under way has an entry of its own (ProofStore.entries), in a
 * database beside the file (`<path>.db`; what the file holds is moved into it
 * once). So a swap whose answer the program did not live to hear is settled
 * with the mint, not tried for ever with ecash that is spent. One program at
 * a time: LeaseHeld if another has it open. One that was paused (Ctrl-Z) for
 * longer than the lease may find on waking that another has taken the wallet
 * over: it writes nothing any more, neither here nor to files `beside` it.
 */
export async function fileWallet(path: string): Promise<ProofStore & { close(): void; /** A file that goes with the wallet (its channels): written only while the wallet is ours. */ beside(path: string): ProofStore }> {
  const db = new StateDb(`${path}.db`);
  const lease = await db.takeLease('wallet').catch((e: Error) => {
    db.close();
    throw e;
  });
  const t = db.table<string>('wallet');
  let closed = false;
  const ours = () => {
    if (!closed && !lease.held()) throw new WalletTaken(`another program has taken over the wallet ${path} while this one was paused`);
  };
  return {
    ...fileStore(path),
    entries: {
      sole: true,
      all: () => new Map(t.all()),
      get: (id) => t.get(id) ?? null,
      set: (id, data) => db.atomic(() => (ours(), t.put(id, data))),
      remove: (id) => db.atomic(() => (ours(), void t.delete(id))),
      together: (fn) => db.atomic(() => (ours(), fn())),
    },
    beside: (file) => {
      const f = fileStore(file);
      return { load: f.load, save: async (data) => (ours(), f.save(data)) };
    },
    close: () => {
      closed = true;
      lease.release();
      db.close();
    },
  };
}
