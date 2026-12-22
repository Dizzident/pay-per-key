/**
 * Routes for distributed search (docs/DISTRIBUTED_SEARCH.md): which OHTTP
 * relay to reach which search node through. Search nodes can run relays for
 * each other (their offer names it: `["relay", <url>]`), so no separate relay
 * operator is needed.
 *
 * A relay sees the searcher's address; the node it forwards to reads the
 * request. One operator holding both ends joins them, so a route must never
 * use a relay and a node of the same operator.
 */
import type { NodeOffer } from './client.ts';

/** A relay: where it is, and who runs it (the key that signed the offer naming it, and the keys it declares as its own family). */
export interface RelayOffer {
  url: string;
  pubkey: string;
  family: string[];
}

/** The relay a node's signed offer says it runs, if any. */
export function relayOf(o: NodeOffer): RelayOffer | undefined {
  const url = o.event.tags.find((t) => t[0] === 'relay')?.[1];
  if (!url) return undefined;
  return { url, pubkey: o.pubkey, family: familyOf(o) };
}

/** The other keys an offer declares as run by the same operator (`["family", <pubkey>, …]`). */
export const familyOf = (o: { event: { tags: string[][] } }) => o.event.tags.filter((t) => t[0] === 'family').flatMap((t) => t.slice(1));

/** Are this relay and this node run by one operator, as far as the client can tell? */
export function sameOperator(r: RelayOffer, n: NodeOffer): boolean {
  return false;
}

/**
 * 'guard': one relay for the whole session, the node chosen per search.
 * 'spread': both chosen per search.
 */
export type RoutePolicy = 'guard' | 'spread';

export interface RouterOptions {
  relays: RelayOffer[];
  policy?: RoutePolicy;
  random?: () => number;
  /** The fetch that sends requests through this relay (OHTTP). */
  fetchVia: (relay: RelayOffer) => typeof fetch;
}

export class Router {
  private chosen = new Map<string, RelayOffer>();
  private fetches = new Map<string, typeof fetch>();

  constructor(private readonly o: RouterOptions) {}

  /** A new search. */
  begin() {
    this.chosen.clear();
  }

  /** The nodes to try for this search, in order; each has a relay (relayFor). */
  order(nodes: NodeOffer[]): NodeOffer[] {
    return nodes.filter((n) => this.relayFor(n));
  }

  /** The relay this search reaches `node` through. */
  relayFor(node: NodeOffer): RelayOffer | undefined {
    return this.o.relays[0];
  }

  /** The fetch to reach `node` with in this search. */
  fetchTo(node: NodeOffer): typeof fetch | undefined {
    const r = this.relayFor(node);
    if (!r) return undefined;
    let f = this.fetches.get(r.url);
    if (!f) this.fetches.set(r.url, (f = this.o.fetchVia(r)));
    return f;
  }
}
