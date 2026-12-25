/**
 * "Download the whole search index" in ppk·tube (docs/DISTRIBUTED_SEARCH.md,
 * "In the app"): an opt-in setting, off by default. With the index of the
 * publisher the site names on this device, a search covers every video in it
 * and makes no request at all.
 *
 * What it asks, and when:
 * - `start` (each page load): nobody anything. An index held is opened.
 * - `turn(true)` and `look` (the viewer's clicks): the Nostr relays, for the
 *   publisher's signed index event and the search nodes' signed offers (the
 *   same read for everyone), then one node for the manifest (free, a few KB to
 *   MB), which says what the download would be. Then it stops, and offers it.
 * - `download` (the viewer's agreement to that size and price): the packs not
 *   held, in the manifest's order, each paid with a fresh token, each checked
 *   and stored before the next is paid. Never past the most agreed to.
 * - `search`: nobody anything.
 * Never by itself: no update is looked for unless the viewer asks, as that
 * would tell the Nostr relays and a node that a viewer with an index is here.
 *
 * Nothing here touches the page: storage, the engine (a Web Worker), the
 * wallet and the Nostr pool are passed in (full-search-ui.ts), so the tests
 * run it in Node.
 */
import type { Filter, NostrEvent } from '../../tube/nostr.ts';
import { DSearchClient, IntegrityError, formatBytes, fullOffer, parseNodeOffer, type NodeOffer, type PackStore, type SearchWallet } from '../../tube/dsearch/client.ts';
import { KIND_INDEX, KIND_SEARCH_NODE, latestCommitment, manifestBytes, parseIndexEvent, type IndexCommitment, type Manifest } from '../../tube/dsearch/index.ts';
import type { Hash } from '../../tube/dsearch/held.ts';
import type { SearchRoutes } from './search-routes.ts';

/**
 * Whose index: named by the site (config.json, `search`), and shown to the
 * viewer, whose turning the setting on is the choice to trust it. A publisher
 * decides what is in its index; it cannot say of a video what its signed
 * event does not (HeldIndex checks every result).
 */
export interface IndexSource {
  /** The Nostr key that signs it. */
  publisher: string;
  /** Its name among that key's indexes (the `d` tag). */
  index: string;
  /** The publisher's name, for the page. */
  by: string;
  /** The search nodes it pays, by key: only their offers are read. Without it, any node's offer is (and anyone can crowd the read with offers). */
  nodes?: string[];
}

/** The index held: its publisher's signed event, and the manifest that event names. */
export interface HeldRecord {
  event: NostrEvent;
  manifest: Uint8Array;
  /** The publisher's name when it was taken. */
  by: string;
}

/** Where the index is kept between visits (index-store.ts: IndexedDB). */
export interface IndexStore extends PackStore {
  /** False where the browser keeps nothing between visits. */
  readonly lasting: boolean;
  /** Read what is held (once; the rest works after it). */
  init(): Promise<void>;
  /** Read it again: another tab may have changed it. */
  refresh(): Promise<void>;
  record(): HeldRecord | undefined;
  /** Bytes of packs kept, of a whole index or of one not finished. */
  bytes(): number;
  /** The index is whole: this record in place of the last, and every pack not in `keep` gone, at once. */
  hold(r: HeldRecord, keep: Set<string>): Promise<void>;
  drop(shas: string[]): Promise<void>;
  clear(): Promise<void>;
  /** Bytes the browser says are left, if it says. */
  free(): Promise<number | undefined>;
}

export interface EngineHit {
  /** The video's signed event. */
  e: NostrEvent;
  /** The creator's name it was indexed under. */
  n: string;
  score: number;
}

/** What searches the index: a Web Worker (search-engine.ts). It reads the packs from the store itself, but for `extra`. */
export interface Engine {
  open(manifest: Uint8Array, sha: string, extra?: Map<string, Uint8Array>): Promise<{ docs: number } | { missing: string[] }>;
  search(q: string, limit: number): Promise<EngineHit[]>;
  close(): void;
}

