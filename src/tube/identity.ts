/**
 * A creator's identity over time (GAPS D5): which keys speak for it, and
 * where its money goes. Isomorphic: the app, the publisher and the tests use it.
 *
 * Two standards and one draft:
 *  - NIP-61 `kind:10019` (merged): the mints a creator accepts and the P2PK
 *    key ecash is locked to. NIP-61 says that key MUST NOT be the main Nostr
 *    key; ours is derived from it (creator-keys.ts), so one secret is enough.
 *  - NIP-06 (merged): the Nostr key itself from 12 BIP-39 words, so the one
 *    secret can be written down.
 *  - Key rotation: nothing is merged in nostr-protocol/nips as of 2026-12.
 *    We follow the open draft NIP-D8 "Key Rotation" (nostr-protocol/nips PR
 *    #2114): the identity key names a single-purpose `migration` key in a
 *    `kind:260` event (with a proof that the holder of the migration key
 *    agreed); if the identity key is lost or stolen, the migration key signs
 *    one `kind:261` naming the successor key (with the successor's proof)
 *    and, optionally, `as_of`, the time after which the old key's events are
 *    void. The identity pubkey stays the identifier (subscriptions, links);
 *    events by the successor carry an `=` tag naming it.
 *
 * What the draft leaves to a sequencer (NIP-03 OpenTimestamps) we do without:
 * "only the first kind:260 / kind:261 is valid" cannot be checked from
 * timestamps a thief can forge. So a second, different 260 for the same key,
 * or a second 261 from the same migration key, makes the chain CONTESTED: the
 * old key is still retired at the earliest `as_of`, but no successor is
 * followed automatically, unless this client pinned the migration key before
 * the conflict appeared (trust on first use). See docs/TUBE.md for the
 * trade-offs.
 */
import { MAX_NAME, noEndSlashes } from '../lib/end-slashes.ts';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '../lib/iso.ts';
import { KIND, sign, tagValue, tagValues, type Filter, type NostrEvent } from './nostr.ts';

export const IDENTITY_KIND = {
  /** NIP-D8 draft: an authorized key designates its migration key. */
  migrationKey: 260,
  /** NIP-D8 draft: a migration key designates the successor authorized key. */
  migrate: 261,
  /** NIP-61: mints accepted and the P2PK key to lock ecash to. */
  nutzapInfo: 10019,
} as const;

/** The longest a kind:260 or 261 may be, as JSON: sites carry them for anyone (site.ts), so they must stay small. */
export const MAX_KEY_EVENT = 8_192;
/** The most of one kind that a relay takes from one key. One is all it takes; a second, different one makes the chain contested, and a third adds nothing. */
export const MAX_KEY_EVENTS = 4;

/** NIP-D8 soft limit on keys followed per identity. */
const MAX_KEYS = 16;
const HEX64 = /^[0-9a-f]{64}$/;

/** NIP-D8 ownership proof: the child key signs the parent's 32-byte pubkey (deliberately not an event signature). */
export const ownershipProof = (parentPubkey: string, childSk: string) => bytesToHex(schnorr.sign(hexToBytes(parentPubkey), hexToBytes(childSk)));
export function checkOwnershipProof(proof: string | undefined, parentPubkey: string, childPubkey: string): boolean {
  try {
    return !!proof && /^[0-9a-f]{128}$/.test(proof) && schnorr.verify(hexToBytes(proof), hexToBytes(parentPubkey), hexToBytes(childPubkey));
  } catch {
    return false;
  }
}
const xonly = (skHex: string) => bytesToHex(schnorr.getPublicKey(hexToBytes(skHex)));

/** kind:260, signed by an authorized key (at first, the identity key): "my migration key is …". Needs the migration secret, for the proof. */
export function migrationKeyEvent(authorizedSk: string, migrationSk: string, relayHint = ''): NostrEvent {
  const authorized = xonly(authorizedSk);
  const migration = xonly(migrationSk);
  return sign({ kind: IDENTITY_KIND.migrationKey, content: '', tags: [['p', migration, relayHint], ['proof', ownershipProof(authorized, migrationSk)], ['alt', 'migration key designation (NIP-D8 draft)']] }, authorizedSk);
}

/**
 * kind:261, signed by the migration key: "the key I guard is replaced by …".
 * `asOf` retires the old key's events from that time (default: now); set it
 * back to when the key was stolen to void what the thief posted since.
 */
