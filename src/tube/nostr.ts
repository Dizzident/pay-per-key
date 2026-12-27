/**
 * The discovery layer, shared by the browser app, the publisher and the tests.
 *
 * Publishing and finding videos uses Nostr: a creator is a keypair, a video is
 * a signed event (NIP-71, kind 34235) sent to any number of relays, and a
 * client reads from whichever relays it chooses. No relay is special: if one
 * drops a creator, the same signed event is still on the others.
 *
 * Only pure helpers from nostr-tools are used (signing, verifying, encoding);
 * the relay connections are a small client over the standard WebSocket so the
 * app can show exactly which relay said what.
 */
import { jsonAtMost, said } from '../lib/read-limit.ts';
import { finalizeEvent, getPublicKey, verifyEvent, type Event as NostrEvent, type EventTemplate } from 'nostr-tools/pure';
import { hexToBytes } from '../lib/iso.ts';
import { checkTerms, type ReleaseTerms } from '../lib/release.ts';
import { mineSliced, mineSync } from '../lib/pow.ts';
import { HLS_IMETA_MIME } from '../lib/blossom-hls.ts';
import { LIVE_START_MIME } from '../lib/live.ts';

export type { NostrEvent };

export interface Filter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  since?: number;
  until?: number;
  limit?: number;
  /** NIP-50 full-text search (relays that do not support it ignore it). */
  search?: string;
  [tag: `#${string}`]: string[] | undefined;
}

export const KIND = {
  profile: 0,
  deletion: 5,
  comment: 1111, // NIP-22
  blossomServers: 10063, // BUD-03
  blossomAuth: 24242, // BUD-02
  video: 34235, // NIP-71, addressable (editable) normal video
  /** NIP-53 live activity: a live stream, addressable per stream; `status` goes planned → live → ended. */
  live: 30311,
  /** NIP-51 video curation set: a curator's named list of videos (`a` tags), addressable per list. */
  videoCuration: 30005,
  /** pay-per-key (non-standard): "I sell the encrypted segments of this manifest", addressable per manifest, expires (NIP-40). */
  seedOffer: 30065,
  /** pay-per-key (non-standard), ephemeral: "this video is in demand / its free sources are busy". Relays pass it on without storing it. */
  want: 20065,
  /** pay-per-key (non-standard), replaceable per host: "I store pieces of files for this price, checked by chunk challenges". */
  storageOffer: 10066,
  /** pay-per-key (non-standard), addressable per manifest: where a video's backup pieces are, so anyone can restore it. */
  backup: 30066,
  /** pay-per-key (non-standard), ephemeral: "quote me storage for these pieces", from a throwaway key. */
  storageRequest: 20067,
  /** pay-per-key (non-standard), ephemeral: a host's signed quote answering a request; the host honours it until it expires. */
  storageBid: 20068,
  /** pay-per-key (non-standard), addressable per (attester, host): "I checked this host N times; it failed F". */
  hostAttestation: 30067,
  /** pay-per-key (non-standard), addressable per video (d = contentId): which release agents hold shares of its keys, and the prices. */
  keyRelease: 30068,
  /** pay-per-key (non-standard), addressable per video (d = contentId): the video's ticket key and the seeders whose capacity the creator has bought ahead (docs/RETAINERS.md). */
  retainers: 30069,
  /** pay-per-key (non-standard), an ordinary event (relays keep it, nothing replaces it): one record of a video's delivery statistics, naming the one before. */
  deliveryRecord: 4069,
  /** pay-per-key (non-standard): a seeder's receipt for capacity bought ahead. Carried inside the creator's list. */
  capacityReceipt: 4070,
} as const;

/**
 * NIP-13 proof of work (bits) the app puts on what anyone can post for free,
 * and the minimums the demo's open relays and seeders ask (GAPS D2, D8):
 * about a second of one browser thread for a comment, a quarter of that for
 * a wanted note (posted in the background while watching), and as much for
 * a curator's list (only lists with it count towards a video's popularity,
 * src/tube/discovery.ts). Measured in docs/TUBE.md, "Spam and fake demand".
 */
export const POW: Record<number, number> = { [KIND.comment]: 20, [KIND.want]: 18, [KIND.videoCuration]: 18 };

export const now = () => Math.floor(Date.now() / 1000);

export function sign(template: Omit<EventTemplate, 'created_at'> & { created_at?: number }, skHex: string): NostrEvent {
  return finalizeEvent({ created_at: now(), ...template }, hexToBytes(skHex));
}

export const pubkeyOf = (skHex: string) => getPublicKey(hexToBytes(skHex));

/** Sign with `difficulty` bits of NIP-13 proof of work, mined here (blocks: Node and tests; the browser mines in workers, src/web/tube/pow-client.ts). */
export function signWithPow(template: Omit<EventTemplate, 'created_at'> & { created_at?: number }, skHex: string, difficulty: number): NostrEvent {
  if (!(difficulty > 0)) return sign(template, skHex);
  const m = mineSync({ pubkey: pubkeyOf(skHex), created_at: template.created_at ?? now(), kind: template.kind, tags: template.tags, content: template.content }, difficulty);
  return sign({ kind: m.kind, created_at: m.created_at, tags: m.tags, content: m.content }, skHex);
}
/**
 * Publish, for a program that nobody watches: relays that ask for proof of work (some do only while they are nearly full)
 * get it again with as much as they ask, up to 24 bits. The same event but for its `nonce` tag, and so its id. `sk`: the key that signed it.
 */
