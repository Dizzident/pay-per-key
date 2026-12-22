/**
 * What a search node can work out from the shards a 'bucket' search fetched
 * (docs/DISTRIBUTED_SEARCH.md). Not used by the client: the tests and
 * scripts/bench-dsearch.ts run it to measure what that mode reveals.
 *
 * The node holds the index, so for every word it can compute which document
 * shards a one-word search for it would fetch. A search that fetched term
 * shard t and document shards D was for one of the words in t whose own
 * document shards are exactly D. Usually there is one.
 */
import { candidates, decodeEntry, docsNeeded, entryTerm, parseQuery, type Manifest } from './index.ts';

/** The document shards a one-word search for `word`, with this entry, fetches (sorted, joined). */
export function docShardSignature(m: Manifest, word: string, entry: ReturnType<typeof decodeEntry> | null, limit = 20): string {
  if (!entry) return '';
  const q = parseQuery(word);
  if (q.terms.length !== 1) return '';
  const cs = candidates(q.terms, new Map([[q.terms[0]!.t, entry]]));
  return [...new Set(docsNeeded(cs, limit, false).map((no) => Math.floor(no / m.docsPerShard)))].sort((a, b) => a - b).join(',');
}

/**
 * The words of term shard `records` (its records) that a one-word search
 * fetching exactly `docShards` could have been for.
 */
export function bucketCandidates(m: Manifest, records: Uint8Array[], docShards: number[], limit = 20): string[] {
  const seen = [...new Set(docShards)].sort((a, b) => a - b).join(',');
  const out: string[] = [];
  for (const r of records) {
    const term = entryTerm(r);
    if (docShardSignature(m, term, decodeEntry(r), limit) === seen) out.push(term);
  }
  return out;
}
