/**
 * The pool the app reads and writes Nostr relays with (docs/TUBE.md,
 * "Network privacy"). With network privacy on, every relay is reached through
 * the OHTTP relay and a gateway beside it (tube/nostr-ohttp.ts), so no relay
 * sees the viewer's address; subscriptions poll, every NOSTR_POLL_MS, the same
 * for everyone. The rules are those of every other server:
 *   - 'require' (the default): a relay whose gateway key is not pinned (the
 *     site's config.json pins its relays' gateways) is not contacted at all;
 *   - 'prefer': it is reached with the key the OHTTP relay hands out, or, with
 *     no gateway at all, over WebSocket (it then sees the address);
 *   - 'off': every relay over WebSocket, as before.
 * Kept apart from network-privacy.ts so the wallet page does not load it.
 */
import { RelayPool } from '../../tube/nostr.ts';
import { ObliviousRelayPool, relayHttpUrl } from '../../tube/nostr-ohttp.ts';
import type { NetworkPrivacy } from '../network-privacy.ts';

const originOf = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return '';
  }
};

export function relayPools(np: NetworkPrivacy, o: { pollMs?: number } = {}): (urls: string[]) => RelayPool {
  const client = np.client;
  if (!client || np.mode === 'off') return (urls) => new RelayPool(urls);
  const mode = np.mode;
  return (urls) =>
    new ObliviousRelayPool(urls, {
      pollMs: o.pollMs,
      fetch: (url, init) => client.fetch(url, init),
      route: async (relay) => {
        // As any other server: a pinned gateway key, checked against the OHTTP relay's shared cache (key consistency).
        const keys = await client.keysFor(client.gatewayFor(originOf(relayHttpUrl(relay))));
        if ('clients' in keys) return { via: 'ohttp' };
        return mode === 'prefer'
          ? { via: 'websocket', reason: `${keys.reason}: read over WebSocket, so it sees your address` }
          : { via: 'none', reason: `refused: ${keys.reason}, and a WebSocket would show your address` };
      },
      onRoute: (relay, r) => np.routes.set(originOf(relayHttpUrl(relay)), r.via === 'ohttp' ? { route: 'ohttp', reason: 'Nostr relay' } : { route: 'direct', reason: `Nostr relay: ${r.reason}` }),
    });
}
