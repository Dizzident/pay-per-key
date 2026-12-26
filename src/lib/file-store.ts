import { readFile } from 'node:fs/promises';
import { StateDb } from './state-db.ts';
import { writeWhole } from './write-whole.ts';
import type { ProofStore } from './viewer-wallet.ts';

/** Node proof store: a JSON file readable only by its owner. */
export const fileStore = (path: string): ProofStore => ({
  load: () =>
    readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    }),
  save: (data) => writeWhole(path, data),
});

/**
 * The wallet of a program: like `fileStore`, but each proof and each
 * operation under way has an entry of its own (ProofStore.entries), in a
 * database beside the file (`<path>.db`; what the file holds is moved into it
 * once). So a swap whose answer the program did not live to hear is settled
 * with the mint, not tried for ever with ecash that is spent. One program at
 * a time: LeaseHeld if another has it open.
 */
export async function fileWallet(path: string): Promise<ProofStore & { close(): void }> {
  const db = new StateDb(`${path}.db`);
  const lease = await db.takeLease('wallet').catch((e: Error) => {
    db.close();
    throw e;
  });
  const t = db.table<string>('wallet');
  return {
    ...fileStore(path),
    entries: {
      sole: true,
      all: () => new Map(t.all()),
      get: (id) => t.get(id) ?? null,
      set: (id, data) => t.put(id, data),
      remove: (id) => t.delete(id),
      together: (fn) => db.atomic(fn),
    },
    close: () => {
      lease.release();
      db.close();
    },
  };
}