export function migrateEvent(migrationSk: string, successorSk: string, opts: { asOf?: number; message?: string; relayHint?: string } = {}): NostrEvent {
  const migration = xonly(migrationSk);
  const successor = xonly(successorSk);
  const ev = sign(
    {
      kind: IDENTITY_KIND.migrate,
      content: opts.message ?? '',
      tags: [['p', successor, opts.relayHint ?? ''], ['proof', ownershipProof(migration, successorSk)], ...(opts.asOf ? [['as_of', String(opts.asOf)]] : []), ['alt', 'key migration (NIP-D8 draft)']],
    },
    migrationSk,
  );
  // (Better none than one that sites refuse: there can be only one, a second makes the chain contested.)
  if (JSON.stringify(ev).length > MAX_KEY_EVENT) throw new Error('the message to go with the new key is too long: sites would not carry it');
  return ev;
}

/** Tags an event by a successor key carries, naming the identity it speaks for (NIP-D8 "on behalf of"). */
export const onBehalfOf = (identity: string, signerPubkey: string): string[][] => (identity && identity !== signerPubkey ? [['=', identity]] : []);

/** NIP-61 kind:10019: the mints a creator accepts ecash at, and the (non-identity) key to lock it to. */
export function nutzapInfoEvent(o: { mints: string[]; unit?: string; p2pkPubkey: string; relays?: string[]; identity?: string }, sk: string): NostrEvent {
  return sign(
    {
      kind: IDENTITY_KIND.nutzapInfo,
      content: '',
      tags: [...(o.relays ?? []).map((r) => ['relay', r]), ...o.mints.map((m) => ['mint', m, o.unit ?? 'sat']), ['pubkey', o.p2pkPubkey], ...onBehalfOf(o.identity ?? '', xonly(sk))],
    },
    sk,
  );
}

export function parseNutzapInfo(ev: NostrEvent): { mints: { url: string; units: string[] }[]; p2pkPubkey?: string; relays: string[] } | undefined {
  if (ev.kind !== IDENTITY_KIND.nutzapInfo) return undefined;
  const pk = tagValue(ev, 'pubkey');
  // NIP-61: senders prefix "02" to an x-only key; accept the key either way.
  const p2pkPubkey = pk && HEX64.test(pk) ? `02${pk}` : pk && /^0[23][0-9a-f]{64}$/.test(pk) ? pk : undefined;
  return {
    mints: ev.tags.filter((t) => t[0] === 'mint' && (t[1]?.length ?? 0) <= MAX_NAME && /^https?:\/\//.test(t[1] ?? '')).map((t) => ({ url: noEndSlashes(t[1]!), units: t.slice(2) })),
    p2pkPubkey,
    relays: tagValues(ev, 'relay'),
  };
}

// ---------------------------------------------------------------- chains

export interface ChainKey {
  pubkey: string;
  /** Events by this key are void from this time on (unix seconds); absent while it is current. */
  until?: number;
  /** Its designated migration key, if any. */
  migrationKey?: string;
}

export interface KeyChain {
  identity: string;
  /** Every key that has spoken for the identity, oldest first. */
  keys: ChainKey[];
  /** The key to follow now; undefined when the chain is contested at its end (follow nothing automatically). */
  current?: string;
  /** Why the chain could not be followed to its end, if it could not. */
  contested?: string;
  /** Migration keys used to resolve conflicts this time (to pin, trust on first use). */
  pinned: Record<string, string>;
}

const agreed = new WeakMap<NostrEvent, boolean>();
/** Has the key that a kind:260 or 261 names agreed to it? Checked once for each event: it takes a millisecond, and strangers may send thousands. */
export function hasProof(e: NostrEvent): boolean {
  let ok = agreed.get(e);
  if (ok === undefined) {
    const named = tagValue(e, 'p') ?? '';
    agreed.set(e, (ok = HEX64.test(named) && checkOwnershipProof(tagValue(e, 'proof'), e.pubkey, named)));
  }
  return ok;
}

/**
 * Key-chain events (kinds 260 and 261; others are passed over) by their
 * author, and the chains they make. A site's relay asks for a chain for each
 * announcement that claims to speak for someone, each time anyone reads: so a
 * chain is worked out once, until one of these events comes or goes.
 */
export class KeyEvents {
  private readonly held = new Map<string, NostrEvent[]>();
  private readonly chains = new Map<string, KeyChain>();
  constructor(events: Iterable<NostrEvent> = []) {
    for (const e of events) this.add(e);
  }
  of(kind: number, author: string): NostrEvent[] {
    return this.held.get(`${kind}:${author}`) ?? [];
  }
  add(e: NostrEvent) {
    if (e.kind !== IDENTITY_KIND.migrationKey && e.kind !== IDENTITY_KIND.migrate) return;
    this.held.set(`${e.kind}:${e.pubkey}`, [...this.of(e.kind, e.pubkey), e]);
    this.chains.clear();
  }
  remove(e: NostrEvent) {
    const left = this.of(e.kind, e.pubkey).filter((x) => x.id !== e.id);
    if (left.length === this.of(e.kind, e.pubkey).length) return;
    if (left.length) this.held.set(`${e.kind}:${e.pubkey}`, left);
    else this.held.delete(`${e.kind}:${e.pubkey}`);
    this.chains.clear();
  }
  chain(identity: string): KeyChain {
    let c = this.chains.get(identity);
    if (!c) {
      if (this.chains.size >= 10_000) this.chains.clear(); // (as many as strangers care to name)
      this.chains.set(identity, (c = resolveChain(identity, this)));
    }
    return c;
  }
}

const first = <T extends NostrEvent>(evs: T[]) => [...evs].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))[0];