export interface PayWallet extends SearchWallet {
  readonly balance: number;
  /** The mint's fee for one swap of a few proofs. */
  fee?(): number;
}

export interface FullSearchDeps {
  source?: IndexSource;
  /** The viewer's choice, kept in this browser (off by default). */
  setting: { on: boolean };
  query: (f: Filter[]) => Promise<{ events: NostrEvent[]; errors?: Map<string, string> }>;
  routes: SearchRoutes;
  /** The viewer's wallet at this mint, if there is one. */
  wallet: (mint: string, unit: string) => PayWallet | undefined;
  store: IndexStore;
  engine: Engine;
  hash?: Hash;
  /** Around a download: it pays, as a viewing does (viewing-activity.ts). */
  during?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** One tab at a time: undefined if another holds it. */
  lock?: <T>(fn: () => Promise<T>) => Promise<{ done: T } | undefined>;
  /** Something the page shows has changed. */
  changed?: () => void;
  log?: (m: string) => void;
}

/** What a download would be, before anything of it is fetched or paid. */
export interface Offer {
  /** "Download the search index (23 MB, up to 9 sat)". */
  label: string;
  bytes: number;
  packs: number;
  /** To the node asked first, for every pack; `dearest`, if only the dearest of the others answered. */
  price: number;
  dearest: number;
  /** The most that leaves the wallet, the mint's fees with it, before the viewer is asked again. */
  limit: number;
  unit: string;
  mint?: string;
  /** Videos in it, and when it was made (unix seconds). */
  docs: number;
  createdAt: number;
  /** Some of it is held already. */
  update: boolean;
  /** Whose, if not the publisher of the one held. */
  newPublisher?: boolean;
  /** False: this browser has no room to keep it (or keeps nothing): it would last for this visit only. */
  keeps: boolean;
  /** The node's address, for the page. */
  node: string;
}

/** A node's offers beyond the cheapest few are not used: the price agreed to covers any of these. */
const NODES = 3;
const swapFee = (w: PayWallet | undefined) => w?.fee?.() ?? 1;

export class FullSearch {
  message?: { text: string; bad?: boolean };
  offer?: Offer;
  busy?: 'looking' | 'downloading' | 'opening';
  progress?: { done: number; of: number; spent: number };

  private found?: { commitment: IndexCommitment; manifest: Manifest; client: DSearchClient; nodes: NodeOffer[] };
  private opened = false;
  /** Why searches do not use the index, where it is not opened. */
  private closed = '';
  private begun?: Promise<void>;
  private stopping = false;
  /** Packs paid for that this browser had no room to keep: for this page only. */
  private readonly loose = new Map<string, Uint8Array>();
  private looseRecord?: HeldRecord;
  /** Nodes caught in this visit, by address. */
  private readonly caught = new Map<string, string>();
  private budget = { left: 0, spent: 0, why: undefined as 'limit' | 'wallet' | undefined, error: '' };

  constructor(private readonly o: FullSearchDeps) {}

  get on() {
    return this.o.setting.on;
  }
  get source() {
    return this.o.source;
  }
  /** The nodes see the viewer's address (network privacy is off). */
  get exposed() {
    return this.o.routes.exposed;
  }
  /** The index searches use now. */
  get ready(): HeldRecord | undefined {
    return this.opened ? this.held : undefined;
  }
  /** Bytes kept on this device, and in this page only. */
  get kept() {
    return { bytes: this.o.store.bytes(), pageOnly: [...this.loose.values()].reduce((t, b) => t + b.length, 0) };
  }
  /** The site names another publisher than the one whose index is held. */
  get newPublisher(): boolean {
    return !!this.held && !!this.o.source && this.held.event.pubkey !== this.o.source.publisher;
  }
  private get held() {
    return this.looseRecord ?? this.o.store.record();
  }

  private say(text: string, bad = false) {
    this.message = { text, bad };
    this.o.log?.(text);
    this.o.changed?.();
  }
  private set(busy: FullSearch['busy']) {
    this.busy = busy;
    this.o.changed?.();
  }

