/**
 * Discovery without surveillance (GAPS D3): recommendations computed on the
 * viewer's device from signals that never leave it.
 *
 * Two halves, kept apart on purpose:
 *
 *  - gatherCandidates() decides what to ask relays for. It takes no viewer
 *    state at all: every viewer sends the same requests (every pay-per-key
 *    video, every video curation list, every seeding offer, then the videos
 *    those public lists name). A relay learns that someone opened the
 *    recommendations, when, and from which address; not what they watched,
 *    follow or like.
 *  - recommend() ranks what came back, using local signals only: the
 *    creators the viewer subscribes to, the curator lists they follow, what
 *    this browser watched (if they keep a history), and the tags of those.
 *    Popularity comes from public signals only: how many seeders sell a video
 *    (they pay to host it) and how many curators list it. No view counts are
 *    collected or sent anywhere.
 */
import { creditedPow } from '../lib/pow.ts';
import { KIND, POW, PPK_TAG, parseSeedOffer, parseVideo, type Filter, type NostrEvent, type VideoInfo } from './nostr.ts';
import { latestLists, type CuratedList } from './curation.ts';
import { IdentityBook, type PinStore } from './identity.ts';

/** Anything that can run Nostr queries (RelayPool, or a recorder in tests). */
export interface Querier {
  query(filters: Filter[]): Promise<{ events: NostrEvent[]; seenOn?: Map<string, string[]> }>;
}

/** How many of each kind to ask for. The same for everyone (it is part of what a relay sees). */
export const BROAD_LIMIT = 500;

/** The first round of requests: fixed, the same for every viewer. */
export function broadFilters(limit = BROAD_LIMIT): Filter[] {
  return [
    { kinds: [KIND.video], '#t': [PPK_TAG], limit },
    { kinds: [KIND.videoCuration], limit },
    { kinds: [KIND.seedOffer], limit },
  ];
}

export interface Candidates {
  /** As their creators' identities stand now (retired keys' later events dropped, GAPS D5). */
  videos: VideoInfo[];
  /** Event id -> relays that returned it. */
  seenOn: Map<string, string[]>;
  /** Profiles and server lists (kinds 0 and 10063) of every candidate's creator. */
  profiles: NostrEvent[];
  identityOf: (pubkey: string) => string;
  lists: CuratedList[];
  /** Live seeding offers: manifest sha256 -> distinct sellers. */
  seeders: Map<string, number>;
  /** False when a relay may hold more videos than it returned (the limit was reached). */
  complete: boolean;
}

/**
 * Fetch what recommendations (and the local search index) are made from.
 * Deliberately takes nothing about the viewer: what it asks depends only on
 * what relays hold. Creators' key chains are resolved afresh (not from this
 * session's cache, whose gaps would show which creators were looked at
 * recently), and profiles are fetched for every candidate's creator, not
 * only the ones not yet loaded. `pins` (the viewer's trust-on-first-use
 * pins) change only local decisions, never a request.
 */