export async function publishWorked(relays: Pick<RelayPool, 'publish'>, ev: NostrEvent, sk: string, timeoutMs?: number): Promise<Map<string, { ok: boolean; message: string }>> {
  const out = await relays.publish(ev, timeoutMs);
  const ask = [...out].flatMap(([url, r]) => (r.ok ? [] : [{ url, bits: powAsked(r.message) }])).filter((a) => a.bits > 0 && a.bits <= 24);
  if (!ask.length || ev.pubkey !== pubkeyOf(sk)) return out;
  const { pubkey, created_at, kind, content } = ev;
  const m = await mineSliced({ pubkey, created_at, kind, content, tags: ev.tags.filter((t) => t[0] !== 'nonce') }, Math.max(...ask.map((a) => a.bits)));
  const again = await relays.publish(sign({ kind, created_at, content, tags: m.tags }, sk), timeoutMs, undefined, ask.map((a) => a.url));
  for (const { url } of ask) out.set(url, again.get(url) ?? out.get(url)!);
  return out;
}
/** The bits that a relay's refusal names ("pow: kind 1 needs 18 bits…", "pow: … is less than 18"); 0: it is not about work. */
export const powAsked = (message: string): number => Number(/^pow:.*?(?:needs|less than(?: its committed target)?) (\d{1,2})\b/.exec(message)?.[1] ?? (/^pow:/.test(message) ? /\b(\d{1,2}) bits/.exec(message)?.[1] : 0) ?? 0);
export const tagValue = (ev: NostrEvent, name: string) => ev.tags.find((t) => t[0] === name)?.[1];
export const tagValues = (ev: NostrEvent, name: string) => ev.tags.filter((t) => t[0] === name).map((t) => t[1]!);

export const isReplaceable = (k: number) => k === 0 || k === 3 || (k >= 10000 && k < 20000);
export const isAddressable = (k: number) => k >= 30000 && k < 40000;
export const isEphemeral = (k: number) => k >= 20000 && k < 30000;

/** The key under which only the newest version of an event is kept (NIP-01), or undefined for regular events. */
export function replaceKey(ev: NostrEvent): string | undefined {
  if (isReplaceable(ev.kind)) return `${ev.kind}:${ev.pubkey}`;
  if (isAddressable(ev.kind)) return `${ev.kind}:${ev.pubkey}:${tagValue(ev, 'd') ?? ''}`;
  return undefined;
}

/** Text a NIP-50 search matches against: content, title, summary and hashtags. */
export function searchableText(ev: NostrEvent): string {
  return [ev.content, tagValue(ev, 'title'), tagValue(ev, 'summary'), ...tagValues(ev, 't')].join(' ').toLowerCase();
}

const strings = (x: unknown) => Array.isArray(x) && x.every((v) => typeof v === 'string');
/** Is this a filter as NIP-01 (and NIP-50) has them? For filters from others: matchFilter throws on what is not. */
export function isFilter(f: unknown): f is Filter {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return false;
  return Object.entries(f).every(([k, v]) =>
    k === 'ids' || k === 'authors' || k.startsWith('#') ? strings(v)
    : k === 'kinds' ? Array.isArray(v) && v.every((n) => Number.isInteger(n))
    : k === 'since' || k === 'until' || k === 'limit' ? typeof v === 'number' && Number.isFinite(v)
    : k === 'search' ? typeof v === 'string'
    : true);
}
/** Has this an event's fields, of the right kinds? For events from others, before anything reads them (verifyEvent checks the signature). */
export function isEvent(e: unknown): e is NostrEvent {
  if (!e || typeof e !== 'object') return false;
  const x = e as Record<string, unknown>;
  return ['id', 'pubkey', 'sig', 'content'].every((k) => typeof x[k] === 'string') && Number.isSafeInteger(x.kind) && Number.isSafeInteger(x.created_at) && Array.isArray(x.tags) && x.tags.every(strings);
}

/** The values of an event's tags, by name. */
export function valuesByName(ev: NostrEvent): Map<string, Set<string>> {
  const by = new Map<string, Set<string>>();
  for (const [name, value] of ev.tags) if (value !== undefined) by.get(name!)?.add(value) ?? by.set(name!, new Set([value]));
  return by;
}
const meet = (a: Set<string>, b: Set<string> | undefined): boolean => {
  if (!b) return false;
  const [few, many] = a.size < b.size ? [a, b] : [b, a];
  for (const x of few) if (many.has(x)) return true;
  return false;
};

/**
 * A filter, ready to be asked of many events (a relay's: the lists in it are
 * as long as a stranger likes). Many filters asked of one event: with its
 * `valuesByName`, so that long lists there cost no more either.
 */