  /** At page load: open what is held. Asks no one anything. */
  start(): Promise<void> {
    if (!this.on) return Promise.resolve();
    return (this.begun ??= this.openStored());
  }

  /** Read what this device keeps, without turning anything on (for the settings page). */
  async peek(): Promise<void> {
    await this.o.store.init().catch(() => undefined);
    this.o.changed?.();
  }

  private async openStored() {
    await this.o.store.init().catch((e: Error) => void (this.closed = `this browser's storage could not be read (${e.message})`));
    if (!this.held) return void (this.closed ||= 'it is not on this device yet');
    await this.open(this.held);
  }

  private async open(r: HeldRecord): Promise<boolean> {
    const was = this.busy;
    this.set('opening');
    try {
      const c = parseIndexEvent(r.event);
      if (!c) throw new Error('its signed event is not one');
      const got = await this.o.engine.open(r.manifest, c.manifestSha, this.loose);
      if ('missing' in got) {
        // (Dropped, so that a look offers them again.)
        await this.o.store.drop(got.missing).catch(() => undefined);
        throw new Error(`${got.missing.length} of its parts are missing or damaged: "Check for an update" offers just those again`);
      }
      this.opened = true;
      this.closed = '';
      return true;
    } catch (e) {
      this.opened = false;
      this.closed = `it could not be opened: ${(e as Error).message}`;
      this.say(`The downloaded index is not used now: ${this.closed}. Searches use the listings cached in this browser.`, true);
      return false;
    } finally {
      this.set(was);
    }
  }

  /** The viewer's choice. On: what is held is opened, else its size and price are asked. Off: nothing is asked, and what is held stays until it is deleted. */
  async turn(on: boolean): Promise<void> {
    this.o.setting.on = on;
    this.message = undefined;
    if (!on) {
      this.stop();
      this.o.engine.close();
      this.opened = false;
      this.offer = this.begun = undefined;
      return void this.o.changed?.();
    }
    await this.start();
    if (!this.opened) await this.look();
  }

  /** Ask for the publisher's newest index, its size and its price. Downloads and pays nothing. */
  async look(): Promise<void> {
    const s = this.o.source;
    if (!s) return this.say('This site names no publisher of a search index: there is none to download.', true);
    if (this.busy) return;
    await this.start();
    this.message = this.offer = this.found = undefined;
    this.set('looking');
    try {
      const authors = s.nodes?.length ? { authors: s.nodes } : {};
      const { events, errors } = await this.o.query([
        { kinds: [KIND_INDEX], authors: [s.publisher], '#d': [s.index], limit: 5 },
        { kinds: [KIND_SEARCH_NODE], ...authors, limit: 50 },
      ]);
      const held = this.held && parseIndexEvent(this.held.event);
      const c = latestCommitment(events, [s.publisher], s.index);
      if (!c) return this.say(`No index signed by ${s.by} was found on the selected relays${errors?.size ? ` (${[...errors.values()].join('; ')})` : ''}.`, true);
      if (held && held.publisher === c.publisher && held.createdAt > c.createdAt) return this.say('The relays have only an older index than the one on this device: yours is kept.');
      if (held && held.manifestSha === c.manifestSha && this.opened) return this.say('The index on this device is the newest one.');
      await this.price(s, c, events);
    } catch (e) {
      this.say(`Could not ask for the search index: ${(e as Error).message}`, true);
    } finally {
      this.set(undefined);
    }
  }

