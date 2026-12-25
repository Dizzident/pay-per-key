/**
 * A video's comments and their authors' profiles, as its page reads them
 * (app.ts loadComments).
 *
 * The profiles are asked for as soon as the comments' answer is in, from the
 * authors in it as they came, before any comment is checked (QueryOptions
 * onAuthors), as a first round's next page is: so the lookup leaves the same
 * time after the answer however many comments there are. Asked for after the
 * check, it left later the more comments there were (review-dec4
 * cross-check), and checking first protects nothing: a relay can as well send
 * validly signed comments from fresh keys. With no comments, a read of NOTHING
 * in its place, at that same time: a video with none sends the requests one
 * with some does. At most what one request holds (pageAuthors).
 *
 * The check still decides what is shown: only comments that check (and that
 * `accepts` takes), and only the profiles of their authors.
 */
import { KIND, type Filter, type NostrEvent, type RelayPool } from '../../tube/nostr.ts';
import { NOTHING, pageAuthors } from '../../tube/nostr-ohttp.ts';

export interface CommentsRead {
  /** The comments read that check and are accepted (not those already shown). */
  comments: NostrEvent[];
  /** Some were left out (through OHTTP an answer is one size): older ones need `until`. */
  more: boolean;
  /** Profiles (and server lists) of the authors of these comments and of those already shown, none other. */
  profiles: NostrEvent[];
}

/** The filter for comments older than those shown; with none shown (the first read timed out, say), the newest again. */
export const olderThan = (filter: Filter, shown: NostrEvent[]): Filter => (shown.length ? { ...filter, until: Math.min(...shown.map((e) => e.created_at)) } : filter);

/** One read of comments (`shown`: those already on the page, when reading older ones), and their authors' profiles. */
export async function readComments(pool: Pick<RelayPool, 'query'>, filter: Filter, accepts: (ev: NostrEvent) => boolean, shown: NostrEvent[] = []): Promise<CommentsRead> {
  let lookup: Promise<NostrEvent[]> = Promise.resolve([]);
  const res = await pool.query([filter], undefined, { onAuthors: (authors) => (lookup = profilesOf(pool, [...shown.map((e) => e.pubkey), ...authors])) });
  const comments = res.events.filter((e) => accepts(e) && !shown.some((x) => x.id === e.id));
  const authors = new Set([...shown, ...comments].map((e) => e.pubkey));
  return { comments, more: !!res.more, profiles: (await lookup).filter((e) => authors.has(e.pubkey)) };
}

function profilesOf(pool: Pick<RelayPool, 'query'>, pubkeys: string[]): Promise<NostrEvent[]> {
  const authors = pageAuthors(pubkeys);
  return pool.query(authors.length ? [{ kinds: [KIND.profile, KIND.blossomServers], authors }] : [NOTHING]).then(
    (r) => r.events,
    () => [],
  );
}