export function matcher(f: Filter): (ev: NostrEvent, values?: Map<string, Set<string>>) => boolean {
  const [ids, authors, kinds] = [f.ids && new Set(f.ids), f.authors && new Set(f.authors), f.kinds && new Set(f.kinds)];
  const tags = Object.entries(f).flatMap(([k, v]) => (k.startsWith('#') && Array.isArray(v) ? [[k.slice(1), new Set(v as string[])] as const] : []));
  const words = (f.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  return (ev, of) => {
    if (ids && !ids.has(ev.id)) return false;
    if (authors && !authors.has(ev.pubkey)) return false;
    if (kinds && !kinds.has(ev.kind)) return false;
    if (f.since !== undefined && ev.created_at < f.since) return false;
    if (f.until !== undefined && ev.created_at > f.until) return false;
    if (tags.length > 4) of ??= valuesByName(ev); // (else thousands of names, each looked for among thousands of tags)
    if (!tags.every(([name, values]) => (of ? meet(values, of.get(name)) : ev.tags.some((t) => t[0] === name && values.has(t[1]!))))) return false;
    if (!words.length) return true;
    const text = searchableText(ev);
    return words.every((w) => text.includes(w));
  };
}
export const matchFilter = (f: Filter, ev: NostrEvent): boolean => matcher(f)(ev);

/** 'via OHTTP': read through an OHTTP gateway (src/tube/nostr-ohttp.ts), no connection of the viewer's own. */
export type RelayStatus = 'connecting' | 'open' | 'failed' | 'via OHTTP' | 'not contacted';

export interface QueryResult {
  events: NostrEvent[];
  /** Event id -> relays that returned it. */
  seenOn: Map<string, string[]>;
  /** Relay -> why it returned nothing (unreachable, timed out, CLOSED reason). */
  errors: Map<string, string>;
  /** Some relay left events out (through OHTTP an answer is one size: ObliviousRelayPool): older ones need `until`. */
  more?: boolean;
}

/** What a query may ask besides its filters (RelayPool.query). */
export interface QueryOptions {
  /** Through OHTTP only, where an answer is one size (ObliviousRelayPool): up to this many pages per relay. */
  pages?: number;
  /**
   * A lookup that follows the read (its authors' names): called once, as soon
   * as every relay's first answer is in and before any of it is checked, with
   * the authors of the events in them as they came, newest first. Checking
   * waits until the promise it returns settles, so the lookup leaves at the
   * same time whatever the answers hold (review-dec4 cross-check). They are
   * unchecked: anyone can be among them (as anyone can sign an event from a
   * fresh key), so good for a lookup, not for what is shown. (Over WebSocket,
   * where events are checked as they come, the checked events' authors, once
   * the read is done.)
   */
  onAuthors?: (authors: string[]) => Promise<unknown> | void;
  /** The page starts what comes next only once this is read (a video's key release, before it plays): checked apart from all else, so not after it. */
  waited?: boolean;
}

/** The authors of these events as they came (unchecked: anything with a hex pubkey), newest first. */
export function authorsOf(events: unknown[]): string[] {
  const out: { pubkey: string; at: number }[] = [];
  for (const x of events) {
    const e = (x && typeof x === 'object' ? x : {}) as { pubkey?: unknown; created_at?: unknown };
    if (typeof e.pubkey === 'string' && /^[0-9a-f]{64}$/.test(e.pubkey)) out.push({ pubkey: e.pubkey, at: Number.isSafeInteger(e.created_at) ? (e.created_at as number) : 0 });
  }
  return out.sort((a, b) => b.at - a.at).map((e) => e.pubkey);
}

/** Calls a QueryOptions.onAuthors: settles once its lookup has, never throws. */
export function lookupOf(onAuthors: NonNullable<QueryOptions['onAuthors']>, authors: string[]): Promise<void> {
  try {
    return Promise.resolve(onAuthors(authors)).then(
      () => undefined,
      () => undefined,
    );
  } catch {
    return Promise.resolve();
  }
}

type Listener = (msg: unknown[]) => void;

/**
 * Talks to several relays at once. Every event received is signature-checked
 * and re-matched against the filter, so a relay can withhold events but cannot
 * forge or inject them.
 */
export class RelayPool {
  readonly status = new Map<string, RelayStatus>();
  private sockets = new Map<string, Promise<WebSocket>>();
  private listeners = new Map<string, Map<string, Listener>>();
  private counter = 0;
  /** Told of every event that passed its signature check (the app takes the OHTTP keys records pin, GAPS V1). */
  onVerified?: (ev: NostrEvent) => void;

  constructor(
    public urls: string[],
    private readonly connectTimeoutMs = 3000,
  ) {}

  private connect(url: string): Promise<WebSocket> {
    let p = this.sockets.get(url);
    if (p) return p;
    this.status.set(url, 'connecting');
    p = new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('connect timeout'));
      }, this.connectTimeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        this.status.set(url, 'open');
        resolve(ws);
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('unreachable'));
      };
      ws.onclose = () => {
        this.sockets.delete(url);
        if (this.status.get(url) === 'open') this.status.delete(url);
      };
      ws.onmessage = (m) => {
        let msg: unknown[];
        try {
          msg = JSON.parse(String(m.data)) as unknown[];
        } catch {
          return;
        }
        // (A relay is a stranger, and in Node an error thrown here ends the process: review 55, M7.)
        if (!Array.isArray(msg)) return;
        const key = typeof msg[1] === 'string' ? msg[1] : '';
        try {
          this.listeners.get(url)?.get(key)?.(msg);
        } catch (e) {
          console.error(`a message from ${url} was ignored: ${(e as Error)?.message}`);
        }
      };
    });
    p.catch(() => {
      this.status.set(url, 'failed');
      this.sockets.delete(url);
    });
    this.sockets.set(url, p);
    return p;
  }

  private listen(url: string, key: string, fn: Listener) {
    if (!this.listeners.has(url)) this.listeners.set(url, new Map());
    this.listeners.get(url)!.set(key, fn);
    return () => this.listeners.get(url)?.delete(key);
  }

  /**
   * Everything that matches, page by page: a relay gives a few hundred events in one answer (500, most of them). Each
   * relay is read by itself, as the pages of each end elsewhere.
   */
  async queryAll(filter: Filter, timeoutMs = 10_000): Promise<QueryResult> {
    const byId = new Map<string, NostrEvent>();
    const seenOn = new Map<string, string[]>();
    const errors = new Map<string, string>();
    await Promise.all(this.urls.map(async (url) => {
      const one = this.urls.length === 1 ? this : new RelayPool([url]);
      const got = new Set<string>();
      for (let until = filter.until; ; ) {
        const r = await one.query([{ ...filter, limit: 500, ...(until !== undefined && { until }) }], timeoutMs);
        for (const [u, why] of r.errors) errors.set(u, why);
        const had = got.size;
        for (const e of r.events) {
          if (!got.has(e.id)) seenOn.set(e.id, [...(seenOn.get(e.id) ?? []), url]);
          got.add(e.id);
          byId.set(e.id, e);
        }
        if (r.errors.size || !r.events.length || got.size === had) break;
        // (Again from the oldest second itself: others of that second may have been cut off.)
        until = Math.min(...r.events.map((e) => e.created_at));
      }
      if (one !== this) one.close();
    }));
    return { events: [...byId.values()], seenOn, errors } as QueryResult;
  }

  /**
   * Ask every relay, wait for each one's end-of-stored-events (or a timeout), merge and verify.
   * (QueryOptions: `pages`, through OHTTP only; `onAuthors`, a lookup that follows.)
   */
  async query(filters: Filter[], timeoutMs = 4000, opts: QueryOptions = {}): Promise<QueryResult> {
    const byId = new Map<string, NostrEvent>();
    const seenOn = new Map<string, string[]>();
    const errors = new Map<string, string>();
    await Promise.all(
      this.urls.map(async (url) => {
        let ws: WebSocket;
        try {
          ws = await this.connect(url);
        } catch (e) {
          errors.set(url, (e as Error).message);
          return;
        }
        const sub = `q${++this.counter}`;
        await new Promise<void>((resolve) => {
          const finish = (err?: string) => {
            clearTimeout(timer);
            off();
            if (err) errors.set(url, err);
            try {
              ws.send(JSON.stringify(['CLOSE', sub]));
            } catch {}
            resolve();
          };
          const timer = setTimeout(() => finish('timed out'), timeoutMs);
          const off = this.listen(url, sub, (msg) => {
            if (msg[0] === 'EOSE') return finish();
            if (msg[0] === 'CLOSED') return finish(String(msg[2] ?? 'closed by relay'));
            if (msg[0] !== 'EVENT') return;
            const ev = msg[2] as NostrEvent;
            if (!isEvent(ev) || !filters.some((f) => matchFilter({ ...f, search: undefined }, ev)) || !verifyEvent(ev)) return;
            if (!byId.has(ev.id)) this.onVerified?.(ev);
            byId.set(ev.id, ev);
            seenOn.set(ev.id, [...(seenOn.get(ev.id) ?? []), url]);
          });
          ws.send(JSON.stringify(['REQ', sub, ...filters]));
        });
      }),
    );
    // Relays that ignore NIP-50 return everything: apply the search here too.
    const events = newestVersions([...byId.values()].filter((ev) => filters.some((f) => matchFilter(f, ev)))).sort((a, b) => b.created_at - a.created_at);
    if (opts.onAuthors) await lookupOf(opts.onAuthors, authorsOf(events));
    return { events, seenOn, errors };
  }

  /** Send an event to every relay; returns each relay's OK / refusal message. */
  async publish(ev: NostrEvent, timeoutMs = 4000, _page?: object, urls = this.urls): Promise<Map<string, { ok: boolean; message: string }>> {
    const out = new Map<string, { ok: boolean; message: string }>();
    await Promise.all(
      urls.map(async (url) => {
        try {
          const ws = await this.connect(url);
          const result = await new Promise<{ ok: boolean; message: string }>((resolve) => {
            const timer = setTimeout(() => {
              off();
              resolve({ ok: false, message: 'timed out' });
            }, timeoutMs);
            const off = this.listen(url, ev.id, (msg) => {
              if (msg[0] !== 'OK') return;
              clearTimeout(timer);
              off();
              resolve({ ok: msg[2] === true, message: String(msg[3] ?? '') });
            });
            ws.send(JSON.stringify(['EVENT', ev]));
          });
          out.set(url, result);
        } catch (e) {
          out.set(url, { ok: false, message: (e as Error).message });
        }
      }),
    );
    return out;
  }

  /** Ends each live subscription there is (close). */
  private readonly following = new Set<() => void>();

  /**
   * Live subscription: `onEvent` gets every stored and new matching event
   * (signature-checked) until the returned function is called.
   */
  subscribe(filters: Filter[], onEvent: (ev: NostrEvent, relay: string) => void): () => void {
    const offs = new Map<string, () => void>();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let closed = false;
    /** Asked for again when the line breaks, or could not be made: a relay is started again now and then, and nobody looks after this program. */
    const follow = (url: string, pause: number) => {
      const again = (ms: number) => {
        if (closed) return;
        const t = setTimeout(() => (timers.delete(t), follow(url, Math.min(60_000, ms * 2))), ms * (0.5 + Math.random()));
        (t as { unref?: () => void }).unref?.();
        timers.add(t);
      };
      void this.connect(url).then(
        (ws) => {
          if (closed) return;
          const since = Date.now();
          const sub = `s${++this.counter}`;
          let over = false;
          const ended = (ms: number) => {
            if (over) return;
            over = true;
            offs.get(url)?.();
            offs.delete(url);
            again(ms);
          };
          // (A relay that takes each connection and drops it is asked ever less often, as one that takes none is.)
          const broken = () => ended(Date.now() - since > 60_000 ? 1000 : pause);
          ws.addEventListener('close', broken, { once: true });
          const off = this.listen(url, sub, (msg) => {
            if (msg[0] === 'CLOSED') return ended(30_000);
            if (msg[0] !== 'EVENT') return;
            const ev = msg[2] as NostrEvent;
            if (isEvent(ev) && filters.some((f) => matchFilter(f, ev)) && verifyEvent(ev)) {
              this.onVerified?.(ev);
              onEvent(ev, url);
            }
          });
          offs.set(url, () => {
            off();
            try {
              ws.send(JSON.stringify(['CLOSE', sub]));
            } catch {}
          });
          try {
            ws.send(JSON.stringify(['REQ', sub, ...filters]));
          } catch {
            broken(); // (closed just now)
          }
        },
        () => again(pause),
      );
    };
    const stop = () => {
      closed = true;
      timers.forEach(clearTimeout);
      offs.forEach((f) => f());
      this.following.delete(stop);
    };
    this.following.add(stop);
    for (const url of this.urls) follow(url, 1000);
    return stop;
  }

  /** A new page begins (the app routes): nothing here; through OHTTP the page's poll starts again (nostr-ohttp.ts). */
  newPage(): void {}

  /** The page now open, to give publish with a post that takes time to make (its proof of work). Used through OHTTP only. */
  pageToken(): object {
    return this;
  }

  close() {
    for (const stop of [...this.following]) stop();
    for (const p of this.sockets.values()) p.then((ws) => ws.close()).catch(() => {});
    this.sockets.clear();
  }
}