  private async price(s: IndexSource, c: IndexCommitment, events: NostrEvent[]) {
    const offers = new Map<string, NodeOffer>();
    for (const ev of [...events].sort((a, b) => a.created_at - b.created_at)) {
      const n = parseNodeOffer(ev);
      if (n && (!s.nodes?.length || s.nodes.includes(n.pubkey))) offers.set(n.pubkey, n);
    }
    const serving = [...offers.values()].filter((n) => n.serves.includes(c.manifestSha));
    if (!serving.length) return this.say(`No search node on the selected relays offers ${s.by}'s newest index now. Nothing was sent to any node.`, true);
    const honest = serving.filter((n) => !this.caught.has(n.url));
    if (!honest.length) return this.say(`Every search node offering this index was caught in this visit (${[...this.caught.values()].join('; ')}). None is asked again.`, true);
    const reach = this.o.routes.order(honest);
    if (!reach.length)
      return this.say(`No search node can be reached without showing it, or someone working with it, who asks: ${[...new Set(honest.map((n) => `${n.name}: ${this.o.routes.refusal(n)}`))].join('; ')}. Nothing was sent to any node.`, true);
    // One mint's nodes: what is agreed to is paid from one wallet.
    const payable = (n: NodeOffer) => n.prices.pack <= 0 || !!this.o.wallet(n.mint, n.unit);
    const first = reach.find(payable);
    if (!first) return this.say(`The search nodes offering this index take ecash of ${[...new Set(reach.map((n) => n.mint))].join(', ')}; this site's wallet has none there. Nothing was sent to any node.`, true);
    const wallet = first.prices.pack > 0 ? this.o.wallet(first.mint, first.unit) : undefined;
    const nodes = reach.filter((n) => n.mint === first.mint && n.unit === first.unit).slice(0, NODES);
    const client = new DSearchClient({
      commitment: c, nodes, mode: 'full', router: this.o.routes, hash: this.o.hash, log: this.o.log,
      wallet: { ...(wallet && { mintUrl: wallet.mintUrl, unit: wallet.unit }), pay: (n) => this.pay(first, n) },
    });
    let manifest: Manifest;
    try {
      manifest = await client.load();
    } catch (e) {
      this.note(client);
      return this.say(`The search index's list of parts could not be had: ${(e as Error).message}${this.lies()}. Try again later.`, true);
    }
    this.note(client);
    this.found = { commitment: c, manifest, client, nodes };
    await this.makeOffer();
  }

