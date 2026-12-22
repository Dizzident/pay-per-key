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
 * `installOhttp` wraps the global fetch, so every request the app, cashu-ts,
 * the channel payer or the key session makes to a third party is routed
 * through the relay without each of them knowing about it. Same-origin
 * requests (the site the viewer opened) and requests to the relay itself go
 * direct.
 */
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

export interface OhttpOptions {
  /** The relay's base URL (it serves POST /relay?gateway=… and GET /keys?gateway=…). */
  relay: string;
  /** Gateways for origins that do not run their own (e.g. the mint: its operator's standalone gateway). */
  gateways?: Record<string, string>;
  /**
   * 'require': a third-party request with no gateway fails (nothing leaks).
   * 'prefer': it goes direct, and `onEvent` says so. 'off': everything goes direct.
   */
  mode?: OhttpMode;
  /** Origins always fetched directly (they already know the viewer's address: the site itself). */
  direct?: string[];
  /** The underlying fetch (default: the global one at install time). */
  fetch?: typeof fetch;
  /** Told once per origin how its requests are routed. */
  onEvent?: (e: { origin: string; route: 'ohttp' | 'direct'; reason?: string }) => void;
  /**
   * Origins whose gateway configuration is fetched at once (through the
   * relay), so the first real request does not wait for it: the mint and the
   * site's mirrors, known when the page loads.
   */
  warm?: string[];
  /** How long a gateway's key configuration is trusted before it is fetched again (default 1 hour). */
  keysTtlMs?: number;
}

/** Counts for the network panel and the benchmarks. */
export interface OhttpStats {
  viaRelay: number;
  direct: number;
  /** Encapsulated bytes sent to and received from the relay. */
  bytesUp: number;
  bytesDown: number;
  keyFetches: number;
}

const originOf = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return '';
  }
};

/**
 * Sends requests through an OHTTP relay. The gateway's key configuration is
 * fetched through the relay too (GET /keys), so the gateway never sees the
 * viewer's address, and every viewer of that relay gets the same cached
 * configuration (the gateway cannot hand one viewer a key of its own to
 * recognise them by).
 */
export class OhttpClient {
  readonly stats: OhttpStats = { viaRelay: 0, direct: 0, bytesUp: 0, bytesDown: 0, keyFetches: 0 };
  readonly relay: string;
  private readonly f: typeof fetch;
  private readonly configs = new Map<string, Promise<{ client?: OHTTPClient; expires: number }>>();

  constructor(private readonly opts: OhttpOptions) {
    this.relay = opts.relay.replace(/\/$/, '');
    this.f = opts.fetch ?? directFetch;
  }

  /** The gateway that serves this origin (configured, else the origin's own). */
  gatewayFor(origin: string): string {
    return this.opts.gateways?.[origin] ?? defaultGateway(origin);
  }

