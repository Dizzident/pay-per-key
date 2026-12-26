/** Answers from addresses that others chose are read up to a limit: a time limit alone lets a fast sender fill the memory. */

/** A response's body, or undefined when it is longer than `max` bytes (the rest is not taken). */
export async function readAtMost(res: Response, max: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const from = res.body?.getReader();
  if (from) {
    for (;;) {
      const { done, value } = await from.read();
      if (done) break;
      size += value.length;
      if (size > max) return void from.cancel().catch(() => undefined);
      parts.push(value);
    }
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) (all.set(p, at), (at += p.length));
  return all;
}

/** A short text answer (1 MiB at most, unless said otherwise). Throws when it is longer. */
export async function textAtMost(res: Response, max = 1 << 20): Promise<string> {
  const b = await readAtMost(res, max);
  if (!b) throw new Error(`the answer is longer than ${max} bytes`);
  return new TextDecoder().decode(b);
}
/** The same, read as JSON. */
export const jsonAtMost = async <T>(res: Response, max?: number): Promise<T> => JSON.parse(await textAtMost(res, max)) as T;
/** What a server says in a refusal, for a message: never fails. */
export const said = (res: Response): Promise<string> => readAtMost(res, 64 << 10).then((b) => (b ? new TextDecoder().decode(b) : '(a long answer)'), () => '(no more than that)');
