/**
 * Whose tables are whose, in the database of a program that works at several mints: those without a prefix are of the
 * mint that the program first used (all of them were, before there could be several), and each other mint has its own.
 * Kept by the mint's address, as its owner may name another first at any start.
 */
import { normalizeMint } from './multi-mint.ts';
import { tablesOf } from './mint-purse.ts';
import type { StateDb } from './state-db.ts';

export interface MintTables {
  /** The mints named now, the first first. */
  named: string[];
  /** Those, and any used before: money may be left there. */
  all: string[];
  /** The mint of the tables without a prefix. */
  plain: string;
  of: (url: string) => StateDb;
}

export function mintTables(db: StateDb, mints: string[], usedBefore?: string): MintTables {
  const named = [...new Set(mints.map(normalizeMint))];
  if (!named.length) throw new Error('no mint named');
  const table = db.table<{ plain?: true }>('mints');
  const plain = table.all().find(([, x]) => x.plain)?.[0] ?? normalizeMint(usedBefore ?? named[0]!);
  table.put(plain, { plain: true });
  for (const url of named) if (!table.has(url)) table.put(url, {});
  return { named, all: [...new Set([...named, ...table.keys()])], plain, of: (url) => (url === plain ? db : tablesOf(db, url)) };
}

/**
 * Open every one of them: those that do not answer later (`retry`, now and then). Waits until one that is named now is
 * open: without any there is nothing to work with.
 */
export async function openEach<T>(t: MintTables, open: (url: string) => Promise<T>, away: (e: unknown) => boolean, log: (m: string) => void): Promise<{ at: Map<string, T>; retry: () => Promise<void> }> {
  const at = new Map<string, T>();
  let running: Promise<void> | undefined;
  const retry = () =>
    (running ??= (async () => {
      await Promise.all(t.all.filter((url) => !at.has(url)).map(async (url) => {
        try {
          at.set(url, await open(url));
          if (said.delete(url)) log(`the mint ${url} answers`);
        } catch (e) {
          if (!away(e) && t.all.length === 1) throw e; // (with others, one that is wrong stops nothing)
          if (!said.has(url)) log(`waiting for the mint ${url}: ${(e as Error).message}`);
          said.add(url);
        }
      }));
    })().finally(() => (running = undefined)));
  const said = new Set<string>();
  for (let i = 0; ; i++) {
    await retry();
    if (t.named.some((url) => at.has(url))) return { at, retry };
    await new Promise((r) => setTimeout(r, Math.min(60_000, 1000 * 1.5 ** Math.min(i, 12))));
  }
}
