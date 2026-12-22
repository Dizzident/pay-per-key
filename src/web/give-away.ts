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
 * It goes twice (two encapsulations, so no gateway takes the second for a
 * replay): a copy lost to a transient failure is covered by the other, and
 * the key server closes once.
 *
 * Opt-in (`keep`, "Check later that money left in a closed tab reached the
 * creator"): the channel's record stays on the device until a check after its
 * lifetime (`scheduleChecks`), which asks the mint, alone, whether change was
 * left by a give-away that never arrived. Off by default: the check links
 * that viewing to its moment, for the mint and for the key server and mint
 * together.
 */
import type { ChannelPayer } from '../lib/channel-payer.ts';
import type { Prepared } from '../lib/ohttp.ts';
import type { KeySession } from './session.ts';

/** Make a request ready to send later in one synchronous call (undefined: it cannot be sent, e.g. OHTTP is required and the server has no gateway). */
export type Prepare = (url: string, init: RequestInit) => Promise<Prepared | undefined>;

/** Without OHTTP (the site names no relay, or the viewer turned it off): the request as it is, sent with keepalive and no credentials. */
export const directPrepare: Prepare = async (url, init) => ({
  send: () => void fetch(url, { ...init, keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' }).then((r) => void r.body?.cancel(), () => undefined),
});

export interface GiveAwayOptions {
  /** The viewer's opt-in check: keep the record of a channel given away (read at pagehide). */
  keep?: () => boolean;
  /** Copies of each give-away sent (default 2). */
  copies?: number;
}

export class GiveAway {
  private readonly ready = new Map<string, Prepared[]>();
  private arming: Promise<void> = Promise.resolve();

  constructor(
    private readonly session: KeySession,
    private readonly prepare: Prepare,
    private readonly opts: GiveAwayOptions = {},
  ) {}

  /** Make the give-away of this viewing's channels ready (those opened since the last call; nothing to do otherwise). */
  arm(): Promise<void> {
    const run = async () => {
      for (const c of this.session.viewingChannels()) {
        if (this.ready.has(c.channelId)) continue;
        const req = c.payer.giveAwayRequest(c.channelId);
        const copies: Prepared[] = [];
        for (let i = 0; i < (this.opts.copies ?? 2); i++) {
          const p = await this.prepare(...req).catch(() => undefined);
          if (p) copies.push(p);
        }
        if (copies.length) this.ready.set(c.channelId, copies);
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
    const keep = !!this.opts.keep?.();
    for (const c of this.session.viewingChannels()) {
      const p = this.ready.get(c.channelId);
      if (!p) continue;
      c.payer.giveUp(c.channelId, keep); // first: written to storage before anything is sent
      for (const copy of p) copy.send();
      this.ready.delete(c.channelId);
      n++;
    }
    return n;
  }
}

/** A random whole number of milliseconds in [lo, hi) minutes. */
const minutes = (lo: number, hi: number) => (lo + (crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32) * (hi - lo)) * 60_000;

/**
 * Run the opt-in checks of channels given away (ChannelPayer.checkGiven), one
 * at a time while the page is open: each alone, at its own random moment
 * (minutes after the page loads, and at least 10 minutes after the last
 * check), never while a video plays (`busy`), never two together: checks
 * batched would link their viewings to each other, as "Close all" does.
 * Requests go through the page's fetch (OHTTP). Returns a stop function.
 */
export function scheduleChecks(payers: () => ChannelPayer[], o: { busy: () => boolean; done?: (returned: number) => void }): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const next = (ms: number) => void (stopped || (timer = setTimeout(() => void tick(), ms)));
  const tick = async () => {
    if (o.busy()) return next(minutes(5, 20));
    const due = payers().flatMap((p) => p.givenDue().map((id) => ({ p, id })));
    if (!due.length) return next(minutes(20, 60));
    const pick = due[crypto.getRandomValues(new Uint32Array(1))[0]! % due.length]!;
    const r = await pick.p.checkGiven(pick.id).catch(() => undefined);
    if (r?.done) o.done?.(r.returned);
    next(minutes(10, 40));
  };
  next(minutes(2, 15));
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
