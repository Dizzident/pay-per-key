/**
 * How the app reaches search nodes to download an index (full-search.ts;
 * docs/DISTRIBUTED_SEARCH.md, "In the app").
 *
 * - Network privacy on (Required, and Preferred too: this download can wait,
 *   so it never settles for less): only through the site's OHTTP relay,
 *   encrypted to a gateway key the node's own signed offer pins, and never to
 *   a node run by the relay's operator, as far as can be told (sameOperator).
 *   A node with no such route is not contacted at all.
 * - Off, by the viewer's choice: directly; the node sees the address, as every
 *   server then does.
 *
 * Each node has an OHTTP client of its own, holding only the keys its own
 * offer pins, so no one else's record can take a node out of use by pinning
 * another key for its address.
 */
import { OhttpClient, defaultGateway, pinScope, pinsFromTags, type OhttpMode } from '../../lib/ohttp.ts';
import type { NodeOffer } from '../../tube/dsearch/client.ts';
import { sameOperator, type RelayOffer, type Routes } from '../../tube/dsearch/routes.ts';

export interface SearchRoutesOptions {
  /** The viewer's setting. */
  mode: OhttpMode;
  /** The site's OHTTP relay, and whose it is, as far as the site says. */
  relay?: RelayOffer;
  /** The browser's own fetch: to the relay, or, with network privacy off, to the nodes. */
  direct: typeof fetch;
}

export class SearchRoutes implements Routes {
  private readonly fetches = new Map<string, typeof fetch>();
  /** Set once per page: among nodes of one price, which is asked first. */
  private readonly luck = new Map<string, number>();

  constructor(private readonly o: SearchRoutesOptions) {}

  /** Requests go straight to the nodes, which then see the viewer's address. */
  get direct(): typeof fetch {
    return this.o.direct;
  }
  get exposed(): boolean {
    return this.o.mode === 'off';
  }

  /** Why this node may not be asked, or undefined if it may. */
  refusal(n: NodeOffer): string | undefined {
    if (this.exposed) return undefined;
    if (!this.o.relay) return 'this site names no network-privacy relay to reach it through';
    if (sameOperator(this.o.relay, n)) return 'the network-privacy relay is run by the same operator (or at the same address), and would join your address to what you ask';
    if (!pins(n).length) return 'its offer pins no key to encrypt to';
    return undefined;
  }

  begin() {}

  /** Those that may be asked: cheapest first; one node serves a whole download, the others only if it fails. */
  order(nodes: NodeOffer[]): NodeOffer[] {
    const luck = (n: NodeOffer) => {
      if (!this.luck.has(n.pubkey)) this.luck.set(n.pubkey, Math.random());
      return this.luck.get(n.pubkey)!;
    };
    return nodes.filter((n) => !this.refusal(n)).sort((a, b) => a.prices.pack - b.prices.pack || luck(a) - luck(b));
  }

  fetchTo(n: NodeOffer): typeof fetch | undefined {
    if (this.refusal(n)) return undefined;
    if (this.exposed) return this.o.direct;
    let f = this.fetches.get(n.event.id);
    if (!f) {
      const c = new OhttpClient({ relay: this.o.relay!.url, fetch: this.o.direct, keys: { [defaultGateway(new URL(n.url).origin)]: pins(n) } });
      this.fetches.set(n.event.id, (f = (i, init) => c.fetch(i, init)));
    }
    return f;
  }
}

/** The gateway keys a node's own offer pins for its own address. */
const pins = (n: NodeOffer) => pinsFromTags(n.event.tags, pinScope(n.event)).get(new URL(n.url).origin) ?? [];