  /** What is left to fetch of the index found, and what it costs: from the manifest and the nodes' offers, asking no one. */
  private async makeOffer() {
    const f = this.found;
    this.offer = undefined;
    if (!f) return;
    const nodes = this.o.routes.order(f.nodes.filter((n) => !this.caught.has(n.url)));
    if (!nodes.length) return;
    const has = { has: (sha: string) => this.loose.has(sha) || this.o.store.has(sha) };
    const full = fullOffer(f.manifest, has);
    const packPrice = nodes[0]!.prices.pack;
    const dearest = Math.max(...nodes.map((n) => n.prices.pack));
    const wallet = dearest > 0 ? this.o.wallet(nodes[0]!.mint, nodes[0]!.unit) : undefined;
    // Each token: the swap that makes it, and the node's that takes it in, which the token carries.
    const fees = 2 * swapFee(wallet);
    const free = this.o.store.lasting ? await this.o.store.free().catch(() => undefined) : 0;
    const price = packPrice * full.packs;
    const unit = nodes[0]!.unit;
    const limit = dearest > 0 ? (dearest + fees) * full.packs : 0;
    this.offer = {
      // (The most that can be paid, the mint's fees with it: they can be more than the node's price.)
      label: full.packs ? full.label.replace(/\)$/, `, ${limit ? `up to ${limit} ${unit}` : 'free'})`) : 'Use the index: every part of it is here already',
      bytes: full.bytes,
      packs: full.packs,
      price,
      dearest: dearest * full.packs,
      limit,
      unit,
      ...(dearest > 0 && { mint: nodes[0]!.mint }),
      docs: f.manifest.docs,
      createdAt: f.commitment.createdAt,
      update: full.packs < f.manifest.packs.length,
      ...(this.held && this.held.event.pubkey !== f.commitment.publisher && { newPublisher: true }),
      keeps: !this.loose.size && this.o.store.lasting && (free === undefined || free >= full.bytes),
      node: nodes[0]!.url,
    };
    this.o.changed?.();
  }

  /** Pays a node for one pack, within what the viewer agreed to. */
  private async pay(node: NodeOffer, amount: number) {
    const b = this.budget;
    const w = this.o.wallet(node.mint, node.unit);
    if (!w) throw ((b.why = 'wallet'), new Error((b.error = 'no wallet at the node’s mint')));
    if (b.spent + amount + 2 * swapFee(w) > b.left) throw ((b.why = 'limit'), new Error('more than agreed'));
    let p: Awaited<ReturnType<PayWallet['pay']>>;
    try {
      p = await w.pay(amount);
    } catch (e) {
      b.why = 'wallet';
      b.error = (e as Error).message;
      throw e;
    }
    b.spent += p.cost;
    const back = <T>(r: T, n: number) => ((b.spent -= n), r);
    return {
      ...p,
      refund: async () => ((await p.refund()) ? back(true, p.cost) : false),
      ...(p.takeBack && { takeBack: () => p.takeBack!().then((r) => back(r, 'back' in r ? r.back : 0)) }),
    };
  }

  private note(client: DSearchClient) {
    for (const [url, why] of client.flagged) this.caught.set(url, why);
  }
  private lies() {
    return this.caught.size ? ` (caught, and not asked again: ${[...this.caught].map(([url, why]) => `${url}: ${why}`).join('; ')})` : '';
  }

  /**
   * The viewer agreed to `offer`: fetch what is missing, then open the index.
   * `visitOnly`: go on though this browser has no room to keep it.
   */
  async download(opts: { visitOnly?: boolean } = {}): Promise<void> {
    const f = this.found;
    const offer = this.offer;
    if (!f || !offer || this.busy) return;
    const wallet = offer.mint !== undefined ? this.o.wallet(offer.mint, offer.unit) : undefined;
    if (offer.limit > 0 && offer.packs && (!wallet || wallet.balance < offer.limit))
      return this.say(`It can cost up to ${offer.limit} ${offer.unit}, and your wallet has ${wallet?.balance ?? 0} at ${offer.mint}: top up first. Nothing was paid.`, true);
    this.stopping = false;
    this.message = undefined;
    this.progress = { done: 0, of: f.manifest.packs.length, spent: 0 };
    this.set('downloading');
    const work = () => this.fetch(f, offer, opts.visitOnly === true);
    try {
      const r = this.o.lock ? await this.o.lock(() => (this.o.during ?? ((fn) => fn()))(work)) : { done: await (this.o.during ?? ((fn) => fn()))(work) };
      if (!r) this.say('Another tab of this site is downloading the index. Nothing was paid here.', true);
    } catch (e) {
      this.say(`The download stopped: ${(e as Error).message}`, true);
    } finally {
      this.progress = undefined;
      this.set(undefined);
    }
  }

  private async fetch(f: NonNullable<FullSearch['found']>, offer: Offer, visitOnly: boolean): Promise<void> {
    const { store } = this.o;
    const b = (this.budget = { left: offer.limit, spent: 0, why: undefined, error: '' });
    // Another tab may have fetched it, or something newer, since it was offered here.
    await store.refresh();
    const kept = store.record() && parseIndexEvent(store.record()!.event);
    if (kept && kept.publisher === f.commitment.publisher && kept.createdAt > f.commitment.createdAt) {
      this.found = this.offer = undefined;
      if (await this.open(store.record()!)) this.say('Another tab has fetched a newer index: it is used here too. Nothing was paid.');
      return;
    }
    let noRoom = false;
    const packs: PackStore = {
      has: (sha) => this.loose.has(sha) || store.has(sha),
      get: (sha) => this.loose.get(sha) ?? store.get(sha),
      set: async (sha, bytes) => {
        try {
          if (visitOnly && this.loose.size) throw new Error('no room');
          await store.set(sha, bytes);
        } catch {
          // Paid for: kept in this page whatever happens.
          this.loose.set(sha, bytes);
          noRoom = true;
        }
      },
    };
    let error: Error | undefined;
    let stopped = false;
    try {
      stopped = !!(await f.client.fetchPacks(packs, {
        stop: () => this.stopping || (noRoom && !visitOnly),
        progress: (done, of) => {
          this.progress = { done, of, spent: b.spent };
          this.o.changed?.();
        },
      })).stopped;
    } catch (e) {
      error = e as Error;
    }
    this.note(f.client);
    const all = f.manifest.packs;
    const here = all.filter((p) => packs.has(p[0])).length;
    const spent = b.spent ? ` ${b.spent} ${offer.unit} paid.` : '';
    if (error instanceof IntegrityError) {
      this.found = this.offer = undefined;
      return this.say(`This index is not used: its publisher signed something that is not so (${error.message}).${spent}`, true);
    }
    if (error || stopped) {
      await this.makeOffer();
      const stay = `${here} of ${all.length} parts are here and stay: only the rest is left to fetch.${spent}`;
      if (b.why === 'limit') return this.say(`It would cost more than you agreed to, so it stopped to ask again${this.lies()}. ${stay}`, true);
      if (b.why === 'wallet') return this.say(`Your wallet could not pay (${b.error}). ${stay}`, true);
      if (error) return this.say(`No search node sent the next part${this.lies()}. ${stay} Check again later.`, true);
      if (this.stopping) return this.say(`Stopped. ${stay}`);
      return this.say(`This browser has no room to keep more of it, so it stopped before paying further. ${stay} What did not fit stays only while this page is open: go on for this visit only, or make room and try again.`, true);
    }
    // Whole: in place of the version before, which answered until now.
    const record: HeldRecord = { event: f.commitment.event, manifest: manifestBytes(f.manifest), by: this.o.source!.by };
    const before = { opened: this.opened };
    // (Turned off meanwhile: kept, not opened.)
    if (this.on && !(await this.open(record))) {
      // (What answered before, if anything did, is opened again.)
      const why = this.message;
      if (before.opened && this.held) await this.open(this.held);
      this.message = why;
      return this.makeOffer();
    }
    if (this.loose.size) this.looseRecord = record;
    else {
      try {
        await store.hold(record, new Set(all.map((p) => p[0])));
        this.looseRecord = undefined;
      } catch {
        this.looseRecord = record;
      }
    }
    this.found = this.offer = undefined;
    this.say(`Searches now cover ${f.manifest.docs.toLocaleString('en')} videos, on this device.${spent}${this.looseRecord ? ' There was no room to keep the index: it lasts for this visit only, until this page is closed or reloaded.' : ''}${this.lies()}`);
  }

  /** Stop the download once the part being fetched, already paid for, is in. */
  stop() {
    this.stopping = true;
  }

  /** Delete the index and every part of one from this device, and turn the setting off. */
  async remove(): Promise<void> {
    if (this.busy === 'downloading') return this.say('Stop the download first.', true);
    await this.turn(false);
    this.loose.clear();
    this.looseRecord = undefined;
    this.found = undefined;
    try {
      await this.o.store.init();
      await this.o.store.clear();
      this.say('The search index is deleted from this device.');
    } catch (e) {
      this.say(`The index could not be deleted: ${(e as Error).message}`, true);
    }
  }

  /**
   * Search the index held. Undefined: the setting is off. `why`: it is on, but
   * there is no index to search now, for the page to say as it falls back to
   * the listings cached here. Makes no request, whatever is asked.
   */
  async search(q: string, limit = 50): Promise<{ hits: EngineHit[]; from: HeldRecord } | { why: string } | undefined> {
    if (!this.on) return undefined;
    await this.start();
    if (!this.opened) return { why: this.message?.text ?? this.closed };
    try {
      return { hits: await this.o.engine.search(q, limit), from: this.held! };
    } catch (e) {
      // (Not opened again by itself: whatever stopped it would again. Turning the setting off and on does, or the next visit.)
      this.opened = false;
      this.closed = (e as Error).message;
      this.say(`The downloaded index is not used now: ${this.closed}. Searches use the listings cached in this browser.`, true);
      return { why: this.message!.text };
    }
  }
}

export { formatBytes };
