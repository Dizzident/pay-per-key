/**
 * Leftover channels (docs/CHANNELS.md, "Leftover channels"): a viewing cut
 * short gives what is left in its channels to their receivers (the creator's
 * key server, a seeder) as the page goes, instead of taking it back later.
 * Taking it back would tell the key server and the mint that the viewer of
 * that video is back; giving it away sends nothing after the viewing, and
 * the viewer forgets the channel, so nothing is left to link.
 *
 * What it costs: at most CHANNEL_SEGMENTS keys' worth per viewing cut short
 * (session.ts), the unused part of its last channel.
 *
 * A page that is going cannot wait for anything (an OHTTP encapsulation, a
 * signature check), so each channel's give-away is made ready while the
 * video plays (`arm`, after each payment): the close request, signed for the
 * channel's whole capacity, already encapsulated for the OHTTP relay. At
 * pagehide (`fire`) it is sent in one synchronous call, with keepalive and
 * no credentials, and the channel is forgotten. Its answer is lost with the
 * page; the key server closes the channel at its full capacity, as any close.
 */
import type { Prepared } from '../lib/ohttp.ts';
import type { KeySession } from './session.ts';

/** Make a request ready to send later in one synchronous call (undefined: it cannot be sent, e.g. OHTTP is required and the server has no gateway). */
export type Prepare = (url: string, init: RequestInit) => Promise<Prepared | undefined>;

/** Without OHTTP (the site names no relay, or the viewer turned it off): the request as it is, sent with keepalive and no credentials. */
export const directPrepare: Prepare = async (url, init) => ({
  send: () => void fetch(url, { ...init, keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' }).then((r) => void r.body?.cancel(), () => undefined),
});

export class GiveAway {
  private readonly ready = new Map<string, Prepared>();
  private arming: Promise<void> = Promise.resolve();

  constructor(
    private readonly session: KeySession,
    private readonly prepare: Prepare,
  ) {}

  /** Make the give-away of this viewing's channels ready (those opened since the last call; nothing to do otherwise). */
  arm(): Promise<void> {
    const run = async () => {
      for (const c of this.session.viewingChannels()) {
        if (this.ready.has(c.channelId)) continue;
        const p = await this.prepare(...c.payer.giveAwayRequest(c.channelId)).catch(() => undefined);
        if (p) this.ready.set(c.channelId, p);
      }
    };
    return (this.arming = this.arming.then(run, run));
  }

  /**
   * The page is going (pagehide, freeze): give every open channel of this
   * viewing away and forget it. Synchronous. A channel opened a moment ago,
   * whose give-away is not ready yet, stays (for "Close all", which links).
   * Returns how many were given.
   */
  fire(): number {
    let n = 0;
    for (const c of this.session.viewingChannels()) {
      const p = this.ready.get(c.channelId);
      if (!p) continue;
      c.payer.forget(c.channelId); // first: written to storage before anything is sent
      p.send();
      this.ready.delete(c.channelId);
      n++;
    }
    return n;
  }
}
