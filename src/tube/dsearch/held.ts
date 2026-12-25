/**
 * A whole index held on this device ('full', docs/DISTRIBUTED_SEARCH.md), and
 * searches over it. Nothing here makes a request: what is searched for stays
 * in this object. The app runs it in a Web Worker (src/web/tube/fullsearch-worker.ts),
 * DSearchClient in the thread it is in.
 *
 * Packs are checked against the signed manifest when the index is opened;
 * shards are cut from them (and checked again: they must be where the
 * manifest says) as searches need them, so opening costs one hash of the
 * packs and memory stays near their size.
 */
import { verifyEvent } from 'nostr-tools/pure';
import { parseVideo } from '../nostr.ts';
import {
  IndexView, IntegrityError, MANIFEST_V, TOKENIZER, candidates, decodeDoc, docBits, docsNeeded, fieldsOf, findEntry, manifestBytes, parseQuery, rank, sha256Hex, shardOf, slotEntry, splitRecords,
  type DocRecord, type Entry, type Manifest, type RankedHit, type ShardRef,
} from './index.ts';

/** Shards kept cut into records (a search uses a few: one per word and segment, and those of its results). */
const CUT = 512;

/** sha256 of bytes, in hex: `sha256Hex` here, or WebCrypto's (off the thread) where the app has it. */
export type Hash = (b: Uint8Array) => string | Promise<string>;

/** A manifest this code reads, of exactly the bytes the publisher's signed event names. */
export function readManifest(bytes: Uint8Array, sha: string): Manifest {
  if (sha256Hex(bytes) !== sha) throw new Error('the manifest is not the signed one');
  const m = JSON.parse(new TextDecoder().decode(bytes)) as Manifest;
  if (m.v !== MANIFEST_V || m.tokenizer !== TOKENIZER) throw new Error(`the index was built by another version (manifest v${String(m.v)}, tokenizer ${String(m.tokenizer)}; this one reads v${MANIFEST_V}, ${TOKENIZER})`);
  if (sha256Hex(manifestBytes(m)) !== sha) throw new Error('manifest does not round-trip');
  return m;
}

export class HeldIndex {
  private readonly view: IndexView;
  private readonly cut = new Map<string, Uint8Array[]>();
  /** Events whose signature was checked here already. */
  private readonly signed = new Set<string>();

  /** `packs`: in the manifest's order, each already checked against its sha256 (see `openHeld`). */
  constructor(
    readonly manifest: Manifest,
    private readonly packs: Uint8Array[],
  ) {
    this.view = new IndexView(manifest);
  }

  private shard(ref: ShardRef): Uint8Array[] {
    let recs = this.cut.get(ref[0]);
    if (recs) return recs;
    const b = this.packs[ref[4]]?.subarray(ref[5], ref[5] + ref[3]);
    if (!b || sha256Hex(b) !== ref[0]) throw new IntegrityError('publisher', 'a shard is not where the manifest says');
    recs = splitRecords(b);
    this.cut.set(ref[0], recs);
    if (this.cut.size > CUT) this.cut.delete(this.cut.keys().next().value!);
    return recs;
  }

  private entries(terms: string[]): Map<string, Entry | null> {
    const m = this.manifest;
    return new Map(terms.map((t) => [t, slotEntry(t, this.view, m.segments.map((g, k) => ({ k, entry: findEntry(this.shard(g.termShards[shardOf(t, g.termShards.length)]!), t) })))]));
  }

  private docs(nos: number[]): Map<number, DocRecord> {
    const out = new Map<number, DocRecord>();
    for (const no of nos) {
      const at = this.view.locate(no);
      const d = at && this.view.docRef(at.k, at.pos);
      const rec = d && this.shard(d.ref)[d.index];
      if (rec) out.set(no, decodeDoc(rec));
    }
    return out;
  }

  /**
   * The publisher's own honesty, for every document about to be shown: its
   * event is signed by its creator and is a video, and every looked-up word's
   * entry says exactly what the event (and the name it was indexed under)
   * says. A wrong entry here is the publisher's doing (nodes cannot change
   * entries), so the index is refused.
   */
  private check(docs: Map<number, DocRecord>, entries: Map<string, Entry | null>) {
    for (const [no, d] of docs) {
      // (By the whole event, not its id: an id says nothing until it is checked.)
      const key = JSON.stringify(d.e);
      if (!this.signed.has(key)) {
        if (!verifyEvent(d.e)) throw new IntegrityError('publisher', `document ${no} is not a validly signed event`);
        this.signed.add(key);
        if (this.signed.size > 4096) this.signed.delete(this.signed.values().next().value!);
      }
      const v = parseVideo(d.e);
      if (!v) throw new IntegrityError('publisher', `document ${no} is not a pay-per-key video`);
      const fields = fieldsOf(v, d.n);
      for (const [t, e] of entries) {
        const i = e ? e.docs.indexOf(no) : -1;
        const said = i >= 0 ? e!.bits[i]! : 0;
        const is = docBits(fields, t, this.manifest.minPrefix);
        if (said !== is) throw new IntegrityError('publisher', `the index says "${t}" is ${said ? '' : 'not '}in document ${no} (bits ${said}), the event says ${is}`);
      }
    }
  }

  search(query: string, limit = 20): RankedHit[] {
    const q = parseQuery(query);
    if (!q.terms.length) return [];
    const entries = this.entries(q.lookups);
    const cs = candidates(q.terms, entries);
    const docs = this.docs(docsNeeded(cs, limit, q.terms.length > 1));
    this.check(docs, entries);
    return rank(cs, docs, q.phrase, q.terms.length > 1, limit);
  }
}

/**
 * Open an index from its manifest and packs, `read` one at a time by sha256:
 * each checked against the manifest. Those missing, or not what they should
 * be, are named instead (to be fetched again).
 */
export async function openHeld(m: Manifest, read: (sha: string) => Uint8Array | undefined | Promise<Uint8Array | undefined>, hash: Hash = sha256Hex): Promise<{ index: HeldIndex } | { missing: string[] }> {
  const packs: Uint8Array[] = [];
  const missing: string[] = [];
  for (const [sha] of m.packs) {
    const b = await read(sha);
    if (b && (await hash(b)) === sha) packs.push(b);
    else missing.push(sha);
  }
  return missing.length ? { missing } : { index: new HeldIndex(m, packs) };
}
