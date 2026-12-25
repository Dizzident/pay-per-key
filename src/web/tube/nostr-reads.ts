/**
 * The pool the app reads and writes Nostr relays with (docs/TUBE.md,
 * "Network privacy"). With network privacy on, every relay is reached through
 * the OHTTP relay and a gateway beside it (tube/nostr-ohttp.ts), so no relay
 * sees the viewer's address; subscriptions poll, every NOSTR_POLL_MS, the same
 * for everyone. The rules are those of every other server:
 *   - 'require' (the default): a relay whose gateway key is not pinned (the
 *     site's config.json pins its relays' gateways) is not contacted at all;
 *   - 'prefer': it is reached through OHTTP with the key the OHTTP relay
 *     hands out (unauthenticated), padded to the one request size every
 *     Nostr gateway asks (NOSTR_REQUEST_BYTES, a constant: a key handed out
 *     comes without it); only a relay with no gateway at all is reached over
 *     WebSocket (it then sees the address);
 *   - 'off': every relay over WebSocket, as before.
 * Kept apart from network-privacy.ts so the wallet page does not load it.
 */
import { RelayPool } from '../../tube/nostr.ts';
import { NOSTR_REQUEST_BYTES, ObliviousRelayPool, relayHttpUrl, type ObliviousOptions } from '../../tube/nostr-ohttp.ts';
import type { NetworkPrivacy } from '../network-privacy.ts';
import { workerChecker } from './check-client.ts';

const originOf = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return '';
  }
};

export function relayPools(np: NetworkPrivacy, o: Pick<ObliviousOptions, 'pollMs' | 'hold' | 'onSent' | 'check'> = {}): (urls: string[]) => RelayPool {
  // (Started whatever the setting, so that the site, whose scripts these are, does not see it.)
  const check = o.check ?? workerChecker();
  const client = np.client;
  if (!client || np.mode === 'off') return (urls) => new RelayPool(urls);
  const mode = np.mode;
  return (urls) =>
    new ObliviousRelayPool(urls, {
      pollMs: o.pollMs,
      hold: o.hold,
      onSent: o.onSent,
      fetch: (url, init) => client.fetch(url, init),
      idle: () => client.idle(),
      check,
      route: async (relay) => {
        // As any other server: a pinned gateway key, checked against the OHTTP relay's shared cache (key consistency);
        // in Preferred mode, else the key the OHTTP relay hands out. Either way padded to the one request size
        // (review-dec2 finding 6: a key handed out says nothing of it, and the gateway refuses any other).
        const gateway = client.gatewayFor(originOf(relayHttpUrl(relay)));
        client.requestSize(gateway, NOSTR_REQUEST_BYTES);
        const keys = await client.keysFor(gateway);
        if ('clients' in keys) return keys.pinned ? { via: 'ohttp' } : { via: 'ohttp', reason: 'its gateway key from the OHTTP relay (unauthenticated: Preferred)' };
        return mode === 'prefer'
          ? { via: 'websocket', reason: `${keys.reason}: read over WebSocket, so it sees your address` }
          : { via: 'none', reason: `refused: ${keys.reason}, and a WebSocket would show your address` };
      },
      onRoute: (relay, r) => np.routes.set(originOf(relayHttpUrl(relay)), r.via === 'ohttp' ? { route: 'ohttp', reason: r.reason ? `Nostr relay, ${r.reason}` : 'Nostr relay' } : { route: 'direct', reason: `Nostr relay: ${r.reason}` }),
    });
}