  /** The gateway's client, or undefined if it has no OHTTP key configuration (asked through the relay; cached). */
  async clientFor(gateway: string, refresh = false): Promise<OHTTPClient | undefined> {
    const cached = this.configs.get(gateway);
    if (cached && !refresh) {
      const got = await cached;
      if (got.expires > Date.now()) return got.client;
    }
    const p = (async () => {
      this.stats.keyFetches++;
      const res = await this.f(`${this.relay}/keys?gateway=${encodeURIComponent(gateway)}`, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
      if (!res.ok) {
        void res.body?.cancel();
        throw new Error(`no key configuration (${res.status})`);
      }
      const config = KeyConfig.select(OHTTP_SUITE, KeyConfig.parseMultiple(new Uint8Array(await res.arrayBuffer())));
      return { client: new OHTTPClient(OHTTP_SUITE, config, { maxMessageSize: OHTTP_MAX_MESSAGE }), expires: Date.now() + (this.opts.keysTtlMs ?? 3_600_000) };
    })().catch(() => ({ client: undefined, expires: Date.now() + 30_000 })); // none: asked again in 30 s (the gateway may come up)
    this.configs.set(gateway, p);
    return (await p).client;
  }

  /** Does this origin's gateway answer (through the relay)? */
  async supports(origin: string): Promise<boolean> {
    return !!(await this.clientFor(this.gatewayFor(origin)));
  }

  /**
   * fetch(), through the relay. The inner request carries only the method,
   * URL, the caller's own headers (never cookies or forwarding headers) and
   * body; the outer one carries no credentials or referrer.
   */
  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const req = new Request(input, init);
    const gateway = this.gatewayFor(new URL(req.url).origin);
    const headers = new Headers(req.headers);
    for (const h of STRIP) headers.delete(h);
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();
    const inner = () => new Request(req.url, { method: req.method, headers, body });
    for (let attempt = 0; ; attempt++) {
      const client = await this.clientFor(gateway, attempt > 0);
      if (!client) throw new TypeError(`no OHTTP gateway for ${new URL(req.url).origin}`);
      const { init: outer, context } = await client.encapsulateRequest(inner());
      const sent = (outer.body as ArrayBuffer).byteLength;
      const res = await this.f(`${this.relay}/relay?gateway=${encodeURIComponent(gateway)}`, { ...outer, signal: init?.signal ?? (input instanceof Request ? input.signal : undefined), cache: 'no-store' });
      this.stats.viaRelay++;
      this.stats.bytesUp += sent;
      // A gateway that rotated its key cannot read the request (400): fetch the new configuration once and retry.
      if (res.status === 400 && attempt === 0) {
        void res.body?.cancel();
        continue;
      }
      if (res.status !== 200 || !res.headers.get('content-type')?.startsWith(MediaType.RESPONSE)) {
        void res.body?.cancel();
        // Like a network error: the caller's "unreachable" handling applies.
        throw new TypeError(`OHTTP relay or gateway answered ${res.status}`);
      }
      const bytes = await res.arrayBuffer();
      this.stats.bytesDown += bytes.byteLength;
      return context.decapsulateResponse(new Response(bytes, { headers: { 'content-type': MediaType.RESPONSE } }));
    }
  }
}

/**
 * Route this context's fetch() through OHTTP: requests to other origins go
 * through the relay when their gateway answers; the page's own origin, the
 * relay and `direct` origins go direct. Returns the client (for its stats)
 * and a function that restores the original fetch.
 */
export function installOhttp(opts: OhttpOptions): { client: OhttpClient; uninstall: () => void } {
  const original = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const previous = globalThis.fetch;
  const client = new OhttpClient({ ...opts, fetch: original });
  const mode = opts.mode ?? 'require';
  const self = typeof location !== 'undefined' ? location.origin : '';
  const direct = new Set([self, originOf(opts.relay), ...(opts.direct ?? []).map(originOf)].filter(Boolean));
  const told = new Set<string>();
  const tell = (origin: string, route: 'ohttp' | 'direct', reason?: string) => {
    if (told.has(origin)) return;
    told.add(origin);
    opts.onEvent?.({ origin, route, reason });
  };
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input instanceof URL ? input.href : new URL(String(input), typeof location !== 'undefined' ? location.href : undefined).href);
    const origin = originOf(url);
    if (mode === 'off' || !/^https?:/.test(url) || direct.has(origin)) {
      client.stats.direct++;
      return original(input, init);
    }
    if (await client.supports(origin)) {
      tell(origin, 'ohttp');
      return client.fetch(input, init);
    }
    if (mode === 'require') {
      tell(origin, 'direct', 'refused: no OHTTP gateway, and direct requests would show your address');
      throw new TypeError(`${origin} has no OHTTP gateway (Network privacy: OHTTP required)`);
    }
    tell(origin, 'direct', 'no OHTTP gateway: sent directly, so it sees your address');
    client.stats.direct++;
    return original(input, init);
  };
  globalThis.fetch = wrapped as typeof fetch;
  if (mode !== 'off') for (const w of opts.warm ?? []) if (originOf(w) && !direct.has(originOf(w))) void client.supports(originOf(w));
  return { client, uninstall: () => void (globalThis.fetch = previous) };
}
