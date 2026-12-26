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
import { lookup } from 'node:dns/promises';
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

/** Longest wait for a name, and how long one that nobody answered for is left alone. */
const NAME_MS = 3_000;
const NAME_REST_MS = 600_000;
/** Look-ups at once: the system does them on a few threads that file reads need too, and one cannot be called off. */
const AT_ONCE = 2;
const dead = new Map<string, number>(); // name -> until
const asking = new Set<Promise<unknown>>();

/** The addresses of a name; none if there is no answer in time. */
async function addresses(host: string): Promise<string[]> {
  if ((dead.get(host) ?? 0) > Date.now()) return [];
  const end = Date.now() + NAME_MS;
  const patience = () => new Promise<undefined>((r) => setTimeout(r, Math.max(0, end - Date.now()), undefined).unref());
  while (asking.size >= AT_ONCE) {
    await Promise.race([...asking, patience()]);
    if (Date.now() >= end) return []; // (never asked: it may be a good one)
  }
  const ask = lookup(host, { all: true }).then((a) => a.map((x) => x.address), () => [] as string[]);
  asking.add(ask);
  void ask.finally(() => asking.delete(ask));
  const got = (await Promise.race([ask, patience()])) ?? [];
  dead.delete(host);
  if (!got.length) {
    if (dead.size >= 10_000) dead.delete(dead.keys().next().value!);
    dead.set(host, Date.now() + NAME_REST_MS);
  }
  return got;
}

/** May this program send requests there? `local`: this is a test network on one machine, where all addresses are private. */
export async function mayAsk(url: string, local: boolean): Promise<boolean> {
  if (!plainAddress(url)) return false;
  if (local) return true;
  if (saysPrivate(url)) return false;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return true;
  const ips = await addresses(host);
  return ips.length > 0 && !ips.some(isInside);
}