/**
 * Walk an identity's key chain through the kind:260/261 events given (any
 * relay's; each signature and proof is checked here). `pins` maps an
 * authorized key to the migration key this client saw first, uncontested.
 */
export function resolveChain(identity: string, events: NostrEvent[] | KeyEvents, pins: Record<string, string> = {}): KeyChain {
  const held = events instanceof KeyEvents ? events : new KeyEvents(events);
  const keys: ChainKey[] = [];
  const pinned: Record<string, string> = {};
  let cur = identity;
  let contested: string | undefined;
  for (let i = 0; i < MAX_KEYS; i++) {
    const designations = held.of(IDENTITY_KIND.migrationKey, cur).filter(hasProof);
    const migKeys = [...new Set(designations.map((e) => tagValue(e, 'p')!))];
    if (!migKeys.length) {
      keys.push({ pubkey: cur });
      break;
    }
    let mig: string;
    const pin = pins[cur];
    // One migration key, and not a different one from the one this client saw first (a thief holding the
    // key could have the original deleted from relays).
    if (migKeys.length === 1 && (!pin || pin === migKeys[0])) mig = migKeys[0]!;
    else if (pin && migKeys.includes(pin)) mig = pin;
    else {
      // Two migration keys for one key: whoever made the second also holds the key. Retire it at the
      // earliest migration either one signed, follow neither.
      contested = migKeys.length > 1 ? `${migKeys.length} different migration keys were designated for ${cur.slice(0, 8)}…` : `the migration key of ${cur.slice(0, 8)}… is not the one this client saw first`;
      const migrations = migKeys.flatMap((k) => held.of(IDENTITY_KIND.migrate, k)).filter(hasProof);
      const earliest = migrations.map(asOf).sort((a, b) => a - b)[0];
      keys.push({ pubkey: cur, ...(earliest !== undefined && { until: earliest }) });
      return { identity, keys, current: undefined, contested, pinned };
    }
    pinned[cur] = mig;
    const migrations = held.of(IDENTITY_KIND.migrate, mig).filter(hasProof);
    const successors = [...new Set(migrations.map((e) => tagValue(e, 'p')!))];
    if (!successors.length) {
      keys.push({ pubkey: cur, migrationKey: mig });
      break;
    }
    const m = first(migrations)!;
    if (successors.length > 1) {
      contested = `the migration key of ${cur.slice(0, 8)}… named ${successors.length} different successors`;
      keys.push({ pubkey: cur, migrationKey: mig, until: Math.min(...migrations.map(asOf)) });
      return { identity, keys, current: undefined, contested, pinned };
    }
    keys.push({ pubkey: cur, migrationKey: mig, until: asOf(m) });
    const next = tagValue(m, 'p')!;
    if (keys.some((k) => k.pubkey === next)) break; // a loop: stop at the last good key
    cur = next;
  }
  const last = keys[keys.length - 1]!;
  return { identity, keys, current: last.until === undefined ? last.pubkey : undefined, contested: last.until === undefined ? contested : `chain longer than ${MAX_KEYS} keys`, pinned };
}

/** When the old key stops counting: `as_of` if given and not later than the migration itself, else the migration's time. */
function asOf(e: NostrEvent): number {
  const t = Number(tagValue(e, 'as_of'));
  return Number.isInteger(t) && t > 0 && t <= e.created_at ? t : e.created_at;
}

/** Is an event by `pubkey` at `createdAt` valid for this chain? */
export function validIn(chain: KeyChain, pubkey: string, createdAt: number): boolean {
  const k = chain.keys.find((x) => x.pubkey === pubkey);
  return !!k && (k.until === undefined || createdAt < k.until);
}

