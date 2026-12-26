/**
 * An address without the slashes at its end. In one pass from the end: the
 * short expression for this (slashes, then the end) begins anew at each slash
 * of a run that something else follows, so that a stranger's address of 100 kB
 * kept a key server busy for seconds.
 */
export function noEndSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}
/** The longest address or name that is taken from strangers. */
export const MAX_NAME = 1_000;
