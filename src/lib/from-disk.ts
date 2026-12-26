/**
 * Files are answered with as they are read, a little at a time, no faster
 * than the client takes them. Read whole for each request, a few clients that
 * ask for large ones and read nothing would fill the memory.
 */
import { createReadStream } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { ServerResponse } from 'node:http';

/** A client that takes nothing at all for so long is let go (ms). */
const STALLED_MS = 120_000;

/** A file (or part of it) that is open, to answer with. Whoever opens it hands it to `endWith`, or closes it. */
export class FromDisk {
  private constructor(
    private readonly file: FileHandle,
    readonly from: number,
    readonly length: number,
  ) {}
  /** Undefined if there is no such file; other errors are thrown. `to` is not part of it. */
  static async open(path: string, from = 0, to = Infinity): Promise<FromDisk | undefined> {
    const file = await open(path, 'r').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? undefined : Promise.reject(e)));
    if (!file) return undefined;
    try {
      const { size } = await file.stat();
      return new FromDisk(file, from, Math.max(0, Math.min(size, to) - from));
    } catch (e) {
      await file.close();
      throw e;
    }
  }
  close(): Promise<void> {
    return this.file.close();
  }
  async sendTo(res: ServerResponse): Promise<void> {
    if (!this.length || res.destroyed) {
      await this.close();
      return void res.end();
    }
    res.setTimeout(STALLED_MS, () => res.destroy());
    // (It closes the file, whatever becomes of the client.)
    await pipeline(createReadStream('', { fd: this.file, start: this.from, end: this.from + this.length - 1 }), res).catch(() => res.destroy());
  }
}

/** Answer with text, bytes or a file. */
export async function endWith(res: ServerResponse, status: number, headers: Record<string, string>, body: string | Uint8Array | FromDisk): Promise<void> {
  if (!(body instanceof FromDisk)) return void res.writeHead(status, headers).end(body);
  try {
    res.writeHead(status, { ...headers, 'Content-Length': String(body.length) });
  } catch (e) {
    await body.close();
    throw e;
  }
  // (Not waited for: a slow client holds up nobody, nor the end of the program.)
  void body.sendTo(res).catch(() => res.destroy());
}
