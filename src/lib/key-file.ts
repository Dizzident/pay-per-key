/**
 * Files that hold keys. One that cannot be read, or is damaged, makes these
 * throw and stays as it is: new keys written over the old ones would cost
 * everything that is locked to those, and the identity they stand for.
 */
import { readIfThere } from './file-store.ts';
import { writeWhole } from './write-whole.ts';

/** What the file holds; undefined only if there is none. */
export async function readKeys<T extends object>(path: string): Promise<T | undefined> {
  const text = await readIfThere(path);
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    // (Not why: the reason a parser gives may quote the keys.)
    throw new Error(`${path} holds keys, but it is damaged: mend it by hand, or put a copy back. It was left as it is`);
  }
}

/** What the file holds, or what `make` gives, written there, if there is none. */
export async function keyFile<T extends object>(path: string, make: () => T | Promise<T>): Promise<{ keys: T; made: boolean }> {
  const had = await readKeys<T>(path);
  if (had) return { keys: had, made: false };
  const keys = await make();
  await writeWhole(path, JSON.stringify(keys, null, 2));
  return { keys, made: true };
}
