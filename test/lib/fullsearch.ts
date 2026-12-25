/** Stand-ins for the browser's parts of the downloaded index (src/web/tube/full-search.ts): a store in memory, and an engine in this thread. */
import { openHeld, readManifest, type HeldIndex } from '../../src/tube/dsearch/held.ts';
import type { Engine, HeldRecord, IndexStore } from '../../src/web/tube/full-search.ts';

/** What outlives a page (IndexedDB's part). `roomFor`: how many bytes fit. */
export class TestStore implements IndexStore {
  lasting = true;
  packs = new Map<string, Uint8Array>();
  held?: HeldRecord;
  roomFor = Infinity;
  inits = 0;
  /** What this page has read of what is kept (another tab's packs show after a read). */
  private known = new Set<string>();
  async init() {
    this.inits++;
    await this.refresh();
  }
  async refresh() {
    this.known = new Set(this.packs.keys());
  }
  has(sha: string) {
    return this.known.has(sha);
  }
  async get(sha: string) {
    return this.packs.get(sha);
  }
  async set(sha: string, b: Uint8Array) {
    if (this.bytes() + b.length > this.roomFor) throw new DOMException('full', 'QuotaExceededError');
    this.packs.set(sha, b);
    this.known.add(sha);
  }
  record() {
    return this.held;
  }
  bytes() {
    return [...this.packs.values()].reduce((t, b) => t + b.length, 0);
  }
  async free() {
    return this.roomFor - this.bytes();
  }
  async hold(r: HeldRecord, keep: Set<string>) {
    this.held = r;
    for (const sha of [...this.packs.keys()]) if (!keep.has(sha)) this.packs.delete(sha);
    await this.refresh();
  }
  async drop(shas: string[]) {
    for (const s of shas) this.packs.delete(s);
    await this.refresh();
  }
  async clear() {
    this.packs.clear();
    this.known.clear();
    this.held = undefined;
  }
}

export class TestEngine implements Engine {
  index?: HeldIndex;
  broken = false;
  constructor(private readonly store: TestStore) {}
  async open(manifest: Uint8Array, sha: string, extra?: Map<string, Uint8Array>) {
    const r = await openHeld(readManifest(manifest, sha), (s) => extra?.get(s) ?? this.store.packs.get(s));
    if ('missing' in r) return r;
    this.index = r.index;
    return { docs: r.index.manifest.docs };
  }
  async search(q: string, limit: number) {
    if (this.broken) throw new Error('the search worker failed');
    return this.index!.search(q, limit).map((h) => ({ e: h.v.event, n: h.name, score: h.score }));
  }
  close() {
    this.index = undefined;
  }
}
