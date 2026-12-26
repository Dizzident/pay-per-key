/**
 * Write a file whole or not at all: to a temporary file beside it, on disk,
 * then renamed over it. A crash part-way leaves the old one, where writeFile
 * leaves it cut short or empty (review 55, L3: files that hold money). Writes
 * to one path go one after another, in the order asked.
 */
import { randomBytes } from 'node:crypto';
import { access, link, open, rename, rm } from 'node:fs/promises';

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

/** The same for a file that is made once and for all: only if there is none yet, also when two programs do this at once. Whether this one made it. */
export async function writeFirst(path: string, data: string): Promise<boolean> {
  const mine = `${path}.${randomBytes(6).toString('hex')}.new`;
  try {
    await writeWhole(mine, data);
    await link(mine, path);
    return true;
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === 'EEXIST') return false;
    // (Not every disk has links: there the two could still meet, in the time between these two calls.)
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS') throw e;
    if (await access(path).then(() => true, () => false)) return false;
    await rename(mine, path);
    return true;
  } finally {
    await rm(mine, { force: true });
  }
}
