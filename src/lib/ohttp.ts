/**
 * Oblivious HTTP (RFC 9458) for the viewer: requests to key servers, mirrors,
 * seeders and the mint go through a relay, encrypted to the target's gateway.
 *
 *   - The relay sees the viewer's IP address and which gateway it talks to,
 *     but not the request or the response (HPKE, RFC 9180).
 *   - The gateway (run by the target itself, or by its operator) sees the
 *     request but only the relay's address.
 *
 * The relay and the gateway must be different parties: one operator running
 * both sees the address and the request together, and the privacy is void.
 *
 * Standard parts only: ohttp-ts (RFC 9458 and Binary HTTP, RFC 9292) over
 * panva's hpke (RFC 9180, WebCrypto). Works in the browser and in Node.
 *
 * The gateways' keys are pinned in records the viewer already verifies
 * (PinnedKey, below), never taken from the relay on trust: a relay that could
 * hand out its own key would read everything.
 *
 * `installOhttp` wraps the global fetch, so every request the app, cashu-ts,
 * the channel payer or the key session makes to a third party is routed
 * through the relay without each of them knowing about it. Same-origin
 * requests (the site the viewer opened) and requests to the relay itself go
 * direct.
 */
import { readAtMost } from './read-limit.ts';
import { AEAD_AES_128_GCM, CipherSuite, KDF_HKDF_SHA256, KEM_DHKEM_X25519_HKDF_SHA256 } from 'hpke';
import { KeyConfig, MediaType, OHTTPClient } from 'ohttp-ts';

/** X25519, HKDF-SHA256, AES-128-GCM: the suite of RFC 9458's examples, all in WebCrypto. */
export const OHTTP_SUITE = new CipherSuite(KEM_DHKEM_X25519_HKDF_SHA256, KDF_HKDF_SHA256, AEAD_AES_128_GCM);
/** Where a gateway serves its key configuration (RFC 9540) and takes encapsulated requests. */
export const GATEWAY_PATH = '/.well-known/ohttp-gateway';
/** Largest Binary HTTP message either way (a 1080p segment is about 3 MB; ohttp-ts defaults to 1 MiB). */
export const OHTTP_MAX_MESSAGE = 16 * 1024 * 1024;
/** Headers never sent inside an encapsulated request (the inner request carries only what the target needs). */
const STRIP = ['cookie', 'forwarded', 'via', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'referer', 'origin'];

/**
 * The runtime's own fetch, captured before installOhttp can wrap it. Relays
 * and gateways use it, so a process that also routes its own requests
 * through OHTTP (a test, a benchmark) never sends a gateway's forwarded
 * request back into the relay.
 */
export const directFetch: typeof fetch = globalThis.fetch.bind(globalThis);

/** The gateway a target origin uses by default: its own (RFC 9540 location). */
export const defaultGateway = (origin: string) => `${origin}${GATEWAY_PATH}`;

export type OhttpMode = 'require' | 'prefer' | 'off';

/** A request made ready in advance, to send in one synchronous call (as a page goes, where nothing async can run). Its answer is not read. */
export interface Prepared {
  send(): void;
  /**
   * Bytes of the body it sends: keepalive requests in flight from one page
   * share a 64 KiB budget for their bodies (Fetch standard), and a request
   * past it fails without a word. Undefined: not known.
   */
  size?: number;
}

/** Bytes of a request body, where they can be counted without reading it (undefined otherwise). */
export function bodySize(body: BodyInit | null | undefined): number | undefined {
  if (body === undefined || body === null) return 0;
  if (typeof body === 'string') return new TextEncoder().encode(body).byteLength;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return body.size;
  if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString()).byteLength;
  return undefined;
}

// ------------------------------------------------------------ pinned keys

/**
 * One gateway key configuration, pinned by a record the client already
 * verifies: `config` is its RFC 9458 §3.1 encoding (base64url, 41 bytes for
 * X25519), valid until `expires` (unix seconds).
 *
 * RFC 9458 §3: "the key configuration MUST be authenticated and have
 * integrity protection", and leaves how to the application. A key fetched
 * through the relay is neither: the relay could hand out a key of its own,
 * decrypt every request, re-encrypt it to the gateway and see the address and
 * the request together. So the keys a viewer uses come from signed records:
 * the creator's video event (its key server and mirrors), its server list
 * (kind 10063), its release terms (release agents), a seeder's signed offer,
 * and the site's config.json (its mirrors and the mint's gateway).
 */
export interface PinnedKey {
  config: string;
  expires: number;
  /**
   * Every request to this gateway is padded to exactly this many bytes of
   * Binary HTTP, and one that does not fit is not sent: for a gateway whose
   * requests must all look alike to the relay (a Nostr gateway: a post and a
   * read). The gateway says so (OHTTP-Request-Size) and refuses any other size.
   */
  requestSize?: number;
}