/** Keep only the newest version of replaceable/addressable events (relays may hold different versions). */
export function newestVersions(events: NostrEvent[]): NostrEvent[] {
  const best = new Map<string, NostrEvent>();
  for (const ev of events) {
    const key = replaceKey(ev) ?? ev.id;
    const cur = best.get(key);
    if (!cur || ev.created_at > cur.created_at || (ev.created_at === cur.created_at && ev.id < cur.id)) best.set(key, ev);
  }
  return [...best.values()];
}

// ---------------------------------------------------------------- videos

/** What a pay-per-key video announcement carries, parsed from a NIP-71 event. */
export interface VideoInfo {
  event: NostrEvent;
  /** NIP-33 address `34235:<pubkey>:<d>`, stable across metadata edits. */
  address: string;
  pubkey: string;
  d: string;
  title: string;
  summary: string;
  publishedAt: number;
  hashtags: string[];
  duration: number;
  /** sha256 of the signed manifest bytes: the event (signed by the creator's Nostr key) pins the manifest. */
  manifestSha256: string;
  /** Where the manifest blob can be fetched (url + fallbacks). */
  manifestUrls: string[];
  thumbnails: string[];
  /**
   * Advertised price (`ppk-price`); the manifest is authoritative and is
   * checked before paying. Events in the draft's minimal form may leave it
   * out (`priceListed` false): the price is then only in the manifest.
   */
  price: { amount: number; unit: string; perSeconds: number };
  priceListed: boolean;
  /** The NIP-71 HLS form (docs/spec/drafts): a playlist blob on Blossom servers, if announced. */
  hls?: { sha256: string; urls: string[] };
  keyServer: string;
  mint: string;
  /**
   * The creator's per-video referral terms: the most a site may take, as a
   * percentage of each payment, and optionally which sites (by pubkey) may.
   * Absent means no commission. The creator's key server enforces this.
   */
  commission: { max: number; sites: string[] };
}

