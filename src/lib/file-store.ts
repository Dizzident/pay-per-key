import { readFile, writeFile } from 'node:fs/promises';
import type { ProofStore } from './viewer-wallet.ts';

/** Node proof store: a JSON file readable only by its owner. */
export const fileStore = (path: string): ProofStore => ({
  load: () =>
    readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    }),
  save: (data) => writeFile(path, data, { mode: 0o600 }),
});
