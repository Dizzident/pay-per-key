/**
 * Publishes a search index (docs/DISTRIBUTED_SEARCH.md, "In the app"): what a
 * site runs so that its viewers can download one index of everything it
 * carries (src/web/tube/full-search.ts).
 *
 * Each round: read every listing, name and deletion its Nostr relays hold;
 * leave out what the site's rules refuse; append what changed to its last
 * version (packs already published stay as they are, so viewers fetch only
 * what is new); have its search nodes store and serve it, paid by channel
 * (IndexFunder); and only then sign the new version and announce it.
 *
 * A relay that does not answer in full skips the round: its listings would
 * look deleted, and every viewer would pay for the correction.
 */
import { mkdir, readFile, rename, rm, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChannelPayer } from '../../lib/channel-payer.ts';
import { KIND, parseProfile, parseVideo, type Filter, type NostrEvent, type RelayPool, type VideoInfo, publishWorked } from '../nostr.ts';
import { IndexFunder } from './funder.ts';
import { buildIndex, indexEvent, liveDocs, manifestBytes, parseIndexEvent, sha256Hex, type BuildOptions, type BuiltIndex, type Manifest } from './index.ts';

export interface PublisherOptions {
  /** Its last version is kept here: without it, the next is a whole new index, which viewers would fetch whole. */
  dir: string;
  nostrSk: string;
  /** The index's name (the `d` tag). */
  index: string;
  /** The relays read and announced on, one pool each (each is read to its own end). */
  relays: RelayPool[];
  /** Does the site carry this video? (site.ts judgeVideo) */
  judge?: (v: VideoInfo) => boolean;
  /** The search nodes that store and serve it, by address. */
  nodes: string[];
  payer: ChannelPayer;
  build?: Pick<BuildOptions, 'packBytes' | 'termShardBytes' | 'docsPerShard' | 'mergeFactor'>;
  /** A round this often (default: only when `round` is called). */
  everyMs?: number;
  /** The nodes' payment period: checked and paid once in each. */
  payEveryMs?: number;
  log?: (m: string) => void;
}

/** Most events a relay gives for one filter. */
const PAGE = 500;
const AUTHORS = 200;

/** Everything one relay holds for a filter, page by page. Throws if it does not answer in full. */
async function readAll(pool: RelayPool, filter: Filter): Promise<NostrEvent[]> {
  const all = new Map<string, NostrEvent>();
  for (let until: number | undefined; ; ) {
    const { events, errors } = await pool.query([{ ...filter, limit: PAGE, ...(until !== undefined && { until }) }], 10_000);
    for (const [url, why] of errors) throw new Error(`${url}: ${why}`);
    const had = all.size;
    for (const e of events) all.set(e.id, e);
    if (!events.length || all.size === had) return [...all.values()];
    // (Again from the oldest second itself: others of that second may have been cut off.)
    until = Math.min(...events.map((e) => e.created_at));
  }
}