export const PPK_MANIFEST_MIME = 'application/vnd.pay-per-key.manifest+json';
export const PPK_TAG = 'pay-per-key';

export function videoEvent(v: {
  contentId: string;
  title: string;
  summary: string;
  hashtags: string[];
  duration: number;
  manifestSha256: string;
  manifestUrls: string[];
  thumbnailUrls: string[];
  dim: string;
  price: { amount: number; unit: string; perSeconds: number };
  keyServer: string;
  mint: string;
  commission?: { max: number; sites?: string[] };
  publishedAt?: number;
  /** The HLS playlist blob (lib/blossom-hls.ts) and its URLs on each mirror: listed first, for NIP-71 clients. */
  hls?: { sha256: string; urls: string[] };
}): Omit<EventTemplate, 'created_at'> {
  const [url, ...fallbacks] = v.manifestUrls;
  const [hlsUrl, ...hlsFallbacks] = v.hls?.urls ?? [];
  return {
    kind: KIND.video,
    content: v.summary,
    tags: [
      ['d', v.contentId],
      ['title', v.title],
      ['published_at', String(v.publishedAt ?? now())],
      ['alt', `Pay-per-key video: ${v.title}. Encrypted; keys are sold per segment over HTTP 402.`],
      // A NIP-71 variant a stock HLS player can open (it then needs to pay for keys: NUT-24).
      ...(v.hls && hlsUrl
        ? [[
            'imeta',
            `url ${hlsUrl}`,
            `x ${v.hls.sha256}`,
            `m ${HLS_IMETA_MIME}`,
            `dim ${v.dim}`,
            `duration ${v.duration.toFixed(3)}`,
            ...v.thumbnailUrls.map((u) => `image ${u}`),
            ...hlsFallbacks.map((u) => `fallback ${u}`),
          ]]
        : []),
      [
        'imeta',
        `url ${url}`,
        `x ${v.manifestSha256}`,
        `m ${PPK_MANIFEST_MIME}`,
        `dim ${v.dim}`,
        `duration ${v.duration.toFixed(3)}`,
        ...v.thumbnailUrls.map((u) => `image ${u}`),
        ...fallbacks.map((u) => `fallback ${u}`),
        'service blossom',
      ],
      ...[PPK_TAG, ...v.hashtags].map((t) => ['t', t.toLowerCase()]),
      ['ppk-price', String(v.price.amount), v.price.unit, String(v.price.perSeconds)],
      ['ppk-keyserver', v.keyServer],
      ['ppk-mint', v.mint],
      ['ppk-commission', String(v.commission?.max ?? 0), ...(v.commission?.sites ?? [])],
    ],
  };
}

/** Parse a video announcement; undefined if it is not a (well-formed) pay-per-key video. */
export function parseVideo(ev: NostrEvent): VideoInfo | undefined {
  if (ev.kind !== KIND.video) return undefined;
  // Two forms are read: ours (manifest imeta plus ppk-* tags) and the draft's
  // minimal NIP-71 form (manifest imeta, optionally an HLS imeta; price, key
  // server and mints only in the signed manifest).
  const imetas = ev.tags.filter((t) => t[0] === 'imeta').map(imetaFields);
  const fields = imetas.find((f) => f.some(([k, v]) => k === 'm' && v.toLowerCase() === PPK_MANIFEST_MIME));
  const price = ev.tags.find((t) => t[0] === 'ppk-price');
  const d = tagValue(ev, 'd');
  if (!fields || !d) return undefined;
  const get = (k: string, f = fields) => f.filter(([x]) => x === k).map(([, v]) => v);
  const sha = get('x')[0];
  if (!sha || !/^[0-9a-f]{64}$/.test(sha)) return undefined;
  const hlsFields = imetas.find((f) => f.some(([k, v]) => k === 'm' && /^application\/(x-mpegurl|vnd\.apple\.mpegurl)$/i.test(v)));
  const hlsSha = hlsFields && get('x', hlsFields)[0];
  const hlsUrls = hlsFields ? [...get('url', hlsFields), ...get('fallback', hlsFields)] : [];
  return {
    event: ev,
    address: `${KIND.video}:${ev.pubkey}:${d}`,
    pubkey: ev.pubkey,
    d,
    title: tagValue(ev, 'title') ?? '(untitled)',
    summary: ev.content,
    publishedAt: Number(tagValue(ev, 'published_at') ?? ev.created_at),
    hashtags: tagValues(ev, 't').filter((t) => t !== PPK_TAG),
    duration: Number(get('duration')[0] ?? 0),
    manifestSha256: sha,
    manifestUrls: [...get('url'), ...get('fallback')],
    thumbnails: get('image'),
    price: price ? { amount: Number(price[1]), unit: price[2] ?? 'sat', perSeconds: Number(price[3] ?? 4) } : { amount: 0, unit: 'sat', perSeconds: 4 },
    priceListed: !!price,
    ...(hlsSha && /^[0-9a-f]{64}$/.test(hlsSha) && hlsUrls.length ? { hls: { sha256: hlsSha, urls: hlsUrls } } : {}),
    keyServer: tagValue(ev, 'ppk-keyserver') ?? '',
    mint: tagValue(ev, 'ppk-mint') ?? '',
    commission: (() => {
      const t = ev.tags.find((x) => x[0] === 'ppk-commission');
      const max = Number(t?.[1] ?? 0);
      return { max: Number.isFinite(max) && max > 0 ? Math.min(max, 100) : 0, sites: (t?.slice(2) ?? []).filter((s) => /^[0-9a-f]{64}$/.test(s)) };
    })(),
  };
}

