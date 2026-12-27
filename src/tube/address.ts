/**
 * Addresses that strangers chose (a seeder's offer, the sources in an order,
 * a stream's key server) and that this program will send requests to.
 * Refused: anything but plain http(s), a query or a fragment (whoever wrote
 * it would choose the whole path of the request), and addresses inside a
 * private network, where a request from this machine may be trusted. (A name
 * is looked up here and again by the request: one that changes in between
 * gets through. Behind a firewall that matters to you, keep such services
 * closed to this machine.)
 */
import { Resolver } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const inside = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) inside.addSubnet(net, bits, 'ipv4');
// (`::/96`, 6to4, Teredo and NAT64 each carry an IPv4 address; `fec0::/10` is the old private range.)
for (const [net, bits] of [['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2001::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]] as const) inside.addSubnet(net, bits, 'ipv6');

/** Is this IP address one of a private network, or of this machine? (An IPv4 address written as IPv6 counts as itself.) */
export const isInside = (ip: string) => inside.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

/** Is this address, by what it says, on this machine or a private network? Names are not looked up. */
export function saysPrivate(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return isIP(host) ? isInside(host) : /(^|\.)(localhost|local|internal|lan|home\.arpa)\.?$/i.test(host);
  } catch {
    return true;
  }
}

/** A plain base address: no query, no fragment, no password, of a sane length. */
export function plainAddress(url: string): boolean {
  try {
    const u = new URL(url);
    return url.length <= 300 && /^https?:$/.test(u.protocol) && !/[?#]/.test(url) && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Longest wait for a name; how long an answer is good for, and how long a name with none is left alone. */
const NAME_MS = 3_000;
const GOOD_MS = 300_000;
const NONE_MS = 600_000;
const SILENT_MS = 60_000;
/** Look-ups at once. One known already is not looked up, so names that nobody answers for hold up new ones only. */
const AT_ONCE = 64;
const known = new Map<string, { ips?: string[]; until: number }>(); // (no `ips`: nobody answered)
const asking = new Map<string, Promise<string[] | undefined>>();

/**
 * Asks the name servers itself: the system's own look-ups share a few threads
 * with file reads, and cannot be called off. None: there is no such name;
 * undefined: no answer. (An object, so that tests can put another in its place.)
 */
export const names = {
  async lookup(host: string): Promise<string[] | undefined> {
    const r = new Resolver({ timeout: NAME_MS / 2, tries: 2 });
    const none = (e: { code?: string }) => {
      if (e.code === 'ENOTFOUND' || e.code === 'ENODATA') return [] as string[];
      throw e;
    };
    const got = await Promise.allSettled([r.resolve4(host).catch(none), r.resolve6(host).catch(none)]);
    const ips = got.flatMap((x) => (x.status === 'fulfilled' ? x.value : []));
    return ips.length || got.every((x) => x.status === 'fulfilled') ? ips : undefined;
  },
};

/** The addresses of a name; undefined if there is no answer in time. */
async function addresses(host: string): Promise<string[] | undefined> {
  const had = known.get(host);
  if (had && had.until > Date.now()) return had.ips;
  const end = Date.now() + NAME_MS;
  const patience = () => new Promise<undefined>((r) => setTimeout(r, Math.max(0, end - Date.now()), undefined).unref());
  while (!asking.has(host) && asking.size >= AT_ONCE) {
    await Promise.race([...asking.values(), patience()]);
    if (Date.now() >= end) return undefined; // (never asked: it may be a good one)
  }
  let ask = asking.get(host);
  if (!ask) {
    ask = names.lookup(host).catch(() => undefined);
    asking.set(host, ask);
    void Promise.race([ask, patience()]).finally(() => asking.delete(host));
  }
  const ips = await Promise.race([ask, patience()]);
  known.delete(host);
  if (known.size >= 10_000) known.delete(known.keys().next().value!);
  known.set(host, { ips, until: Date.now() + (ips?.length ? GOOD_MS : ips ? NONE_MS : SILENT_MS) });
  return ips;
}

/** May this program send requests there? 'unknown': its name got no answer just now. `local`: this is a test network on one machine, where all addresses are private. */
export async function askable(url: string, local: boolean): Promise<'yes' | 'no' | 'unknown'> {
  if (!plainAddress(url)) return 'no';
  if (local) return 'yes';
  if (saysPrivate(url)) return 'no';
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return 'yes';
  const ips = await addresses(host);
  return !ips ? 'unknown' : ips.length > 0 && !ips.some(isInside) ? 'yes' : 'no';
}
export const mayAsk = async (url: string, local: boolean): Promise<boolean> => (await askable(url, local)) === 'yes';

/** Fetch what an address, checked by the caller, has; where it sends us on to is asked only if `allow` says so (a mirror may keep its files elsewhere). */
export async function fetchAllowed(url: string, init: RequestInit, allow: (url: string) => Promise<boolean>): Promise<Response> {
  for (let hops = 0; hops < 4; hops++) {
    const res = await fetch(url, { ...init, redirect: 'manual' });
    const to = res.headers.get('location');
    if (res.status < 300 || res.status > 399 || !to) return res;
    void res.body?.cancel().catch(() => undefined);
    url = new URL(to, url).href;
    if (!(await allow(url))) throw new Error(`sent on to ${new URL(url).origin}, which may not be asked`);
  }
  throw new Error('sent on too many times');
}