export async function gatherCandidates(q: Querier, o: { limit?: number; now?: number; pins?: PinStore } = {}): Promise<Candidates> {
  const limit = o.limit ?? BROAD_LIMIT;
  const now = o.now ?? Math.floor(Date.now() / 1000);
  const seenOn = new Map<string, string[]>();
  const ask = async (filters: Filter[]) => {
    const r = await q.query(filters);
    for (const [id, relays] of r.seenOn ?? []) seenOn.set(id, [...new Set([...(seenOn.get(id) ?? []), ...relays])]);
    return r.events;
  };
  const first = await ask(broadFilters(limit));
  const videoEvents = first.filter((e) => e.kind === KIND.video);
  const lists = latestLists(first.filter((e) => e.kind === KIND.videoCuration));
  // Second round: videos that public lists name but the first round missed.
  // Built from every list (not the ones this viewer follows), so it is the
  // same for everyone too.
  const have = new Set(videoEvents.map((e) => `${KIND.video}:${e.pubkey}:${e.tags.find((t) => t[0] === 'd')?.[1] ?? ''}`));
  const haveIds = new Set(videoEvents.map((e) => e.id));
  const missing = [...new Set(lists.flatMap((l) => l.videos))].filter((a) => !have.has(a)).sort();
  const missingIds = [...new Set(lists.flatMap((l) => l.eventIds))].filter((id) => !haveIds.has(id)).sort();
  const second: Filter[] = [];
  if (missing.length) {
    const authors = [...new Set(missing.map((a) => a.split(':')[1]!))].sort().slice(0, limit);
    const ds = [...new Set(missing.map((a) => a.split(':').slice(2).join(':')))].sort().slice(0, limit);
    second.push({ kinds: [KIND.video], authors, '#d': ds, limit });
  }
  if (missingIds.length) second.push({ kinds: [KIND.video], ids: missingIds.slice(0, limit) });
  if (second.length) videoEvents.push(...(await ask(second)).filter((e) => e.kind === KIND.video));

  const byAddress = new Map<string, VideoInfo>();
  for (const ev of videoEvents) {
    const v = parseVideo(ev);
    if (!v) continue;
    const old = byAddress.get(v.address);
    if (!old || old.event.created_at < v.event.created_at) byAddress.set(v.address, v);
  }
  // Key chains (GAPS D5) and profiles, for every candidate creator, in a fixed order.
  const authors = [...new Set([...byAddress.values()].map((v) => v.pubkey))].sort();
  const book = new IdentityBook(o.pins, 0);
  if (authors.length) await book.resolve(q, authors);
  const kept = book.latestPerIdentity([...byAddress.values()].filter((v) => book.accepts(v.event)));
  // Curators' names too: every list's author, so this stays the same for every viewer.
  const named = [...new Set([...authors, ...lists.map((l) => l.curator)])].sort().slice(0, limit);
  const profiles = named.length ? await ask([{ kinds: [KIND.profile, KIND.blossomServers], authors: named }]) : [];
  const sellers = new Map<string, Set<string>>();
  for (const ev of first) {
    if (ev.kind !== KIND.seedOffer) continue;
    const o = parseSeedOffer(ev, now);
    if (o) sellers.set(o.manifestSha256, (sellers.get(o.manifestSha256) ?? new Set()).add(o.seller));
  }
  return {
    videos: kept,
    seenOn,
    profiles,
    identityOf: (p) => book.identityOf(p),
    lists,
    seeders: new Map([...sellers].map(([k, s]) => [k, s.size])),
    complete: first.filter((e) => e.kind === KIND.video).length < limit,
  };
}

/** One watched video, as this browser remembers it (history.ts). */
export interface Watched {
  address: string;
  author: string;
  tags: string[];
  /** Unix seconds. */
  at: number;
}

/** What the viewer has told this device, and nothing else. */
export interface Signals {
  /** Creators subscribed to (identity pubkeys). */
  subs: Set<string>;
  /** Curator lists followed, by list address (`30005:<curator>:<d>`). */
  lists: Set<string>;
  /** What this browser watched; empty if the viewer keeps no history. */
  history: Watched[];
  /** Maps a creator's key to its identity (key rotation, GAPS D5). Default: itself. */
  identityOf?: (pubkey: string) => string;
}

export interface Popularity {
  /** Seeders currently selling its bytes: they pay to host it, so it is costly to fake. */
  seeders: number;
  /** Distinct curators listing it, counting only lists with proof of work. */
  lists: number;
}

/** Bits of proof of work a list needs to count towards a video's popularity (lists are free to post, GAPS D2). */
export const LIST_POW = POW[KIND.videoCuration] ?? 0;

/** Public popularity of every video address: from seeders and curators, never from viewers. */
export function popularity(c: Pick<Candidates, 'videos' | 'lists' | 'seeders'>): Map<string, Popularity> {
  const out = new Map<string, Popularity>();
  const curators = new Map<string, Set<string>>();
  for (const l of c.lists) {
    if (creditedPow(l.event) < LIST_POW) continue;
    for (const a of l.videos) curators.set(a, (curators.get(a) ?? new Set()).add(l.curator));
  }
  for (const v of c.videos)
    out.set(v.address, {
      seeders: c.seeders.get(v.manifestSha256) ?? 0,
      lists: curators.get(v.address)?.size ?? 0,
    });
  return out;
}