/** A video seen as its identity's: the identity's pubkey and address, for site rules (invites, blocks, per-video decisions). */
export function asIdentity<T extends { pubkey: string; address: string; d: string }>(v: T, identity: string): T {
  return identity === v.pubkey ? v : { ...v, pubkey: identity, address: `${KIND.video}:${identity}:${v.d}` };
}

/** Anything that can run Nostr queries (RelayPool). */
export interface Querier {
  query(filters: Filter[]): Promise<{ events: NostrEvent[] }>;
}

/** Key-value persistence for pins (localStorage in the browser). */
export interface PinStore {
  get(k: string): string | null;
  set(k: string, v: string): void;
}

/**
 * A client's view of creators' key chains. resolve() fetches the 260/261
 * events for a set of pubkeys; then identityOf() maps any key to the
 * identity it speaks for, expand() lists every key to query for an
 * identity, and accepts() drops events by a key after it was retired.
 */
export class IdentityBook {
  readonly chains = new Map<string, KeyChain>();
  private readonly byKey = new Map<string, string>();

  constructor(
    private readonly pins?: PinStore,
    /**
     * (Ignored, kept for callers.) Chains used to be trusted this long before
     * being fetched again; now every resolve asks, as below.
     */
    _ttlMs?: number,
  ) {}

  /**
   * Resolve the chains these pubkeys belong to. A key that is some identity's
   * successor is found by walking back (the kind:261 naming it, the kind:260
   * naming that migration key, …): the ownership proofs mean nobody can
   * name a key they do not hold. Every chain found is then checked forward
   * from its root, which is what counts.
   */
  async resolve(q: Querier, pubkeys: string[]): Promise<void> {
    // Every time, all of them: whether (and what) the relay is asked depends on the page alone, not on what
    // this device resolved lately, which would let a relay (or its OHTTP gateway) tie the page to earlier
    // ones (review-dec2 finding 15).
    const todo = [...new Set(pubkeys)].filter((p) => HEX64.test(p)).sort();
    if (!todo.length) return;
    const events = new Map<string, NostrEvent>();
    const fetch = async (filters: Filter[]) => {
      const evs = (await q.query(filters).catch(() => ({ events: [] as NostrEvent[] }))).events;
      evs.forEach((e) => events.set(e.id, e));
      return evs;
    };
    const keysIn = (evs: NostrEvent[], tag?: string) => [...new Set(evs.map((e) => (tag ? tagValue(e, tag) : e.pubkey)).filter((p): p is string => !!p && HEX64.test(p)))];
    const ofKind = (evs: NostrEvent[], kind: number) => evs.filter((e) => e.kind === kind);
    const seen = new Set(todo);
    // One round trip for the usual case (nobody here ever rotated): who named
    // these keys as successors, and which migration keys these keys named.
    const firstRound = await fetch([
      { kinds: [IDENTITY_KIND.migrate], '#p': todo },
      { kinds: [IDENTITY_KIND.migrationKey], authors: todo },
    ]);
    // Back: from the migrations naming our keys to the keys whose migration keys signed them, and so on.
    let backMigs = keysIn(ofKind(firstRound, IDENTITY_KIND.migrate).filter(hasProof));
    for (let step = 0; step < MAX_KEYS && backMigs.length; step++) {
      const parents = keysIn(await fetch([{ kinds: [IDENTITY_KIND.migrationKey], '#p': backMigs }])).filter((k) => !seen.has(k));
      if (!parents.length) break;
      parents.forEach((k) => seen.add(k));
      // With the parents' own designations (a second, conflicting one must be seen).
      const evs = await fetch([{ kinds: [IDENTITY_KIND.migrate], '#p': parents }, { kinds: [IDENTITY_KIND.migrationKey], authors: parents }]);
      backMigs = keysIn(ofKind(evs, IDENTITY_KIND.migrate).filter(hasProof));
    }
    // Forward: designations, then the migrations their migration keys signed, until no new key appears.
    let fwdMigs = keysIn([...events.values()].filter((e) => e.kind === IDENTITY_KIND.migrationKey), 'p');
    for (let step = 0; step < MAX_KEYS && fwdMigs.length; step++) {
      const next = keysIn(await fetch([{ kinds: [IDENTITY_KIND.migrate], authors: fwdMigs }]), 'p').filter((k) => !seen.has(k));
      if (!next.length) break;
      next.forEach((k) => seen.add(k));
      fwdMigs = keysIn(await fetch([{ kinds: [IDENTITY_KIND.migrationKey], authors: next }]), 'p');
    }
    const all = [...events.values()];
    // Roots: keys nobody validly named as a successor.
    const named = new Set(all.filter((e) => e.kind === IDENTITY_KIND.migrate && hasProof(e)).map((e) => tagValue(e, 'p')));
    const pins = Object.fromEntries([...seen].map((k) => [k, this.pins?.get(`pin:${k}`) ?? '']).filter(([, v]) => v));
    const held = new KeyEvents(all);
    const chains = [...seen].filter((k) => !named.has(k)).map((root) => resolveChain(root, held, pins));
    for (const p of todo) {
      // The chain that actually reaches this key; else the key is its own identity.
      const chain = chains.find((c) => c.keys.some((k) => k.pubkey === p)) ?? resolveChain(p, held, pins);
      this.chains.set(chain.identity, chain);
      for (const k of chain.keys) this.byKey.set(k.pubkey, chain.identity);
      // Trust on first use: remember migration keys seen uncontested.
      if (!chain.contested) for (const [k, m] of Object.entries(chain.pinned)) if (!this.pins?.get(`pin:${k}`)) this.pins?.set(`pin:${k}`, m);
    }
  }

