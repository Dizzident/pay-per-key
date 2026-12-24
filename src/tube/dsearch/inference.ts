/**
 * What a search node can work out from the shards a 'bucket' search fetched
 * (docs/DISTRIBUTED_SEARCH.md). The mode is no longer offered: this is the
 * measurement that dropped it, kept as the record. The tests and
 * scripts/bench-dsearch.ts run it.
 *
 * A 'bucket' search fetched, from a node, the term shard of each of its
 * words, then the document shards holding its results (`bucketFetches`).
 * Measured on indexes of one segment (a fresh build), as the mode was.
 *
 * The node holds the index, so for every word it can compute which document
 * shards a one-word search for it would fetch. A search that fetched term
 * shard t and document shards D was for one of the words in t whose own
 * document shards are exactly D. Usually there is one.
 */
import { candidates, decodeEntry, docsNeeded, entryTerm, parseQuery, shardOf, type Entry, type Manifest } from './index.ts';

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

/**
 * The shards a 'bucket' search for `query` fetched when the mode existed:
 * the term shard of each word, then the document shards of the documents
 * needed to rank its top `limit`, each list in number order. `termShard(n)`
 * gives term shard n's records.
 */
export function bucketFetches(m: Manifest, termShard: (n: number) => Uint8Array[], query: string, limit = 20): { term: number[]; doc: number[] } {
  const q = parseQuery(query);
  if (m.segments.length !== 1) throw new Error('measured on an index of one segment');
  const S = m.segments[0]!.termShards.length;
  const term = [...new Set(q.lookups.map((t) => shardOf(t, S)))].sort((a, b) => a - b);
  const entries = new Map<string, Entry | null>();
  for (const t of q.lookups) {
    const rec = termShard(shardOf(t, S)).find((r) => entryTerm(r) === t);
    entries.set(t, rec ? decodeEntry(rec) : null);
  }
  const nos = docsNeeded(candidates(q.terms, entries), limit, q.terms.length > 1);
  return { term, doc: [...new Set(nos.map((no) => Math.floor(no / m.docsPerShard)))].sort((a, b) => a - b) };
}
