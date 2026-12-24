/**
 * What the page says about a post (a comment, a curator's list) while it
 * waits, and after (review-dec4 finding 2).
 *
 * Through OHTTP a post never has a request of its own: it goes on its
 * relay's next poll slot (nostr-ohttp.ts), up to NOSTR_POLL_MS per relay
 * away. If the viewer leaves the page first (another page of the app, or the
 * tab closes), it is not sent: sent on the next page's poll, the relay's
 * gateway would see the poster's key beside that page's reads. So the page
 * says it is waiting, asks before the tab closes meanwhile, and if it was
 * not sent says so and keeps the draft, offered again on its own page only
 * (never from another, where sending it would tie the two).
 */
import { NOSTR_POLL_MS, notSent } from '../../tube/nostr-ohttp.ts';

type Answers = Map<string, { ok: boolean; message: string }>;

/** While a post waits for its relays' polls. */
export const waitingText = (relays: number) =>
  `Waiting for this page's next request to ${relays === 1 ? 'the relay' : `each of ${relays} relays`} (within ${Math.round((Math.max(1, relays) * NOSTR_POLL_MS) / 1000)} s): stay on this page, or it is not sent.`;

/** The answer per relay, and whether any relay took it (else the draft is kept). */
export function postOutcome(res: Answers, relayName: (url: string) => string): { sent: boolean; text: string } {
  const sent = [...res.values()].some((r) => r.ok);
  const text = [...res]
    .map(([u, r]) => `${relayName(u)}: ${r.ok ? (r.message.startsWith('held') ? r.message : 'saved') : notSent(r.message) ? 'not sent (you left the page before its next request to this relay)' : `refused (${r.message})`}`)
    .join(' · ');
  return { sent, text };
}

/** The tab asks before closing while `p` is pending (a post waiting for its poll is lost if it closes). */
export function askBeforeClosing<T>(p: Promise<T>): Promise<T> {
  if (typeof addEventListener !== 'function') return p;
  const ask = (e: Event) => e.preventDefault();
  addEventListener('beforeunload', ask);
  return p.finally(() => removeEventListener('beforeunload', ask));
}

/** Drafts not sent, by the page they belong to (in memory only: gone with the tab). */
export class Drafts<T> {
  private readonly kept = new Map<string, T>();
  get(page: string): T | undefined {
    return this.kept.get(page);
  }
  keep(page: string, draft: T) {
    this.kept.set(page, draft);
  }
  drop(page: string) {
    this.kept.delete(page);
  }
}

/** Where a draft not sent is offered again (its own page). */
export const KEPT_TEXT = 'Not sent: kept here, on this page only, to send again.';