export interface LiveInfo {
  event: NostrEvent;
  /** `30311:<pubkey>:<d>`; d is the stream ID. */
  address: string;
  pubkey: string;
  d: string;
  title: string;
  summary: string;
  image?: string;
  status: 'planned' | 'live' | 'ended';
  starts: number;
  ends?: number;
  /** NIP-40: a 'live' announcement lapses unless the creator refreshes it (a stream that died without saying so). */
  expires?: number;
  hashtags: string[];
  /** sha256 of the signed start record (lib/live.ts): the announcement pins it, as a video's pins its manifest. */
  startSha256: string;
  startUrls: string[];
  price: { amount: number; unit: string; perSeconds: number };
  keyServer: string;
  mint: string;
  commission: { max: number; sites: string[] };
}

/**
 * A pay-per-key live stream as a NIP-53 live activity. No \`streaming\` tag: a
 * stock NIP-53 client would try to play it, and the stream is only playable
 * by paying for its keys. The start record is pinned by hash (imeta); the
 * window of entries is at the key server the start record names.
 */
export function liveEvent(v: {
  streamId: string;
  title: string;
  summary: string;
  hashtags: string[];
  status: LiveInfo['status'];
  starts: number;
  ends?: number;
  expires?: number;
  image?: string[];
  startSha256: string;
  startUrls: string[];
  price: { amount: number; unit: string; perSeconds: number };
  keyServer: string;
  mint: string;
  commission?: { max: number; sites?: string[] };
}): Omit<EventTemplate, 'created_at'> {
  const [url, ...fallbacks] = v.startUrls;
  return {
    kind: KIND.live,
    content: '',
    tags: [
      ['d', v.streamId],
      ['title', v.title],
      ['summary', v.summary],
      ...(v.image ?? []).slice(0, 1).map((u) => ['image', u]),
      ['status', v.status],
      ['starts', String(v.starts)],
      ...(v.ends !== undefined ? [['ends', String(v.ends)]] : []),
      ...(v.expires !== undefined ? [['expiration', String(v.expires)]] : []),
      ['alt', `Pay-per-key live stream: ${v.title}. Encrypted; keys are sold per segment over HTTP 402.`],
      ['imeta', `url ${url}`, `x ${v.startSha256}`, `m ${LIVE_START_MIME}`, ...(v.image ?? []).map((u) => `image ${u}`), ...fallbacks.map((u) => `fallback ${u}`), 'service blossom'],
      ...[PPK_TAG, ...v.hashtags].map((t) => ['t', t.toLowerCase()]),
      ['ppk-price', String(v.price.amount), v.price.unit, String(v.price.perSeconds)],
      ['ppk-keyserver', v.keyServer],
      ['ppk-mint', v.mint],
      ['ppk-commission', String(v.commission?.max ?? 0), ...(v.commission?.sites ?? [])],
    ],
  };
}

/** Parse a live announcement; undefined if it is not a (well-formed) pay-per-key stream. */
export function parseLive(ev: NostrEvent): LiveInfo | undefined {
  if (ev.kind !== KIND.live) return undefined;
  const d = tagValue(ev, 'd');
  const fields = ev.tags.filter((t) => t[0] === 'imeta').map(imetaFields).find((f) => f.some(([k, v]) => k === 'm' && v.toLowerCase() === LIVE_START_MIME));
  if (!d || !/^[0-9a-f]{32}$/.test(d) || !fields) return undefined;
  const get = (k: string) => fields.filter(([x]) => x === k).map(([, v]) => v);
  const sha = get('x')[0];
  if (!sha || !/^[0-9a-f]{64}$/.test(sha)) return undefined;
  const status = tagValue(ev, 'status');
  const price = ev.tags.find((t) => t[0] === 'ppk-price');
  const t = ev.tags.find((x) => x[0] === 'ppk-commission');
  const max = Number(t?.[1] ?? 0);
  const ends = Number(tagValue(ev, 'ends'));
  return {
    event: ev,
    address: `${KIND.live}:${ev.pubkey}:${d}`,
    pubkey: ev.pubkey,
    d,
    title: tagValue(ev, 'title') ?? '(untitled)',
    summary: tagValue(ev, 'summary') ?? ev.content,
    image: tagValue(ev, 'image') ?? get('image')[0],
    status: status === 'live' || status === 'ended' ? status : 'planned',
    starts: Number(tagValue(ev, 'starts') ?? ev.created_at),
    ...(Number.isFinite(ends) && ends > 0 ? { ends } : {}),
    ...(Number(tagValue(ev, 'expiration')) > 0 ? { expires: Number(tagValue(ev, 'expiration')) } : {}),
    hashtags: tagValues(ev, 't').filter((x) => x !== PPK_TAG),
    startSha256: sha,
    startUrls: [...get('url'), ...get('fallback')],
    price: price ? { amount: Number(price[1]), unit: price[2] ?? 'sat', perSeconds: Number(price[3] ?? 4) } : { amount: 0, unit: 'sat', perSeconds: 4 },
    keyServer: tagValue(ev, 'ppk-keyserver') ?? '',
    mint: tagValue(ev, 'ppk-mint') ?? '',
    commission: { max: Number.isFinite(max) && max > 0 ? Math.min(max, 100) : 0, sites: (t?.slice(2) ?? []).filter((s) => /^[0-9a-f]{64}$/.test(s)) },
  };
}

/** A 'live' announcement is refreshed this often, and lapses this long after (NIP-40). */
export const LIVE_REFRESH_SEC = 300;
export const LIVE_TTL_SEC = 900;
/**
 * Live now: said so, and said recently. Without an expiration (another client's), NIP-53's rule: a
 * 'live' event not updated for an hour has ended.
 */
export const isLiveNow = (l: LiveInfo, nowSec = Math.floor(Date.now() / 1000)) =>
  l.status === 'live' && (l.expires !== undefined ? l.expires > nowSec : l.event.created_at > nowSec - 3600);

/** An imeta tag's space-separated "key value" fields (NIP-92). */
const imetaFields = (t: string[]) => t.slice(1).filter((f) => f.includes(' ')).map((f) => [f.slice(0, f.indexOf(' ')), f.slice(f.indexOf(' ') + 1)] as const);

export interface Profile {
  name: string;
  about: string;
  picture?: string;
}

