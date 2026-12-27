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

/** `usedBefore`: the mint of what was kept before the mints were written down (asked for only then). */
export function mintTables(db: StateDb, mints: string[], usedBefore?: () => string | undefined): MintTables {
  const named = [...new Set(mints.map(normalizeMint))];
  if (!named.length) throw new Error('no mint named');
  const table = db.table<{ plain?: true }>('mints');
  const plain = table.all().find(([, x]) => x.plain)?.[0] ?? normalizeMint(usedBefore?.() ?? named[0]!);
  table.put(plain, { plain: true });
  for (const url of named) if (!table.has(url)) table.put(url, {});
  return { named, all: [...new Set([...named, ...table.keys()])], plain, of: (url) => (url === plain ? db : tablesOf(db, url)) };
}

/** Once one is open, the others have so long to be there from the start too. */
const OTHERS_MS = 3000;
/**
 * Open every one of them, each by itself: those that do not answer later (`retry`, now and then). Waits until one that is
 * named now is open: without any there is nothing to work with.
 */
export async function openEach<T>(t: MintTables, open: (url: string) => Promise<T>, away: (e: unknown) => boolean, log: (m: string) => void): Promise<{ at: Map<string, T>; /** Try one again, unless it is open. */ retry: (url: string) => Promise<void> }> {
  const at = new Map<string, T>();
  const said = new Set<string>();
  const opening = new Map<string, Promise<void>>();
  let first: () => void;
  const oneOpen = new Promise<void>((r) => (first = r));
  const tryIt = async (url: string) => {
    try {
      at.set(url, await open(url));
      if (said.delete(url)) log(`the mint ${url} answers`);
      if (t.named.includes(url)) first();
    } catch (e) {
      if (!away(e) && t.all.length === 1) throw e; // (with others, one that is wrong stops nothing)
      if (!said.has(url)) log(`waiting for the mint ${url}: ${(e as Error).message}`);
      said.add(url);
    }
  };
  const retry = (url: string): Promise<void> => {
    if (at.has(url)) return Promise.resolve();
    const p = opening.get(url) ?? tryIt(url).finally(() => opening.delete(url));
    opening.set(url, p);
    return p;
  };
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  let started = false;
  const keepTrying = async (url: string) => {
    for (let i = 0; !started; i++) {
      await retry(url);
      if (at.has(url)) return;
      await sleep(Math.min(60_000, 1000 * 1.5 ** Math.min(i, 12)));
    }
  };
  // (Each by itself: one that hangs does not keep another, which comes up later, from being found.)
  await Promise.race([oneOpen, Promise.all(t.all.map(keepTrying)).then(() => oneOpen)]);
  started = true;
  await Promise.race([Promise.allSettled([...opening.values()]), sleep(OTHERS_MS)]);
  return { at, retry };
}
/** Several jobs begun together. */
export const everyOne = (jobs: (() => void)[]) => () => jobs.forEach((f) => f());
