/**
 * Write a file whole or not at all: to a temporary file beside it, on disk,
 * then renamed over it. A crash part-way leaves the old one, where writeFile
 * leaves it cut short or empty (review 55, L3: files that hold money). Writes
 * to one path go one after another, in the order asked.
 */
import { open, rename } from 'node:fs/promises';

/** What was renamed in a folder may be undone by a power cut until the folder itself is on disk: for files that must not come back, or go, that way. */
export async function syncFolder(path: string): Promise<void> {
  const f = await open(path, 'r').catch(() => undefined); // (not every system opens folders, or syncs them)
  await f?.sync().catch(() => undefined);
  await f?.close();
}

const last = new Map<string, Promise<void>>();

export function writeWhole(path: string, data: string | Uint8Array, mode = 0o600): Promise<void> {
  const run = (last.get(path) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const f = await open(`${path}.new`, 'w', mode);
    try {
      await f.writeFile(data);
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(`${path}.new`, path);
  });
  last.set(path, run);
  void run.catch(() => undefined).then(() => last.get(path) === run && last.delete(path));
  return run;
}
