/** NIP-98-style HTTP auth: a fresh signed event naming the URL and method. (Whoever checks one accepts each event once, where that matters.) */
import { verifyEvent } from 'nostr-tools/pure';
import { sign, type NostrEvent } from '../tube/nostr.ts';

/** How far an auth event's time may be from ours (seconds). */
export const AUTH_WINDOW = 120;

/** The Authorization header for a request, signed with `sk` (a Nostr key; a lock key works too, as its x-only key). */
export const authHeader = (method: string, url: string, sk: string, tags: string[][] = []) =>
  `Nostr ${Buffer.from(JSON.stringify(sign({ kind: 27235, content: '', tags: [['u', url], ['method', method], ...tags] }, sk))).toString('base64')}`;

/** The event in an Authorization header, if it is good for this request, or what is wrong. `origin` (if given) says whether the URL's origin is ours. */
export function httpAuth(header: string | undefined, method: string, path: string, origin?: (o: string) => boolean): NostrEvent | string {
  if (!header?.startsWith('Nostr ')) return 'missing Nostr authorization';
  let ev: NostrEvent;
  try {
    ev = JSON.parse(Buffer.from(header.slice(6), 'base64').toString('utf8')) as NostrEvent;
    if (ev.kind !== 27235 || !verifyEvent(ev)) return 'invalid authorization event';
  } catch {
    return 'malformed authorization';
  }
  const tag = (n: string) => ev.tags.find((t) => t[0] === n)?.[1];
  if (Math.abs(Date.now() / 1000 - ev.created_at) > AUTH_WINDOW) return 'authorization too old';
  if (tag('method') !== method) return 'authorization is for another method';
  try {
    const u = new URL(tag('u') ?? '');
    if (u.pathname !== path) return 'authorization is for another URL';
    if (origin && !origin(u.origin)) return 'authorization is for another server';
  } catch {
    return 'authorization has no URL';
  }
  return ev;
}
