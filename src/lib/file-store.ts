import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { Mint, deserializeProofs } from '@cashu/cashu-ts';
import { onceMintAnswers } from './keysets.ts';
import { StateDb } from './state-db.ts';
import { mintId, normalizeMint } from './multi-mint.ts';
import { writeWhole } from './write-whole.ts';
import { WalletTaken, type ProofStore } from './viewer-wallet.ts';

/** What a file holds; null only if there is none. Any other error is thrown: whoever took that for "nothing yet" would soon write over it. */
export const readIfThere = (path: string): Promise<string | null> =>
  readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw new Error(`cannot read ${path}, which was left as it is: ${e.message}`);
  });

/** The JSON in a file; undefined only if there is no file. Whether it cannot be read or is damaged: the error names it, and it stays as it is. */
export async function readRecord<T>(path: string): Promise<T | undefined> {
  const text = await readIfThere(path);
  return text === null ? undefined : (parsed(path, text) as T);
}
function parsed(path: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // (Not why: a parser's reason quotes what it read, which may be keys or money.)
    throw new Error(`${path} is damaged: mend it by hand, or put a copy back. It was left as it is`);
  }
}

/** Node proof store: a JSON file readable only by its owner. */
export const fileStore = (path: string): ProofStore => ({
  load: async () => {
    const text = await readIfThere(path);
    if (text !== null) parsed(path, text);
    return text;
  },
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
  const file = fileStore(path);
  return {
    ...file,
    // (Empty once what it held is in the database: that is no damage.)
    load: async () => ((await readIfThere(path)) === '' ? null : file.load()),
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

/** The keysets of the ecash in a wallet file (`fileStore` or `fileWallet`), in its payments under way and in the channels kept beside it, without taking the wallet. */
async function keysetsIn(path: string): Promise<Set<string>> {
  const text = await readIfThere(path);
  type Melt = { proofs: string[] };
  const data = text ? (parsed(path, text) as string[] | { proofs?: string[]; pendingMelts?: Melt[] }) : [];
  const proofs = Array.isArray(data) ? [...data] : [...(data.proofs ?? []), ...(data.pendingMelts ?? []).flatMap((m) => m.proofs)];
  if (existsSync(`${path}.db`)) {
    const db = new StateDb(`${path}.db`);
    try {
      for (const [id, x] of db.table<string>('wallet').all()) {
        if (id.startsWith('p:')) proofs.push(x);
        else if (id.startsWith('m:')) proofs.push(...(JSON.parse(x) as Melt).proofs);
      }
    } finally {
      db.close();
    }
  }
  const channels = path.replace(/wallet\.json$/, 'channels.json');
  const kept = channels === path ? undefined : await readRecord<{ params?: { keyset_id?: string } }[]>(channels);
  return new Set([...deserializeProofs(proofs).map((p) => p.id), ...(Array.isArray(kept) ? kept : []).flatMap((c) => c?.params?.keyset_id ?? [])]);
}

/**
 * The files of a program that may be started at another mint one day: `path` belongs to one mint, and every other mint
 * has files of its own. Ecash is worth something only at its own mint: two mints' in one wallet would be counted
 * together, and payments with it refused. Whose `path` is, the ecash in it says, whatever the mint's address is now;
 * if there is none in it, `<path>.mint`, written at its first use.
 */
export async function filesAt(path: string, mintUrl: string): Promise<{ /** Its own name for this file. */ of: (path: string) => string; /** The mint of the files without a name of their own, if it is another. */ other?: string }> {
  const mint = normalizeMint(mintUrl);
  const first = (await readRecord<{ mint: string }>(`${path}.mint`))?.mint;
  if (first === mint) return { of: (p) => p };
  const ids = await keysetsIn(path);
  const its = ids.size ? (await onceMintAnswers(() => new Mint(mint).getKeySets(), console.error)).keysets.some((k) => ids.has(k.id)) : !first;
  if (its) {
    await writeWhole(`${path}.mint`, JSON.stringify({ mint }));
    return { of: (p) => p };
  }
  return { of: (p) => join(dirname(p), `${basename(p, extname(p))}-${mintId(mint)}${extname(p)}`), other: first ?? '(another one)' };
}

/** `fileWallet` for a program that is told its mint each time it starts: another mint has a file of its own (`filesAt`), and so has what is kept beside it. */
export async function fileWalletAt(path: string, mintUrl: string): ReturnType<typeof fileWallet> {
  const files = await filesAt(path, mintUrl);
  if (files.other) console.error(`the ecash of the mint ${files.other} stays in ${path}, and is not counted here`);
  const store = await fileWallet(files.of(path));
  const beside = store.beside;
  return Object.assign(store, { beside: (p: string) => beside(files.of(p)) });
}