  /** The identity a key speaks for (itself, unless a resolved chain says otherwise). */
  identityOf(pubkey: string): string {
    return this.byKey.get(pubkey) ?? pubkey;
  }

  chainOf(pubkey: string): KeyChain | undefined {
    return this.chains.get(this.identityOf(pubkey));
  }

  /** Every key to query for these identities (or keys). */
  expand(pubkeys: string[]): string[] {
    return [...new Set(pubkeys.flatMap((p) => this.chainOf(p)?.keys.map((k) => k.pubkey) ?? [p]))];
  }

  /** Is this event's author entitled to speak for its identity at the event's time? */
  accepts(ev: NostrEvent): boolean {
    const chain = this.chainOf(ev.pubkey);
    return !chain || validIn(chain, ev.pubkey, ev.created_at);
  }

  /** The key to follow for an identity now (undefined: contested). */
  current(pubkey: string): string | undefined {
    const chain = this.chainOf(pubkey);
    return chain ? chain.current : pubkey;
  }

  /** A line for the UI when an identity has moved or is contested. */
  note(pubkey: string): { ok: boolean; text: string } | undefined {
    const chain = this.chainOf(pubkey);
    if (!chain || chain.keys.length === 1 && !chain.keys[0]!.until) return undefined;
    if (chain.contested) return { ok: false, text: `Key dispute: ${chain.contested}. Nothing this identity posts after ${new Date((chain.keys.at(-1)!.until ?? 0) * 1000).toISOString().slice(0, 10)} is shown, and no successor key is followed.` };
    const moves = chain.keys.filter((k) => k.until !== undefined);
    return { ok: true, text: `This creator moved to a new key ${moves.length === 1 ? 'once' : `${moves.length} times`} (last on ${new Date(moves.at(-1)!.until! * 1000).toISOString().slice(0, 10)}), using a recovery key committed in advance; the new key is followed.` };
  }

  /**
   * Of videos (by address `kind:pubkey:d`) from one identity with the same
   * `d`, keep the one by the newest valid key: a creator who rotates
   * re-announces its videos under the successor key.
   */
  latestPerIdentity<T extends { event: NostrEvent; d: string }>(items: T[]): T[] {
    const best = new Map<string, T>();
    for (const it of items) {
      if (!this.accepts(it.event)) continue;
      const id = this.identityOf(it.event.pubkey);
      const k = `${id}:${it.d}`;
      const have = best.get(k);
      const rank = (x: T) => this.chainOf(x.event.pubkey)?.keys.findIndex((c) => c.pubkey === x.event.pubkey) ?? 0;
      if (!have || rank(it) > rank(have) || (rank(it) === rank(have) && it.event.created_at > have.event.created_at)) best.set(k, it);
    }
    return items.filter((it) => [...best.values()].includes(it));
  }

  /** Addresses under which one identity's video `d` may have been announced (one per key), e.g. to gather its comments. */
  addresses(pubkey: string, d: string, kind: number = KIND.video): string[] {
    return this.expand([pubkey]).map((k) => `${kind}:${k}:${d}`);
  }

  /** The same for what the watch page shows: a video, or a stream (kind 30311) in a video's shape. Its comments are under these. */
  addressesOf(v: { pubkey: string; d: string; event: { kind: number } }): string[] {
    return this.addresses(v.pubkey, v.d, v.event.kind);
  }
}
