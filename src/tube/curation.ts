/**
 * Curators: anyone can publish a named list of videos, and viewers choose
 * whose lists to follow (GAPS D3).
 *
 * A list is a NIP-51 "video curation set" (kind 30005): addressable per list
 * (`d`), with `title`, `description` and `image` tags, and one `a` tag per
 * video (its NIP-33 address `34235:<pubkey>:<d>`, so a list survives the
 * creator editing the video). NIP-51 names `e` tags for kind 21 videos; ours
 * are addressable (NIP-71 kind 34235), so `a` is the fitting reference, and
 * `e` tags are read too.
 *
 * pay-per-key adds one optional tag, `["commission", "<percent>"]`: what the
 * curator asks of a paid viewing that came through the list. The creator's
 * per-video terms cap it, and the creator's key server enforces that.
 */
import { KIND, PPK_TAG, sign, tagValue, type NostrEvent, type VideoInfo } from './nostr.ts';
import type { EventTemplate } from 'nostr-tools/pure';

export interface CuratedList {
  /** The curator's pubkey (the list's author). */
  curator: string;
  d: string;
  /** NIP-33 address of the list itself: `30005:<curator>:<d>`. */
  address: string;
  title: string;
  description: string;
  image?: string;
  /** Video addresses (`34235:<pubkey>:<d>`), in the curator's order. */
  videos: string[];
  /** Video event ids from `e` tags (NIP-51's form for kind 21 videos). */
  eventIds: string[];
  /** Percent the curator asks of a viewing that came through this list (0: none). */
  commission: number;
  createdAt: number;
  event: NostrEvent;
}

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_ITEMS = 500;

/** Is this a pay-per-key video address (`34235:<hex pubkey>:<d>`)? */
export function isVideoAddress(a: string): boolean {
  const [kind, pk, ...d] = a.split(':');
  return kind === String(KIND.video) && HEX64.test(pk ?? '') && d.join(':').length > 0;
}

export interface ListSpec {
  d: string;
  title: string;
  description?: string;
  image?: string;
  videos: string[];
  commission?: number;
}

/** The unsigned list, for mining proof of work before signing (lists count towards popularity only with it). */
export function curationTemplate(list: ListSpec): Omit<EventTemplate, 'created_at'> {
  const videos = [...new Set(list.videos.filter(isVideoAddress))].slice(0, MAX_ITEMS);
  return {
    kind: KIND.videoCuration,
    content: '',
    tags: [
      ['d', list.d],
      ['title', list.title],
      ...(list.description ? [['description', list.description]] : []),
      ...(list.image ? [['image', list.image]] : []),
      // Marks lists of pay-per-key videos, so a client can ask for them by tag.
      ['t', PPK_TAG],
      ...(list.commission && list.commission > 0 ? [['commission', String(Math.min(100, Math.round(list.commission)))]] : []),
      ...videos.map((a) => ['a', a]),
    ],
  };
}

export const curationEvent = (list: ListSpec, sk: string): NostrEvent => sign(curationTemplate(list), sk);

/**
 * The commission a curator can take on a viewing that came through its list:
 * what the list asks, capped by the creator's per-video terms (which may name
 * the only referrers allowed). The creator's key server enforces the same.
 */
export function curatorCommission(list: CuratedList, v: Pick<VideoInfo, 'address' | 'commission'>): { percent: number; why: string } {
  if (!list.videos.includes(v.address)) return { percent: 0, why: 'the video is not on this list' };
  if (list.commission <= 0) return { percent: 0, why: 'the curator asks no commission' };
  if (v.commission.max <= 0)
    return {
      percent: 0,
      why: 'the creator allows no commission on this video',
    };
  if (v.commission.sites.length && !v.commission.sites.includes(list.curator)) return { percent: 0, why: 'the creator allows commission only for others' };
  const percent = Math.min(list.commission, v.commission.max);
  return {
    percent,
    why: `the curator asks ${list.commission}%, the creator allows up to ${v.commission.max}%`,
  };
}

/** Parse a NIP-51 video curation set; undefined if it is not one or names no video. */
export function parseCuration(ev: NostrEvent): CuratedList | undefined {
  if (ev.kind !== KIND.videoCuration) return undefined;
  const d = tagValue(ev, 'd');
  if (d === undefined) return undefined;
  const videos: string[] = [];
  const eventIds: string[] = [];
  for (const t of ev.tags) {
    if (videos.length + eventIds.length >= MAX_ITEMS) break;
    if (t[0] === 'a' && t[1] && isVideoAddress(t[1]) && !videos.includes(t[1])) videos.push(t[1]);
    else if (t[0] === 'e' && t[1] && HEX64.test(t[1]) && !eventIds.includes(t[1])) eventIds.push(t[1]);
  }
  if (!videos.length && !eventIds.length) return undefined;
  const commission = Number(tagValue(ev, 'commission') ?? 0);
  return {
    curator: ev.pubkey,
    d,
    address: `${KIND.videoCuration}:${ev.pubkey}:${d}`,
    title: (tagValue(ev, 'title') ?? tagValue(ev, 'name') ?? '').slice(0, 200) || 'Untitled list',
    description: (tagValue(ev, 'description') ?? '').slice(0, 1000),
    image: tagValue(ev, 'image'),
    videos,
    eventIds,
    commission: Number.isFinite(commission) && commission > 0 ? Math.min(100, commission) : 0,
    createdAt: ev.created_at,
    event: ev,
  };
}

/** Newest version of each list (by address), from any mix of events. */
export function latestLists(events: NostrEvent[]): CuratedList[] {
  const byAddress = new Map<string, CuratedList>();
  for (const ev of events) {
    const l = parseCuration(ev);
    if (!l) continue;
    const old = byAddress.get(l.address);
    if (!old || old.createdAt < l.createdAt) byAddress.set(l.address, l);
  }
  return [...byAddress.values()];
}