export interface Recommendation {
  v: VideoInfo;
  score: number;
  reasons: string[];
  /** The followed list it came through, if any (for crediting the curator). */
  via?: CuratedList;
  popularity: Popularity;
}

const DAY = 86_400;
const HALF_LIFE_DAYS = 30;

/**
 * How much the viewer likes each tag, from 0 to 1: tags of videos watched
 * here (fading with a 30-day half-life), and, more weakly, of subscribed
 * creators' videos and of followed lists' videos.
 */
export function tagAffinity(videos: VideoInfo[], lists: CuratedList[], s: Signals, now: number): Map<string, number> {
  const id = s.identityOf ?? ((p: string) => p);
  const raw = new Map<string, number>();
  const add = (tags: string[], w: number) => {
    for (const t of new Set(tags.map((x) => x.toLowerCase()))) if (t !== PPK_TAG) raw.set(t, (raw.get(t) ?? 0) + w);
  };
  for (const h of s.history) add(h.tags, 0.5 ** (Math.max(0, now - h.at) / DAY / HALF_LIFE_DAYS));
  const followed = new Set(lists.filter((l) => s.lists.has(l.address)).flatMap((l) => l.videos));
  for (const v of videos) {
    if (s.subs.has(id(v.pubkey))) add(v.hashtags, 0.3);
    if (followed.has(v.address)) add(v.hashtags, 0.3);
  }
  const max = Math.max(0, ...raw.values());
  return new Map([...raw].map(([t, w]) => [t, max ? w / max : 0]));
}

/**
 * Rank candidates for this viewer, on this device. Videos already watched
 * here are left out. With no signals at all it falls back to public
 * popularity and freshness: the same page for everyone.
 */
export function recommend(c: Candidates, s: Signals, now = Math.floor(Date.now() / 1000), max = 24): Recommendation[] {
  const id = s.identityOf ?? ((p: string) => p);
  const watched = new Set(s.history.map((h) => h.address));
  const affinity = tagAffinity(c.videos, c.lists, s, now);
  const pop = popularity(c);
  const followedLists = c.lists.filter((l) => s.lists.has(l.address));
  const out: Recommendation[] = [];
  for (const v of c.videos) {
    if (watched.has(v.address)) continue;
    const reasons: string[] = [];
    let score = 0;
    if (s.subs.has(id(v.pubkey))) {
      score += 3;
      reasons.push('from a creator you subscribe to');
    }
    const inLists = followedLists.filter((l) => l.videos.includes(v.address));
    if (inLists.length) {
      score += 1.5 * Math.min(2, inLists.length);
      reasons.push(`in ${inLists.map((l) => `“${l.title}”`).join(' and ')}, a list you follow`);
    }
    const tagScores = v.hashtags
      .map((t) => [t, affinity.get(t.toLowerCase()) ?? 0] as const)
      .filter(([, w]) => w > 0)
      .sort((a, b) => b[1] - a[1]);
    if (tagScores.length) {
      score += 2 * tagScores[0]![1] + 0.5 * (tagScores[1]?.[1] ?? 0);
      if (tagScores[0]![1] >= 0.25)
        reasons.push(
          `#${tagScores
            .slice(0, 2)
            .map(([t]) => t)
            .join(', #')}, which you watch`,
        );
    }
    const p = pop.get(v.address) ?? { seeders: 0, lists: 0 };
    score += 0.6 * Math.log2(1 + p.seeders) + 0.3 * Math.log2(1 + Math.min(8, p.lists));
    if (p.seeders) reasons.push(`${p.seeders} seeder${p.seeders === 1 ? '' : 's'} selling it`);
    if (p.lists) reasons.push(`in ${p.lists} curator list${p.lists === 1 ? '' : 's'}`);
    score += Math.exp(-Math.max(0, now - v.publishedAt) / DAY / 14);
    out.push({ v, score, reasons, via: inLists[0], popularity: p });
  }
  // Ties broken by address, so the same inputs always give the same page.
  return out.sort((a, b) => b.score - a.score || a.v.address.localeCompare(b.v.address)).slice(0, max);
}
