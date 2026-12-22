/**
 * Search on the viewer's device (GAPS D3). Titles, descriptions, tags and
 * creator names are public (GAPS D6), so the app can keep them and search
 * them locally: the query never leaves the browser. Sending a query to a
 * relay (NIP-50) tells that relay what the viewer is looking for, so it is
 * only done when the viewer chooses.
 *
 * The index keeps the video events themselves (so results render like any
 * other listing), newest first, up to `max`, and serialises to JSON for
 * localStorage.
 */
import { parseVideo, type NostrEvent, type VideoInfo } from './nostr.ts';

/** Lower case, accents removed, split on anything that is not a letter or digit. */
export function tokens(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

interface Doc {
  v: VideoInfo;
  title: string[];
  tags: string[];
  summary: string[];
  creator: string[];
  titleText: string;
}

export interface Hit {
  v: VideoInfo;
  score: number;
}

export interface StoredIndex {
  v: 1;
  /** When the index last had a complete listing of the relays' pay-per-key videos (ms), or 0. */
  completeAt: number;
  events: NostrEvent[];
  names: Record<string, string>;
}

export class LocalIndex {
  private docs = new Map<string, Doc>();
  private names = new Map<string, string>();
  /** When a complete listing was last added (ms): the index then covers what the relays carry. */
  completeAt = 0;

  constructor(private readonly max = 600) {}

  get size() {
    return this.docs.size;
  }

  /** Does the index cover the relays' listing, as of at most `maxAgeMs` ago? */
  covers(maxAgeMs: number, now = Date.now()) {
    return this.completeAt > 0 && now - this.completeAt <= maxAgeMs;
  }

  setName(pubkey: string, name: string) {
    if (!name) return;
    this.names.set(pubkey, name);
    for (const d of this.docs.values()) if (d.v.pubkey === pubkey) d.creator = tokens(name);
  }

  add(videos: VideoInfo[], opts: { complete?: boolean; now?: number } = {}) {
    for (const v of videos) {
      const old = this.docs.get(v.address);
      if (old && old.v.event.created_at >= v.event.created_at) continue;
      this.docs.set(v.address, {
        v,
        title: tokens(v.title),
        tags: v.hashtags.flatMap(tokens),
        summary: tokens(v.summary),
        creator: tokens(this.names.get(v.pubkey) ?? ''),
        titleText: tokens(v.title).join(' '),
      });
    }
    if (this.docs.size > this.max) {
      const keep = [...this.docs.values()].sort((a, b) => b.v.publishedAt - a.v.publishedAt).slice(0, this.max);
      this.docs = new Map(keep.map((d) => [d.v.address, d]));
    }
    if (opts.complete) this.completeAt = opts.now ?? Date.now();
  }

  /**
   * Every query word must match (a whole word, or the start of one) in the
   * title, tags, creator name or description. `#word` matches tags only.
   * Ranked by where the words matched (title > tag > creator > description),
   * then newest.
   */
  search(query: string, limit = 50): Hit[] {
    const raw = query.trim().split(/\s+/).filter(Boolean);
    const terms = raw.flatMap((w) => (w.startsWith('#') ? tokens(w.slice(1)).map((t) => ({ t, tagOnly: true })) : tokens(w).map((t) => ({ t, tagOnly: false }))));
    if (!terms.length) return [];
    const phrase = tokens(query.replace(/#/g, '')).join(' ');
    const hits: Hit[] = [];
    for (const d of this.docs.values()) {
      let score = 0;
      let all = true;
      for (const { t, tagOnly } of terms) {
        const fields: [string[], number][] = tagOnly
          ? [[d.tags, 3]]
          : [
              [d.title, 3],
              [d.tags, 2.5],
              [d.creator, 2],
              [d.summary, 1],
            ];
        let best = 0;
        for (const [words, w] of fields) {
          if (words.includes(t)) best = Math.max(best, w);
          else if (t.length >= 2 && words.some((x) => x.startsWith(t))) best = Math.max(best, w * 0.6);
        }
        if (!best) {
          all = false;
          break;
        }
        score += best;
      }
      if (!all) continue;
      if (terms.length > 1 && phrase && d.titleText.includes(phrase)) score += 2;
      hits.push({ v: d.v, score });
    }
    return hits.sort((a, b) => b.score - a.score || b.v.publishedAt - a.v.publishedAt).slice(0, limit);
  }

  toJSON(): StoredIndex {
    return {
      v: 1,
      completeAt: this.completeAt,
      events: [...this.docs.values()].map((d) => d.v.event),
      names: Object.fromEntries(this.names),
    };
  }

  static fromJSON(s: StoredIndex | undefined, max = 600): LocalIndex {
    const idx = new LocalIndex(max);
    if (!s || s.v !== 1) return idx;
    for (const [pk, n] of Object.entries(s.names ?? {})) idx.names.set(pk, n);
    idx.add((s.events ?? []).map((e) => parseVideo(e)).filter((v): v is VideoInfo => !!v));
    idx.completeAt = Number(s.completeAt) || 0;
    return idx;
  }
}
