/**
 * Files that hold keys. One that cannot be read, or is damaged, makes this
 * throw and stays as it is: new keys written over the old ones would cost
 * everything that is locked to those, and the identity they stand for.
 */
import { readRecord } from './file-store.ts';
import { writeWhole } from './write-whole.ts';

/** What the file holds, or what `make` gives, written there, if there is none. */
export async function keyFile<T extends object>(path: string, make: () => T | Promise<T>): Promise<{ keys: T; made: boolean }> {
  const had = await readRecord<T>(path);
  if (had) return { keys: had, made: false };
  const keys = await make();
  await writeWhole(path, JSON.stringify(keys, null, 2));
  return { keys, made: true };
}