export async function startIndexPublisher(o: PublisherOptions) {
  const log = o.log ?? (() => {});
  const packsDir = join(o.dir, 'packs');
  const stateFile = join(o.dir, 'index.json');
  await mkdir(packsDir, { recursive: true });
  let current = await load();
  let funder: IndexFunder | undefined;

  async function load(): Promise<{ index: BuiltIndex; event: NostrEvent } | undefined> {
    try {
      const { manifest, event } = JSON.parse(await readFile(stateFile, 'utf8')) as { manifest: Manifest; event: NostrEvent };
      const manifestSha = sha256Hex(manifestBytes(manifest));
      if (parseIndexEvent(event)?.manifestSha !== manifestSha) throw new Error('its event names another manifest');
      const packs: Uint8Array[] = [];
      for (const [sha] of manifest.packs) {
        const b = new Uint8Array(await readFile(join(packsDir, sha)));
        if (sha256Hex(b) !== sha) throw new Error(`pack ${sha} is damaged`);
        packs.push(b);
      }
      const cut = (r: Manifest['segments'][number]['termShards'][number]) => packs[r[4]]!.subarray(r[5], r[5] + r[3]);
      return { event, index: { manifest, manifestSha, packs, segments: manifest.segments.map((g) => ({ termShards: g.termShards.map(cut), docShards: g.docShards.map(cut) })) } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`the last version could not be read (${(e as Error).message}): the next is a whole new index`);
      return undefined;
    }
  }
  async function save(index: BuiltIndex, event: NostrEvent) {
    for (const [i, [sha]] of index.manifest.packs.entries()) await writeFile(join(packsDir, sha), index.packs[i]!);
    await writeFile(`${stateFile}.new`, JSON.stringify({ manifest: index.manifest, event }));
    await rename(`${stateFile}.new`, stateFile);
    const keep = new Set(index.manifest.packs.map((p) => p[0]));
    for (const f of await readdir(packsDir)) if (!keep.has(f)) await rm(join(packsDir, f));
  }

  /** The videos to index, and their creators' names. */
  async function gather(): Promise<{ videos: VideoInfo[]; names: Map<string, string> }> {
    const read = async (f: Filter) => (await Promise.all(o.relays.map((r) => readAll(r, f)))).flat();
    const newest = new Map<string, VideoInfo>();
    for (const e of await read({ kinds: [KIND.video], '#t': ['pay-per-key'] })) {
      const v = parseVideo(e);
      const old = v && newest.get(v.address);
      if (v && (!old || old.event.created_at < e.created_at || (old.event.created_at === e.created_at && e.id < old.event.id))) newest.set(v.address, v);
    }
    const authors = [...new Set([...newest.values()].map((v) => v.pubkey))].sort();
    const profiles = new Map<string, NostrEvent>();
    for (let i = 0; i < authors.length; i += AUTHORS)
      for (const e of await read({ kinds: [KIND.profile, KIND.deletion], authors: authors.slice(i, i + AUTHORS) })) {
        if (e.kind === KIND.profile) {
          const old = profiles.get(e.pubkey);
          if (!old || old.created_at < e.created_at || (old.created_at === e.created_at && e.id < old.id)) profiles.set(e.pubkey, e);
          continue;
        }
        // NIP-09: its author's own, named by id, or by address up to the deletion's date.
        for (const [k, x] of e.tags) {
          const v = k === 'a' ? newest.get(x ?? '') : k === 'e' ? [...newest.values()].find((y) => y.event.id === x) : undefined;
          if (v && v.pubkey === e.pubkey && (k === 'e' || v.event.created_at <= e.created_at)) newest.delete(v.address);
        }
      }
    return {
      videos: [...newest.values()].filter((v) => !o.judge || o.judge(v)),
      names: new Map([...profiles].map(([pk, e]) => [pk, parseProfile(e)?.name ?? ''])),
    };
  }

  const same = (videos: VideoInfo[], names: Map<string, string>) => {
    if (!current) return !videos.length;
    const have = liveDocs(current.index);
    return have.size === videos.length && videos.every((v) => ((h) => h && h.d.e.id === v.event.id && h.d.n === (names.get(v.pubkey) ?? ''))(have.get(v.address)));
  };

  /** Have the nodes store and serve it; how many do. */
  async function place(index: BuiltIndex, event: NostrEvent): Promise<number> {
    const f = new IndexFunder({ payer: o.payer, index, event, log });
    let n = 0;
    for (const node of o.nodes) {
      try {
        await f.place(node);
        n++;
      } catch (e) {
        log(`${node} does not serve the index: ${(e as Error).message}`);
      }
    }
    if (n) funder = f;
    return n;
  }
  const announce = async (event: NostrEvent) => {
    let taken = 0;
    for (const r of o.relays) for (const [url, a] of await publishWorked(r, event, o.nostrSk)) a.ok ? taken++ : log(`${url} did not take the index event: ${a.message}`);
    return taken;
  };

  async function once(): Promise<'published' | 'unchanged' | 'skipped'> {
    let got: Awaited<ReturnType<typeof gather>>;
    try {
      got = await gather();
    } catch (e) {
      log(`round skipped, a relay did not answer in full: ${(e as Error).message}`);
      return 'skipped';
    }
    if (same(got.videos, got.names)) return 'unchanged';
    // Newer than the last, even within one second: readers take the newest by date.
    const at = Math.max(Math.floor(Date.now() / 1000), (current?.event.created_at ?? 0) + 1);
    const index = buildIndex(got.videos, got.names, { ...o.build, createdAt: at, ...(current && { previous: current.index }) });
    const event = indexEvent(o.index, index.manifest, o.nostrSk, at);
    if (!(await place(index, event))) return 'skipped';
    await save(index, event);
    current = { index, event };
    await announce(event);
    log(`index of ${index.manifest.docs} videos announced (${index.packs.length} parts, ${index.packs.reduce((t, p) => t + p.length, 0)} bytes)`);
    return 'published';
  }
  // One thing at a time: rounds and payments use one wallet and one version.
  let last: Promise<unknown> = Promise.resolve();
  const queue = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = last.then(fn);
    last = p.catch((e: Error) => log(`failed: ${e.message}`));
    return p;
  };
  const pay = () => queue(async () => void (await funder?.check()));
  if (current) await place(current.index, current.event).then((n) => (n ? announce(current!.event) : 0)); // (the nodes, or a relay, may have been emptied since)
  const timers = [
    ...(o.everyMs ? [setInterval(() => void queue(once).catch(() => undefined), o.everyMs)] : []),
    ...(o.payEveryMs ? [setInterval(() => void pay().catch(() => undefined), o.payEveryMs)] : []),
  ];
  for (const t of timers) t.unref();

  return {
    get current() {
      return current;
    },
    /** Read the relays now, and publish a new version if something changed. */
    round: () => queue(once),
    /** Check that the nodes still hold it, and pay those that do for a period. */
    pay,
    async close() {
      timers.forEach(clearInterval);
      await last;
    },
  };
}