/** A request size a pin may set: 1 KiB to 64 KiB. */
const validRequestSize = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 1024 && (n as number) <= 65536;
/** Padding to one request size: every request exactly that size; a bigger one is not sent (it would stand out). */
const exactly = (size: number | undefined) =>
  size
    ? {
        padding: (n: number) => {
          if (n > size) throw new RangeError(`a ${n}-byte request does not fit this gateway's one request size (${size} bytes): not sent`);
          return size;
        },
      }
    : {};

/** Tag name in signed Nostr records: ["ohttp", <origin>, <key config, base64url>, <expires, unix seconds>]. */
export const PIN_TAG = 'ohttp';
/**
 * The most keys one gateway may have valid at once, pinned or served. Two
 * cover a rotation; more would let a gateway split its users into groups by
 * key (RFC 9458 §7: each active configuration partitions the anonymity set).
 */
export const MAX_KEYS = 3;

const b64urlEncode = (b: Uint8Array) => btoa(Array.from(b, (c) => String.fromCharCode(c)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlDecode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const now = () => Math.floor(Date.now() / 1000);
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** A key configuration as a pin (its RFC 9458 encoding). */
export const pinOf = (config: ReturnType<typeof KeyConfig.parse>, expires: number): PinnedKey => ({ config: b64urlEncode(KeyConfig.serialize(config)), expires });

/** `ohttp` tags pinning a server's gateway keys, for a record its operator signs. */
export function pinTags(origin: string, pins: PinnedKey[]): string[][] {
  const o = new URL(origin).origin;
  return pins
    .filter((p) => p.expires > now())
    .sort((a, b) => b.expires - a.expires)
    .slice(0, MAX_KEYS)
    .map((p) => [PIN_TAG, o, p.config, String(p.expires)]);
}

/**
 * The pins a signed record makes, for the origins it names and no others (a
 * video event may pin its own key server's gateway, not the mint's): by
 * origin, unexpired, well-formed, at most MAX_KEYS each.
 */
export function pinsFromTags(tags: string[][], origins: Iterable<string>): Map<string, PinnedKey[]> {
  const named = new Set([...origins].map(originOf).filter(Boolean));
  const out = new Map<string, PinnedKey[]>();
  for (const t of tags) {
    if (t[0] !== PIN_TAG || t.length < 4) continue;
    const origin = originOf(t[1]!);
    const expires = Number(t[3]);
    if (!named.has(origin) || !/^[A-Za-z0-9_-]{8,200}$/.test(t[2]!) || !Number.isInteger(expires) || expires <= now()) continue;
    const list = out.get(origin) ?? [];
    if (list.length < MAX_KEYS && !list.some((p) => p.config === t[2])) list.push({ config: t[2]!, expires });
    out.set(origin, list);
  }
  return out;
}

/**
 * The origins a signed Nostr record may pin gateway keys for: the servers it
 * names, which its signer runs or chose. Any other `ohttp` tag is ignored.
 */
export function pinScope(ev: { kind: number; tags: string[][] }): string[] {
  const values = (name: string) => ev.tags.filter((t) => t[0] === name).map((t) => t[1] ?? '');
  switch (ev.kind) {
    case 34235: // NIP-71 video (the creator): its key server, and the mirrors in its imeta tags
    case 30311: // NIP-53 live stream (the creator): the same
      return [
        ...values('ppk-keyserver'),
        ...ev.tags
          .filter((t) => t[0] === 'imeta')
          .flatMap((t) => t.slice(1))
          .filter((f) => /^(url|fallback|image) /.test(f))
          .map((f) => f.slice(f.indexOf(' ') + 1)),
      ];
    case 10063: // BUD-03 server list (the creator): its mirrors
      return values('server');
    case 30065: // seed offer (the seeder): its own server
    case 10066: // storage offer (the host): its own server
    case 10069: // search node offer (the node): its own server (src/tube/dsearch)
      return values('url');
    case 30068: // release terms (the creator): the release agents it chose
    case 30069: // retainers (the creator): the seeders it paid ahead
      return values('r');
    default:
      return [];
  }
}

/**
 * The keys a gateway serves (application/ohttp-keys, RFC 9540 §6), as pins:
 * what a creator, seeder or site reads from a server it runs or chose, to
 * sign. The expiry comes from the gateway's OHTTP-Key-Expires header (ours,
 * not standard: `keyId=unix seconds, …`), else `defaultDays` from now.
 */
export async function fetchGatewayPins(gateway: string, f: typeof fetch = directFetch, defaultDays = 7): Promise<PinnedKey[]> {
  const res = await f(gateway, { headers: { Accept: MediaType.KEYS }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok || res.headers.get('content-type') !== MediaType.KEYS) {
    void res.body?.cancel();
    throw new Error(`${gateway}: no key configuration (${res.status})`);
  }
  const expiry = new Map((res.headers.get('ohttp-key-expires') ?? '').split(',').map((kv) => kv.trim().split('=').map(Number) as [number, number]));
  // Ours too: the one size every request to it must have (a Nostr gateway), pinned with the keys.
  const size = Number(res.headers.get('ohttp-request-size') ?? NaN);
  const body = await readAtMost(res, 64 << 10);
  if (!body) throw new Error(`${gateway}: no key configuration (too long)`);
  return KeyConfig.parseMultiple(body)
    .map((k) => ({ ...pinOf(k, expiry.get(k.keyId) || now() + defaultDays * 86_400), ...(validRequestSize(size) ? { requestSize: size } : {}) }))
    .filter((p) => p.expires > now());
}

// ------------------------------------------------------------ the client

export interface OhttpOptions {
  /** The relay's base URL (it serves POST /relay?gateway=… and GET /keys?gateway=…). */
  relay: string;
  /** Gateways for origins that do not run their own (e.g. the mint: its operator's standalone gateway). */
  gateways?: Record<string, string>;
  /**
   * Keys pinned by whoever configured this client (the site's config.json),
   * by gateway URL. They take precedence over pins learned from signed records.
   */
  keys?: Record<string, PinnedKey[]>;
  /**
   * A gateway with no pinned key: 'refuse' (default: nothing is sent to it), or
   * 'relay': use the key the relay hands out, unauthenticated (a malicious
   * relay can read those requests; 'prefer' mode, where the alternative is a
   * direct request).
   */
  unpinned?: 'refuse' | 'relay';
  /**
   * Key consistency (RFC 9540 §7.1): check a pinned key against the copy the
   * relay's shared cache gets from the gateway (the "shared proxy with key
   * confirmation" of draft-ietf-privacypass-key-consistency). 'first'
   * (default, privacy first): the first request to a gateway waits for the
   * check, so a key served to one viewer alone is refused before anything is
   * sent with it; it costs about one round trip on first contact.
   * 'background': the first request does not wait; a mismatch stops further
   * use of that gateway. 'off': no check.
   */
  check?: 'background' | 'first' | 'off';
  /**
   * 'require': a third-party request with no pinned key fails (nothing leaks).
   * 'prefer': it goes through the relay with the relay's (unauthenticated)
   * key, else direct, and `onEvent` says so. 'off': everything goes direct.
   */
  mode?: OhttpMode;
  /** Origins always fetched directly (they already know the viewer's address: the site itself). */
  direct?: string[];
  /** The underlying fetch (default: the global one at install time). */
  fetch?: typeof fetch;
  /** Told once per origin how its requests are routed, and when a gateway's pinned key fails the consistency check. */
  onEvent?: (e: { origin: string; route: 'ohttp' | 'direct'; reason?: string }) => void;
  /**
   * Origins to get ready at once: their pinned keys are checked now (or, for
   * unpinned ones in 'prefer' mode, their keys fetched), so the first real
   * request does not wait.
   */
  warm?: string[];
  /** How long a key fetched through the relay, or a consistency check, holds (default 1 hour). */
  keysTtlMs?: number;
}

/** Counts for the network panel and the benchmarks. */
export interface OhttpStats {
  viaRelay: number;
  direct: number;
  /** Encapsulated bytes sent to and received from the relay. */
  bytesUp: number;
  bytesDown: number;
  /** Key configurations fetched through the relay (unpinned gateways, and consistency checks). */
  keyFetches: number;
  /** Requests sent with a pinned key, and with an unauthenticated one. */
  pinned: number;
  unauthenticated: number;
}

/** How a gateway's key was chosen, for the network panel. */
export interface GatewayState {
  key: 'pinned' | 'relay' | 'none';
  /** Whose pins were used: 'site', or the pubkeys of the records' signers. */
  from: string[];
  check: 'pending' | 'ok' | 'failed' | 'unknown' | 'off';
  reason?: string;
}

const originOf = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return '';
  }
};

type Config = ReturnType<typeof KeyConfig.parse>;
/** A NIP-11 document as kept: its status, headers and body. */
type InfoDoc = { status: number; headers: [string, string][]; body: ArrayBuffer };
/** A consistency check: the keys the relay's shared cache has for a gateway, and the verdict. */
type Check = { result: Promise<'ok' | 'failed' | 'unknown'>; done?: 'ok' | 'failed' | 'unknown'; at: number; why?: string; served: Set<string> };

/**
 * Sends requests through an OHTTP relay, encrypted to keys pinned by signed
 * records. The relay can refuse or delay a request, never read it.
 */
/** How long waiting for a gateway's keys, or an answer's bytes, counts as busy (OhttpClient.idle): what comes at once does. */
const BRIEF_MS = 50;

export class OhttpClient {
  readonly stats: OhttpStats = { viaRelay: 0, direct: 0, bytesUp: 0, bytesDown: 0, keyFetches: 0, pinned: 0, unauthenticated: 0 };
  readonly relay: string;
  private readonly f: typeof fetch;
  /** Pins by gateway, then by who made them ('site', or a signer's pubkey). */
  private readonly claims = new Map<string, Map<string, PinnedKey[]>>();
  private focused?: string;
  /** Keys the relay handed out for unpinned gateways ('prefer' mode only). */
  private readonly fetched = new Map<string, Promise<{ configs?: Config[]; clients: Map<number, OHTTPClient>; expires: number }>>();
  /** Consistency checks, by gateway and pinned keys. */
  private readonly checks = new Map<string, Check>();
  private readonly clients = new Map<string, OHTTPClient>();
  private readonly failed = new Map<string, string>();
  /** Request sizes known for gateways whose keys may come without one (a Nostr gateway's: a constant). */
  private readonly sizes = new Map<string, number>();
  /** Nostr relays' NIP-11 documents, as this page last read them (see fetch). */
  private readonly infoDocs = new Map<string, Promise<InfoDoc>>();
  /** NIP-11 documents whose page's read (cache: 'reload') failed: reads waiting for the next. */
  private readonly infoAgain = new Map<string, ((next: Promise<InfoDoc>) => void)[]>();
  /** The last NIP-11 document each relay's gateway answered well: what other reads have while a page's read fails. */
  private readonly infoGood = new Map<string, InfoDoc>();
  /** Requests being encrypted and sent, answers being read and decrypted (not those waiting at their gateway), and who waits for none. */
  private busy = 0;
  private calm: (() => void)[] = [];

  constructor(private readonly opts: OhttpOptions) {
    this.relay = opts.relay.replace(/\/$/, '');
    this.f = opts.fetch ?? directFetch;
    for (const [gateway, keys] of Object.entries(opts.keys ?? {})) this.pin(gateway, keys, 'site');
  }

  /**
   * Every request to this gateway is padded to exactly `bytes` of Binary
   * HTTP, whatever key it is sent with: for a gateway whose size is known
   * beforehand (a Nostr gateway's, NOSTR_REQUEST_BYTES), so a key that came
   * without its size (the relay's, in Preferred mode, or an older pin) is
   * used padded to it rather than not at all. A pin's own size wins.
   */
  requestSize(gateway: string, bytes: number) {
    if (validRequestSize(bytes)) this.sizes.set(gateway, bytes);
  }

  /** The gateway that serves this origin (configured, else the origin's own). */
  gatewayFor(origin: string): string {
    return this.opts.gateways?.[origin] ?? defaultGateway(origin);
  }

  /**
   * Pin keys for a gateway, as `from` (a signer's pubkey, or 'site') vouches.
   * A signer's pins add up across its records (a rotation overlaps), keeping
   * the MAX_KEYS that expire last.
   */
  /** Another client like this one that knows these keys and no others: whoever else signs keys for the same gateway has no say. */
  withKeys(keys: Record<string, PinnedKey[]>): OhttpClient {
    return new OhttpClient({ ...this.opts, keys });
  }

  pin(gateway: string, keys: PinnedKey[], from: string) {
    const byFrom = this.claims.get(gateway) ?? new Map<string, PinnedKey[]>();
    const all = [...(byFrom.get(from) ?? []), ...keys.filter((k) => !(byFrom.get(from) ?? []).some((x) => x.config === k.config))];
    byFrom.set(
      from,
      all
        .filter((k) => k.expires > now())
        .sort((a, b) => b.expires - a.expires)
        .slice(0, MAX_KEYS),
    );
    this.claims.set(gateway, byFrom);
  }

  /**
   * Whose pins win where signers disagree: the creator of the video being
   * watched. Without it, disagreeing pins leave only the keys they all name.
   */
  focus(from: string | undefined) {
    this.focused = from;
  }

  /**
   * The pinned keys a gateway may be sent to, best first: the site's if it
   * pins this gateway; else the focused signer's; else the keys every signer
   * that pins it agrees on. A signer cannot add a key for a server other
   * signers pin differently, only take it out of use (and then only where its
   * record was read and nobody with precedence pins it).
   */
  pinned(gateway: string): { keys: PinnedKey[]; from: string[]; conflict?: boolean } {
    const byFrom = this.claims.get(gateway);
    if (!byFrom) return { keys: [], from: [] };
    const valid = (ks: PinnedKey[]) => ks.filter((k) => k.expires > now()).sort((a, b) => b.expires - a.expires);
    for (const who of ['site', this.focused]) {
      const ks = who ? byFrom.get(who) : undefined;
      if (ks && valid(ks).length) return { keys: valid(ks), from: [who!] };
    }
    const claims = [...byFrom].map(([who, ks]) => [who, valid(ks)] as const).filter(([, ks]) => ks.length);
    if (!claims.length) return { keys: [], from: [] };
    const common = claims[0]![1].filter((k) => claims.every(([, ks]) => ks.some((x) => x.config === k.config)));
    return { keys: common, from: claims.map(([who]) => who), conflict: !common.length };
  }

  /** What the network panel shows for a gateway. */
  state(gateway: string): GatewayState {
    const p = this.pinned(gateway);
    const failed = this.failed.get(gateway);
    if (p.keys.length) {
      const c = this.checks.get(`${gateway} ${p.keys.map((k) => k.config).join(' ')}`);
      return { key: 'pinned', from: p.from, check: this.opts.check === 'off' ? 'off' : failed ? 'failed' : (c?.done ?? 'pending'), reason: failed ?? c?.why };
    }
    if (this.fetched.has(gateway)) return { key: 'relay', from: [], check: 'off', reason: 'unauthenticated: the key came from the relay' };
    return { key: 'none', from: p.from, check: 'off', reason: p.conflict ? 'signed records pin different keys' : 'no pinned key' };
  }

  private clientOf(config: string, requestSize?: number): OHTTPClient | undefined {
    const size = validRequestSize(requestSize) ? requestSize : undefined;
    const id = `${config} ${size ?? ''}`;
    let c = this.clients.get(id);
    if (!c) {
      try {
        c = new OHTTPClient(OHTTP_SUITE, KeyConfig.select(OHTTP_SUITE, [KeyConfig.parse(b64urlDecode(config))]), { maxMessageSize: OHTTP_MAX_MESSAGE, ...exactly(size) });
      } catch {
        return undefined; // not a configuration this client can use
      }
      this.clients.set(id, c);
    }
    return c;
  }

  /** A key the relay hands out (unauthenticated), cached; padded to the gateway's known request size, if any. */
  private async relayKey(gateway: string, refresh = false): Promise<OHTTPClient | undefined> {
    const cached = this.fetched.get(gateway);
    let got = cached && !refresh ? await cached : undefined;
    if (!got || got.expires <= Date.now()) {
      const p = this.relayKeys(gateway)
        .then((configs) => ({ configs, clients: new Map<number, OHTTPClient>(), expires: Date.now() + (this.opts.keysTtlMs ?? 3_600_000) }))
        .catch(() => ({ configs: undefined, clients: new Map<number, OHTTPClient>(), expires: Date.now() + 30_000 })); // none: asked again in 30 s (the gateway may come up)
      this.fetched.set(gateway, p);
      got = await p;
    }
    if (!got.configs) return undefined;
    const size = this.sizes.get(gateway) ?? 0;
    let c = got.clients.get(size);
    if (!c) got.clients.set(size, (c = new OHTTPClient(OHTTP_SUITE, KeyConfig.select(OHTTP_SUITE, got.configs), { maxMessageSize: OHTTP_MAX_MESSAGE, ...exactly(size || undefined) })));
    return c;
  }

  /** The gateway's key configurations as the relay's shared cache has them. */
  private async relayKeys(gateway: string): Promise<Config[]> {
    this.stats.keyFetches++;
    const res = await this.f(`${this.relay}/keys?gateway=${encodeURIComponent(gateway)}`, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
    if (!res.ok) {
      void res.body?.cancel();
      throw new Error(`no key configuration (${res.status})`);
    }
    return KeyConfig.parseMultiple(new Uint8Array(await res.arrayBuffer()));
  }

  /**
   * Key consistency: does the gateway give everyone (the relay's shared
   * cache) a key this viewer was given in a signed record? 'failed' if it
   * serves none of the pinned keys, or more than MAX_KEYS (enough to sort
   * users into groups); 'unknown' if it cannot be asked now (asked again
   * after 5 s). The pinned keys it does serve are used first: during a
   * rotation the relay's cache may not have the newest key yet.
   */
  private consistent(gateway: string, pins: PinnedKey[], again = false) {
    const id = `${gateway} ${pins.map((k) => k.config).join(' ')}`;
    const prev = this.checks.get(id);
    if (prev && !(again && prev.done === 'unknown') && Date.now() - prev.at < (prev.done === 'unknown' ? 5_000 : (this.opts.keysTtlMs ?? 3_600_000))) return prev;
    const entry: Check = { at: Date.now(), served: new Set(), result: Promise.resolve('unknown' as const) };
    entry.result = this.relayKeys(gateway).then(
      (served) => {
        for (const k of served) entry.served.add(b64urlEncode(KeyConfig.serialize(k)));
        const why =
          served.length > MAX_KEYS
            ? `the gateway serves ${served.length} keys (at most ${MAX_KEYS}): enough to tell users apart`
            : !pins.some((k) => entry.served.has(k.config))
              ? 'the key pinned for you is not one the gateway gives everyone (through the relay)'
              : undefined;
        entry.why = why;
        entry.done = why ? 'failed' : 'ok';
        if (why) {
          this.failed.set(gateway, why);
          this.opts.onEvent?.({ origin: originOf(gateway), route: 'direct', reason: `refused: ${why}` });
        }
        return entry.done;
      },
      () => (entry.done = 'unknown'),
    );
    this.checks.set(id, entry);
    return entry;
  }

  /**
   * The keys to try for a gateway, best first, or why there are none. Pinned
   * keys are checked for consistency (in the background, unless check is
   * 'first'); a gateway whose check failed is not used again.
   */
  async keysFor(gateway: string): Promise<{ clients: OHTTPClient[]; pinned: boolean } | { reason: string }> {
    const failed = this.failed.get(gateway);
    if (failed) return { reason: failed };
    const p = this.pinned(gateway);
    let keys = p.keys;
    const check = this.opts.check ?? 'first';
    if (keys.length && check !== 'off') {
      let c = this.consistent(gateway, keys);
      if (check === 'first') {
        let done = await c.result;
        if (done === 'unknown') {
          // Could not be asked: once more, then nothing is sent. The gateway that gave this viewer a key of its own can
          // also keep the relay from reading its list, so no answer is not a good one (review 55, M9).
          await new Promise((r) => setTimeout(r, 500));
          c = this.consistent(gateway, keys, true);
          done = await c.result;
        }
        if (done === 'failed') return { reason: this.failed.get(gateway)! };
        if (done !== 'ok') return { reason: 'its key could not be checked against the one everyone gets' };
      }
      if (c.done === 'ok') keys = [...keys.filter((k) => c.served.has(k.config)), ...keys.filter((k) => !c.served.has(k.config))];
    }
    const clients = keys.map((k) => this.clientOf(k.config, k.requestSize ?? this.sizes.get(gateway))).filter((c): c is OHTTPClient => !!c);
    if (clients.length) return { clients, pinned: true };
    if (this.opts.unpinned === 'relay') {
      const c = await this.relayKey(gateway);
      if (c) return { clients: [c], pinned: false };
      return { reason: 'no OHTTP gateway' };
    }
    return { reason: p.conflict ? 'no pinned OHTTP key (signed records disagree)' : 'no pinned OHTTP key' };
  }

  /** Can this origin be reached through the relay? (a pinned key, or in 'relay' mode a fetched one) */
  async supports(origin: string): Promise<boolean> {
    return 'clients' in (await this.keysFor(this.gatewayFor(origin)));
  }

  /**
   * Encapsulate a request now, to send later through the relay in one
   * synchronous call: for a page that is going (pagehide), where nothing
   * async can run. Sent with keepalive and no credentials or referrer; its
   * answer is not read. One encapsulation, sent at most once. A gateway that
   * has rotated its key by then cannot read it (the request is lost).
   */
  async prepare(input: RequestInfo | URL, init?: RequestInit): Promise<Prepared> {
    const req = new Request(input, init);
    const origin = new URL(req.url).origin;
    const gateway = this.gatewayFor(origin);
    const headers = new Headers(req.headers);
    for (const h of STRIP) headers.delete(h);
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();
    const keys = await this.keysFor(gateway);
    if (!('clients' in keys)) throw new TypeError(`${origin}: ${keys.reason} (OHTTP: nothing prepared)`);
    const { init: outer } = await keys.clients[0]!.encapsulateRequest(new Request(req.url, { method: req.method, headers, body }));
    const url = `${this.relay}/relay?gateway=${encodeURIComponent(gateway)}`;
    let sent = false;
    return {
      size: (outer.body as ArrayBuffer).byteLength,
      send: () => {
        if (sent) return;
        sent = true;
        this.stats.viaRelay++;
        this.stats.bytesUp += (outer.body as ArrayBuffer).byteLength;
        void this.f(url, { ...outer, keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' }).then((r) => void r.body?.cancel(), () => undefined);
      },
    };
  }

  /**
   * fetch(), through the relay. The inner request carries only the method,
   * URL, the caller's own headers (never cookies or forwarding headers) and
   * body; the outer one carries no credentials or referrer, and keepalive if
   * the caller asked for it.
   *
   * A Nostr relay's NIP-11 document (GET,
   * Accept: application/nostr+json) is kept as the page last read it: a read
   * with `cache: 'reload'` (the Nostr pool's, with each page's first
   * requests) asks the gateway and keeps the answer; any other is answered
   * from it if there is one. So a post's proof-of-work ask adds no request
   * of its own, off the page's poll (review-dec2 finding 3). If the page's
   * last read of it failed, any other has the last one read well (an
   * earlier page's: review-dec4 finding 10), or, if none was, waits for the
   * next (the pool's, on a poll slot), within the caller's signal, rather
   * than ask on its own.
   */
  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const req = new Request(input, init);
    if (req.method !== 'GET' || !(req.headers.get('accept') ?? '').includes('application/nostr+json')) return this.send(input, init);
    const url = req.url;
    const reload = req.cache === 'reload' || req.cache === 'no-cache' || req.cache === 'no-store';
    let doc = reload ? undefined : this.infoDocs.get(url);
    const waiting = this.infoAgain.get(url);
    const good = this.infoGood.get(url);
    if (!reload && good) doc = doc ? doc.then((d) => (d.status >= 400 ? good : d), () => good) : Promise.resolve(good);
    if (!doc && !reload && waiting) doc = new Promise<InfoDoc>((resolve, reject) => waiting.push((next) => next.then(resolve, reject)));
    if (!doc) {
      doc = this.send(input, init).then(async (r) => ({ status: r.status, headers: [...r.headers], body: await r.arrayBuffer() }));
      if (req.cache !== 'no-store') {
        const kept = doc;
        this.infoDocs.set(url, kept);
        if (reload) {
          // Those waiting for this read get it; if it fails, later ones wait for the next.
          for (const w of this.infoAgain.get(url) ?? []) w(kept);
          this.infoAgain.delete(url);
          const failed = () => {
            if (this.infoDocs.get(url) === kept) this.infoDocs.delete(url);
            if (!this.infoAgain.has(url)) this.infoAgain.set(url, []);
          };
          kept.then((d) => void (d.status >= 400 ? failed() : this.infoGood.set(url, d)), failed);
        } else kept.catch(() => this.infoDocs.get(url) === kept && this.infoDocs.delete(url));
      }
    }
    // (The caller's own signal still applies when it waits on a read already under way.)
    const signal = req.signal;
    const d = await new Promise<Awaited<typeof doc>>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      doc.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
    return new Response([101, 204, 205, 304].includes(d.status) ? null : d.body.slice(0), { status: d.status, headers: d.headers });
  }

  /**
   * While a request is being encrypted and sent, or an answer read and
   * decrypted, a promise that resolves once none is; else undefined. For
   * work that must not hold either up (the Nostr pool's checks: review-dec4
   * follow-up): a request waiting at its gateway does not count.
   */
  idle(): Promise<void> | undefined {
    return this.busy ? new Promise((r) => this.calm.push(r)) : undefined;
  }

  /**
   * Wait for the network (a gateway's keys, an answer's bytes) without
   * counting as busy past BRIEF_MS: a download, or a server that trickles
   * its bytes, would else hold up the Nostr pool's checks for as long as it
   * lasts (review 2026-12-24 round 5). Busy again once it has come.
   */
  private async brief<T>(p: Promise<T>, on: () => void, off: () => void): Promise<T> {
    const t = setTimeout(off, BRIEF_MS);
    try {
      return await p;
    } finally {
      clearTimeout(t);
      on();
    }
  }

  private async send(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    let busy = false;
    const on = () => void (!busy && ((busy = true), this.busy++));
    const off = () => {
      if (!busy) return;
      busy = false;
      if (--this.busy === 0) for (const go of this.calm.splice(0)) go();
    };
    on();
    try {
      return await this.sendBusy(input, init, on, off);
    } finally {
      off();
    }
  }

  /** send(): `off` once the request has gone (it waits at its gateway), `on` again once its answer comes. */
  private async sendBusy(input: RequestInfo | URL, init: RequestInit | undefined, on: () => void, off: () => void): Promise<Response> {
    const req = new Request(input, init);
    const origin = new URL(req.url).origin;
    const gateway = this.gatewayFor(origin);
    const headers = new Headers(req.headers);
    for (const h of STRIP) headers.delete(h);
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();
    const inner = () => new Request(req.url, { method: req.method, headers, body });
    const keys = await this.brief(this.keysFor(gateway), on, off);
    if (!('clients' in keys)) throw new TypeError(`${origin}: ${keys.reason} (OHTTP: nothing sent)`);
    let { clients } = keys;
    for (let attempt = 0; ; attempt++) {
      const client = clients[0]!;
      const { init: outer, context } = await client.encapsulateRequest(inner());
      const sent = (outer.body as ArrayBuffer).byteLength;
      // As prepare() sends (no credentials, no referrer), so the relay cannot tell the two apart; with keepalive if
      // the caller asked for it (a close sent as a give-away is: ChannelPayer, audit S5), so it outlives the page.
      const keepalive = init?.keepalive ?? (input instanceof Request ? input.keepalive : false);
      const answer = this.f(`${this.relay}/relay?gateway=${encodeURIComponent(gateway)}`, {
        ...outer,
        signal: init?.signal ?? (input instanceof Request ? input.signal : undefined),
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        ...(keepalive && { keepalive: true }),
      });
      off();
      const res = await answer;
      on();
      this.stats.viaRelay++;
      this.stats.bytesUp += sent;
      if (keys.pinned) this.stats.pinned++;
      else this.stats.unauthenticated++;
      // The gateway cannot read the request (400): a pinned key it no longer has (try the next pinned one),
      // or, unpinned, a key it rotated (ask the relay again, once). Never a key from the relay in place of a pinned one.
      // Not a request carrying a token: the relay can answer 400 itself after forwarding it, and the token, sent again,
      // would be refused as spent by an honest server (review 2026-12-24 round 5). The next request has the new key.
      // (Pinned: which keys the gateway still serves is asked again, and orders the next request's. Nothing is remembered
      // of the 400 itself, or a relay could make this session name another key than every other one's: round 5.)
      if (res.status === 400 && keys.pinned) for (const id of [...this.checks.keys()]) if (id.startsWith(`${gateway} `)) this.checks.delete(id);
      if (res.status === 400 && attempt === 0 && headers.has('x-cashu') && !keys.pinned) await this.brief(this.relayKey(gateway, true), on, off).catch(() => undefined);
      if (res.status === 400 && attempt === 0 && !headers.has('x-cashu') && (keys.pinned ? clients.length > 1 : true)) {
        void res.body?.cancel();
        if (keys.pinned) clients = clients.slice(1);
        else {
          const fresh = await this.brief(this.relayKey(gateway, true), on, off);
          if (!fresh) throw new TypeError(`${origin}: no OHTTP gateway`);
          clients = [fresh];
        }
        continue;
      }
      if (res.status !== 200 || !res.headers.get('content-type')?.startsWith(MediaType.RESPONSE)) {
        void res.body?.cancel();
        // Like a network error: the caller's "unreachable" handling applies.
        throw new TypeError(`OHTTP relay or gateway answered ${res.status}${res.status === 400 && keys.pinned ? ' (the gateway does not have the pinned key)' : ''}`);
      }
      const bytes = await this.brief(res.arrayBuffer(), on, off);
      this.stats.bytesDown += bytes.byteLength;
      return await context.decapsulateResponse(new Response(bytes, { headers: { 'content-type': MediaType.RESPONSE } }));
    }
  }
}

/**
 * Route this context's fetch() through OHTTP: requests to other origins go
 * through the relay, encrypted to their gateway's pinned key; the page's own
 * origin, the relay and `direct` origins go direct. Returns the client (to
 * pin keys learned later, and for its stats) and a function that restores the
 * original fetch.
 *
 * An origin with no pinned key: 'require' refuses it (nothing is sent, to
 * anyone); 'prefer' uses the key the relay hands out (unauthenticated: only a
 * malicious relay could read it, where a direct request shows it to the
 * server and the address to both), else goes direct.
 */
export function installOhttp(opts: OhttpOptions): { client: OhttpClient; prepare: (url: string, init?: RequestInit) => Promise<Prepared | undefined>; uninstall: () => void } {
  const original = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const previous = globalThis.fetch;
  const mode = opts.mode ?? 'require';
  const client = new OhttpClient({ ...opts, fetch: original, unpinned: opts.unpinned ?? (mode === 'prefer' ? 'relay' : 'refuse') });
  const self = typeof location !== 'undefined' ? location.origin : '';
  const direct = new Set([self, originOf(opts.relay), ...(opts.direct ?? []).map(originOf)].filter(Boolean));
  const told = new Set<string>();
  const tell = (origin: string, route: 'ohttp' | 'direct', reason?: string) => {
    if (told.has(`${origin} ${route} ${reason}`)) return;
    told.add(`${origin} ${route} ${reason}`);
    opts.onEvent?.({ origin, route, reason });
  };
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input instanceof URL ? input.href : new URL(String(input), typeof location !== 'undefined' ? location.href : undefined).href);
    const origin = originOf(url);
    if (mode === 'off' || !/^https?:/.test(url) || direct.has(origin)) {
      client.stats.direct++;
      return original(input, init);
    }
    const keys = await client.keysFor(client.gatewayFor(origin));
    if ('clients' in keys) {
      tell(origin, 'ohttp', keys.pinned ? undefined : 'unauthenticated key (from the relay): a malicious relay could read these requests');
      return client.fetch(input, init);
    }
    if (mode === 'require') {
      tell(origin, 'direct', `refused: ${keys.reason}, and a direct request would show your address`);
      throw new TypeError(`${origin}: ${keys.reason} (Network privacy: OHTTP required)`);
    }
    tell(origin, 'direct', `${keys.reason}: sent directly, so it sees your address`);
    client.stats.direct++;
    return original(input, init);
  };
  /**
   * A request made ready to send later in one synchronous call (OhttpClient.prepare),
   * routed as `fetch` routes it: through the relay, or directly where `fetch` would
   * go direct. Undefined where `fetch` would refuse (OHTTP required, no key): nothing goes out.
   */
  const prepare = async (url: string, init?: RequestInit): Promise<Prepared | undefined> => {
    const origin = originOf(url);
    const plain: Prepared = { size: bodySize(init?.body), send: () => void original(url, { ...init, keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' }).then((r) => void r.body?.cancel(), () => undefined) };
    if (mode === 'off' || direct.has(origin)) return plain;
    const keys = await client.keysFor(client.gatewayFor(origin));
    if ('clients' in keys) return client.prepare(url, init);
    return mode === 'require' ? undefined : plain;
  };
  globalThis.fetch = wrapped as typeof fetch;
  if (mode !== 'off') for (const w of opts.warm ?? []) if (originOf(w) && !direct.has(originOf(w))) void client.keysFor(client.gatewayFor(originOf(w)));
  return { client, prepare, uninstall: () => void (globalThis.fetch = previous) };
}
