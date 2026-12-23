/**
 * Is something serving `url`? `answers`: it answered (any status); `silent`:
 * it took the connection and did not answer within `ms`; `free`: nothing
 * there (the connection failed). Never waits longer than `ms`.
 */
export function probe(url: string, ms: number): Promise<'answers' | 'silent' | 'free'> {
  return fetch(url, { signal: AbortSignal.timeout(ms) }).then(
    async (r) => (await r.body?.cancel(), 'answers' as const),
    (e: Error) => (e.name === 'TimeoutError' ? ('silent' as const) : ('free' as const)),
  );
}

/** Does `url` answer OK within `ms`? */
export const answersOk = (url: string, ms: number): Promise<boolean> => fetch(url, { signal: AbortSignal.timeout(ms) }).then((r) => r.ok, () => false);