export function parseProfile(ev: NostrEvent | undefined): Profile | undefined {
  if (!ev) return undefined;
  try {
    const p = JSON.parse(ev.content) as Partial<Profile> & { display_name?: string };
    return { name: String(p.display_name || p.name || ''), about: String(p.about ?? ''), picture: p.picture };
  } catch {
    return undefined;
  }
}

/** NIP-22 comment on an addressable event (the video). */
export function commentEvent(video: VideoInfo, text: string, relayHint = ''): Omit<EventTemplate, 'created_at'> {
  return {
    kind: KIND.comment,
    content: text,
    tags: [
      ['A', video.address, relayHint],
      ['K', String(video.event.kind)], // (a video's, or a stream's: NIP-22's root kind)
      ['P', video.pubkey],
      ['a', video.address, relayHint],
      ['e', video.event.id, relayHint],
      ['k', String(video.event.kind)],
      ['p', video.pubkey],
    ],
  };
}

// ---------------------------------------------------------------- blossom

/** BUD-02 upload authorization: a short-lived signed event naming the blob's hash. */
export function blossomAuth(skHex: string, sha256: string, what: string): string {
  const ev = sign(
    {
      kind: KIND.blossomAuth,
      content: `Upload ${what}`,
      tags: [
        ['t', 'upload'],
        ['x', sha256],
        ['expiration', String(now() + 300)],
      ],
    },
    skHex,
  );
  // BUD-11: base64url, no padding.
  const utf8 = new TextEncoder().encode(JSON.stringify(ev));
  return `Nostr ${btoa(Array.from(utf8, (c) => String.fromCharCode(c)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

export interface BlobDescriptor {
  url: string;
  sha256: string;
  size: number;
  type: string;
  uploaded: number;
}

/** PUT a blob to a Blossom server (BUD-02). */
export async function uploadBlob(server: string, bytes: Uint8Array, type: string, sha256: string, skHex: string, what = 'blob', timeoutMs?: number): Promise<BlobDescriptor> {
  const res = await fetch(`${server.replace(/\/$/, '')}/upload`, {
    method: 'PUT',
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    headers: { Authorization: blossomAuth(skHex, sha256, what), 'Content-Type': type, 'X-SHA-256': sha256 },
    body: bytes as BodyInit,
  });
  if (!res.ok) throw new Error(`${server}: ${res.status} ${res.headers.get('X-Reason') ?? (await said(res))}`);
  return await jsonAtMost<BlobDescriptor>(res);
}

// ------------------------------------------------------------------ paid seeding

/** A seeder's offer: the encrypted segments of one manifest, for a price per segment. */
export interface SeedOffer {
  seller: string;
  /** The seeder's chosen display name (unverified). */
  name?: string;
  manifestSha256: string;
  /** Base URL: segments are GET <url>/<sha256> (Blossom-style), paid by channel. */
  url: string;
  price: number;
  unit: string;
  mint: string;
  expires: number;
}

export function seedOfferEvent(o: Omit<SeedOffer, 'seller'>, sk: string, extraTags: string[][] = []): NostrEvent {
  return sign(
    {
      kind: KIND.seedOffer,
      content: '',
      tags: [
        ['d', o.manifestSha256],
        ['x', o.manifestSha256],
        ['url', o.url],
        ['price', String(o.price), o.unit],
        ['mint', o.mint],
        ...(o.name ? [['name', o.name]] : []),
        ['expiration', String(o.expires)], // NIP-40: the offer lapses unless refreshed
        ...extraTags,
      ],
    },
    sk,
  );
}

export function parseSeedOffer(ev: NostrEvent, at = now()): SeedOffer | undefined {
  if (ev.kind !== KIND.seedOffer) return undefined;
  const price = ev.tags.find((t) => t[0] === 'price');
  const o = {
    seller: ev.pubkey,
    name: tagValue(ev, 'name')?.slice(0, 40),
    manifestSha256: tagValue(ev, 'd') ?? '',
    url: tagValue(ev, 'url') ?? '',
    price: Number(price?.[1]),
    unit: price?.[2] ?? '',
    mint: tagValue(ev, 'mint') ?? '',
    expires: Number(tagValue(ev, 'expiration') ?? 0),
  };
  if (!/^[0-9a-f]{64}$/.test(o.manifestSha256) || !/^https?:\/\//.test(o.url) || !(Number.isSafeInteger(o.price) && o.price >= 0) || o.expires <= at) return undefined;
  return o;
}

/**
 * A "wanted" note, signed by a throwaway key: the video with this manifest is
 * being watched and its free sources are busy. Seeders count them to decide
 * what to fetch and sell. `sources` tells them where to get it.
 */
export function wantEvent(manifestSha256: string, sources: string[], sk: string, difficulty = 0): NostrEvent {
  return signWithPow(wantTemplate(manifestSha256, sources), sk, difficulty);
}

/** The unsigned note, for mining elsewhere. Seeders count it only with proof of work (src/tube/demand.ts). */
export function wantTemplate(manifestSha256: string, sources: string[]): Omit<EventTemplate, 'created_at'> {
  return { kind: KIND.want, content: '', tags: [['x', manifestSha256], ...sources.map((u) => ['r', u]), ['expiration', String(now() + 120)]] };
}

// ------------------------------------------------------------------ paid storage (backups)

export interface StorageOffer {
  host: string;
  name?: string;
  /** Base URL: /storage/info, /storage/<sha256>… */
  url: string;
  /** Price per GB per month, in `unit` (a host may charge a minimum per period). */
  pricePerGBMonth: number;
  unit: string;
  mint: string;
  /** Length of one paid period: the creator checks, then pays, once per period. */
  periodSec: number;
  maxBytes: number;
}

export function storageOfferEvent(o: Omit<StorageOffer, 'host'>, sk: string, extraTags: string[][] = []): NostrEvent {
  return sign(
    {
      kind: KIND.storageOffer,
      content: '',
      tags: [
        ['url', o.url],
        ['price', String(o.pricePerGBMonth), o.unit, 'GB-month'],
        ['mint', o.mint],
        ['period', String(o.periodSec)],
        ['max', String(o.maxBytes)],
        ...(o.name ? [['name', o.name]] : []),
        ...extraTags,
      ],
    },
    sk,
  );
}

export function parseStorageOffer(ev: NostrEvent): StorageOffer | undefined {
  if (ev.kind !== KIND.storageOffer) return undefined;
  const price = ev.tags.find((t) => t[0] === 'price');
  const o: StorageOffer = {
    host: ev.pubkey,
    name: tagValue(ev, 'name')?.slice(0, 40),
    url: tagValue(ev, 'url') ?? '',
    pricePerGBMonth: Number(price?.[1]),
    unit: price?.[2] ?? '',
    mint: tagValue(ev, 'mint') ?? '',
    periodSec: Number(tagValue(ev, 'period')),
    maxBytes: Number(tagValue(ev, 'max')),
  };
  if (!/^https?:\/\//.test(o.url) || !(o.pricePerGBMonth >= 0) || !(o.periodSec > 0) || !(o.maxBytes > 0)) return undefined;
  return o;
}

// ------------------------------------------------------------------ the storage market

export interface StorageRequest {
  id: string;
  /** Throwaway key: bids are addressed to it. */
  requester: string;
  pieces: number;
  pieceBytes: number;
  mint: string;
  unit: string;
  /** Most the buyer will pay; hosts above it need not answer. */
  maxPricePerGBMonth?: number;
  /** Bids after this (unix seconds) are ignored. */
  respondBy: number;
}

export function storageRequestEvent(r: Omit<StorageRequest, 'id' | 'requester'>, sk: string): NostrEvent {
  return sign(
    {
      kind: KIND.storageRequest,
      content: '',
      tags: [
        ['pieces', String(r.pieces), String(r.pieceBytes)],
        ['mint', r.mint],
        ['unit', r.unit],
        ...(r.maxPricePerGBMonth !== undefined ? [['max_price', String(r.maxPricePerGBMonth)]] : []),
        ['respond_by', String(r.respondBy)],
        ['expiration', String(r.respondBy + 60)],
      ],
    },
    sk,
  );
}

export function parseStorageRequest(ev: NostrEvent): StorageRequest | undefined {
  if (ev.kind !== KIND.storageRequest) return undefined;
  const pieces = ev.tags.find((t) => t[0] === 'pieces');
  const max = tagValue(ev, 'max_price');
  const r: StorageRequest = {
    id: ev.id,
    requester: ev.pubkey,
    pieces: Number(pieces?.[1]),
    pieceBytes: Number(pieces?.[2]),
    mint: tagValue(ev, 'mint') ?? '',
    unit: tagValue(ev, 'unit') ?? '',
    maxPricePerGBMonth: max === undefined ? undefined : Number(max),
    respondBy: Number(tagValue(ev, 'respond_by')),
  };
  if (!(r.pieces >= 1 && r.pieces <= 256) || !(r.pieceBytes > 0) || !r.mint || !r.unit || !(r.respondBy > 0)) return undefined;
  return r;
}

/** A host's quote: valid for one piece of up to `maxBytes`, until `validUntil`, uploaded with header X-PPK-Bid: <id>. */
export interface StorageBid extends StorageOffer {
  id: string;
  request: string;
  validUntil: number;
}

export function storageBidEvent(b: Omit<StorageBid, 'id' | 'host'>, requester: string, sk: string): NostrEvent {
  return sign(
    {
      kind: KIND.storageBid,
      content: '',
      tags: [
        ['e', b.request],
        ['p', requester],
        ['url', b.url],
        ['price', String(b.pricePerGBMonth), b.unit, 'GB-month'],
        ['mint', b.mint],
        ['period', String(b.periodSec)],
        ['max', String(b.maxBytes)],
        ['valid_until', String(b.validUntil)],
        ...(b.name ? [['name', b.name]] : []),
        ['expiration', String(b.validUntil)],
      ],
    },
    sk,
  );
}

export function parseStorageBid(ev: NostrEvent): StorageBid | undefined {
  if (ev.kind !== KIND.storageBid) return undefined;
  const offer = parseStorageOffer({ ...ev, kind: KIND.storageOffer });
  const request = tagValue(ev, 'e');
  const validUntil = Number(tagValue(ev, 'valid_until'));
  if (!offer || !request || !(validUntil > 0)) return undefined;
  return { ...offer, id: ev.id, request, validUntil };
}

export interface HostAttestation {
  attester: string;
  host: string;
  checks: number;
  failures: number;
  firstSeen: number;
  lastSeen: number;
}

export function hostAttestationEvent(a: Omit<HostAttestation, 'attester'>, sk: string): NostrEvent {
  return sign(
    {
      kind: KIND.hostAttestation,
      content: '',
      tags: [
        ['d', a.host],
        ['p', a.host],
        ['checks', String(a.checks), String(a.failures)],
        ['seen', String(a.firstSeen), String(a.lastSeen)],
      ],
    },
    sk,
  );
}

export function parseHostAttestation(ev: NostrEvent): HostAttestation | undefined {
  if (ev.kind !== KIND.hostAttestation) return undefined;
  const c = ev.tags.find((t) => t[0] === 'checks');
  const s = ev.tags.find((t) => t[0] === 'seen');
  const a: HostAttestation = { attester: ev.pubkey, host: tagValue(ev, 'd') ?? '', checks: Number(c?.[1]), failures: Number(c?.[2]), firstSeen: Number(s?.[1]), lastSeen: Number(s?.[2]) };
  if (!/^[0-9a-f]{64}$/.test(a.host) || !(a.checks >= 0) || !(a.failures >= 0 && a.failures <= a.checks)) return undefined;
  return a;
}

// ---- threshold key release (lib/release.ts)

/** The creator's signed release terms for a video. Trust them only from the author of the video event. */
export function keyReleaseEvent(t: ReleaseTerms, sk: string, extraTags: string[][] = []): NostrEvent {
  return sign({ kind: KIND.keyRelease, content: JSON.stringify(t), tags: [['d', t.contentId], ...t.agents.map((a) => ['r', a.url]), ...extraTags] }, sk);
}

export function parseKeyRelease(ev: NostrEvent): (ReleaseTerms & { author: string }) | undefined {
  if (ev.kind !== KIND.keyRelease) return undefined;
  try {
    const t = JSON.parse(ev.content) as ReleaseTerms;
    if (t.contentId !== tagValue(ev, 'd') || checkTerms(t)) return undefined;
    return { ...t, author: ev.pubkey };
  } catch {
    return undefined;
  }
}

