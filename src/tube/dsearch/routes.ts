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

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return url;
  }
};

/**
 * Are this relay and this node run by one operator, as far as the client can
 * tell? The same key; either naming the other's key as its family; or the
 * same host. An operator who hides that it runs both (two keys, two hosts,
 * no family) is not caught here: that is what spreading searches over many
 * operators is for (docs/DISTRIBUTED_SEARCH.md).
 */
export function sameOperator(r: RelayOffer, n: NodeOffer): boolean {
  return r.pubkey === n.pubkey || r.family.includes(n.pubkey) || familyOf(n).includes(r.pubkey) || hostOf(r.url) === hostOf(n.url);
}

/**
 * 'guard': one relay for the whole session (chosen at random), the node
 *   chosen per search among the other operators' nodes. The relay sees every
 *   search's address but no words; if it colludes, it is with the nodes it
 *   is paired with.
 * 'spread': both chosen per search (always two operators): each relay sees
 *   only its share of a viewer's searches.
 */
export type RoutePolicy = 'guard' | 'spread';

export interface RouterOptions {
  relays: RelayOffer[];
  policy?: RoutePolicy;
  random?: () => number;
  /** The fetch that sends requests through this relay (OHTTP). */
  fetchVia: (relay: RelayOffer) => typeof fetch;
}

/** What the client needs of a router: which nodes to ask, in what order, and how to reach each (undefined: not at all). */
export type Routes = Pick<Router, 'begin' | 'order' | 'fetchTo'>;

/** Chooses, per search, which nodes to ask and which relay to reach each through: never one operator's relay and node, never direct. */
export class Router {
  private guard?: RelayOffer;
  /** This search's relay for each node. */
  private chosen = new Map<string, RelayOffer | null>();
  private fetches = new Map<string, typeof fetch>();
  private readonly random: () => number;

  constructor(private readonly o: RouterOptions) {
    this.random = o.random ?? Math.random;
  }

  get policy(): RoutePolicy {
    return this.o.policy ?? 'guard';
  }

  /** A new search: in 'spread', new relays. */
  begin() {
    this.chosen.clear();
  }

  /** The nodes to try for this search, in a random order; only those with a relay of another operator. */
  order(nodes: NodeOffer[]): NodeOffer[] {
    const a = nodes.filter((n) => this.relayFor(n));
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(this.random() * (i + 1));
      [a[i], a[j]] = [a[j]!, a[i]!];
    }
    return a;
  }

  /** The relay this search reaches `node` through, or undefined: then the node is not asked at all. */
  relayFor(node: NodeOffer): RelayOffer | undefined {
    const had = this.chosen.get(node.url);
    if (had !== undefined) return had ?? undefined;
    let r: RelayOffer | undefined;
    if (this.policy === 'guard') {
      this.guard ??= this.o.relays[Math.floor(this.random() * this.o.relays.length)];
      r = this.guard && !sameOperator(this.guard, node) ? this.guard : undefined;
    } else {
      const ok = this.o.relays.filter((x) => !sameOperator(x, node));
      r = ok.length ? ok[Math.floor(this.random() * ok.length)] : undefined;
    }
    this.chosen.set(node.url, r ?? null);
    return r;
  }

  /** The fetch to reach `node` with in this search (through its relay), or undefined. */
  fetchTo(node: NodeOffer): typeof fetch | undefined {
    const r = this.relayFor(node);
    if (!r) return undefined;
    let f = this.fetches.get(r.url);
    if (!f) this.fetches.set(r.url, (f = this.o.fetchVia(r)));
    return f;
  }
}
