/**
 * A file with one JSON value a line, added to as things happen (a relay's
 * events, a site's log). A power cut or a full disk can leave its last line
 * cut short: that line is passed over when the file is read, and what is
 * added after it begins on a line of its own.
 */
import { createReadStream } from 'node:fs';
import { appendFile, open, rename, rm } from 'node:fs/promises';

/** The values, one after another (the file may be larger than a string can be); none if there is no such file. */
export async function* jsonLines<T>(path: string): AsyncGenerator<T> {
  const read = function* (lines: string[]) {
    for (const l of lines) {
      let v: T | undefined;
      try {
        v = JSON.parse(l) as T;
      } catch {
        // cut short, or empty
      }
      if (v !== undefined) yield v;
    }
  };
  let rest = '';
  try {
    for await (const part of createReadStream(path, 'utf8') as AsyncIterable<string>) {
      const lines = (rest + part).split('\n');
      rest = lines.pop()!;
      yield* read(lines);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  yield* read([rest]);
}

/** Writes to such a file, one thing after another. What could not be written rejects. */
export function lineFile(path: string) {
  let whole = false; // (whether what was written last ends with its line: not known at the start)
  let last: Promise<void> = Promise.resolve();
  const next = (f: () => Promise<void>) => (last = last.catch(() => undefined).then(f));
  return {
    add: (value: unknown) =>
      next(async () => {
        const before = whole ? '' : '\n';
        whole = false;
        await appendFile(path, `${before}${JSON.stringify(value)}\n`);
        whole = true;
      }),
    /** Only these from now on: the old file stays until the new one is on disk (as in writeWhole; in parts, as they may be many). */
    rewrite: (values: Iterable<unknown>) =>
      next(async () => {
        const f = await open(`${path}.new`, 'w', 0o600);
        try {
          let part = '';
          for (const v of values) {
            part += `${JSON.stringify(v)}\n`;
            if (part.length < 1_000_000) continue;
            await f.appendFile(part);
            part = '';
          }
          await f.appendFile(part);
          await f.sync();
        } catch (e) {
          await rm(`${path}.new`, { force: true }).catch(() => undefined); // (on a full disk it takes the last room there is)
          throw e;
        } finally {
          await f.close();
        }
        await rename(`${path}.new`, path);
        whole = true;
      }),
  };
}
