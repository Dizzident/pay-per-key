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
 * Only channels with something left in them are given away: a full channel
 * holds nothing of the viewer's (its last balance is its capacity), so it is
 * forgotten at pagehide with nothing sent, and its receiver closes it before
 * it expires, as it closes any channel. The bodies sent at pagehide stay
 * within the page's keepalive budget (64 KiB in flight, Fetch standard), the
 * newest channels first: second copies are dropped before any channel is.
 * A channel that does not fit at all stays on the device, as one not armed
 * yet does.
 *
 * Opt-in (`keep`, "Check later that money left in a closed tab reached the
 * creator"): the channel's record stays on the device until a check after its
 * lifetime (`scheduleChecks`), which asks the mint, alone, whether change was
 * left by a give-away that never arrived. Off by default: the check links
 * that viewing to its moment, for the mint and for the key server and mint
 * together.
 */
import type { ChannelPayer } from '../lib/channel-payer.ts';
import { bodySize, type Prepared } from '../lib/ohttp.ts';
import type { KeySession } from './session.ts';

/** Make a request ready to send later in one synchronous call (undefined: it cannot be sent, e.g. OHTTP is required and the server has no gateway). */
export type Prepare = (url: string, init: RequestInit) => Promise<Prepared | undefined>;

/** Without OHTTP (the site names no relay, or the viewer turned it off): the request as it is, sent with keepalive and no credentials. */
export const directPrepare: Prepare = async (url, init) => ({
  size: bodySize(init.body),
  send: () => void fetch(url, { ...init, keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' }).then((r) => void r.body?.cancel(), () => undefined),
});

/**
 * Body bytes the give-aways may send as a page goes. Keepalive requests in
 * flight from one page share 64 KiB (Fetch standard; measured in Brave); a
 * request past it fails silently. 4 KiB are left for anything else the page
 * has in flight.
 */
export const KEEPALIVE_BUDGET = 60 * 1024;
/** A prepared request whose size is not known is counted as this many bytes (a give-away through OHTTP is about 1.1 KB). */
const UNKNOWN_SIZE = 2048;
/** Requests sent this recently by an earlier fire() (a freeze, then pagehide) may still be in flight: their bytes count. */
const IN_FLIGHT_MS = 30_000;

/** A channel known to be full (a session that does not say what is left is taken to have something left). */
const full = (c: { left?: number }) => c.left !== undefined && c.left <= 0;

export interface GiveAwayOptions {
  /** The viewer's opt-in check: keep the record of a channel given away (read at pagehide). */
  keep?: () => boolean;
  /** Copies of each give-away sent (default 2). */
  copies?: number;
}

export class GiveAway {
  private readonly ready = new Map<string, Prepared[]>();
  private arming: Promise<void> = Promise.resolve();
  /** What earlier fire() calls sent, and when (their bytes may still be in flight). */
  private sent: { at: number; size: number }[] = [];

  constructor(
    private readonly session: KeySession,
    private readonly prepare: Prepare,
    private readonly opts: GiveAwayOptions = {},
  ) {}

  /** Make the give-away of this viewing's channels ready (those with something left, opened since the last call; nothing to do otherwise). */
  arm(): Promise<void> {
    const run = async () => {
      for (const c of this.session.viewingChannels()) {
        if (full(c)) {
          this.ready.delete(c.channelId); // nothing to give
          continue;
        }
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
   * viewing with something left in it away, and forget it. Full channels are
   * forgotten with nothing sent (nothing of the viewer's is left in them;
   * their receivers close them). Synchronous. The bodies sent stay within
   * KEEPALIVE_BUDGET, less what an earlier call may still have in flight:
   * one copy of each channel first, newest first, then second copies, newest
   * first, while they fit. A channel that does not fit (the oldest), or was
   * opened a moment ago and is not ready yet, stays (for "Close all", which
   * links). Returns how many were given.
   */
  fire(): number {
    const keep = !!this.opts.keep?.();
    const now = Date.now();
    const channels = this.session.viewingChannels();
    for (const c of channels)
      if (full(c)) {
        // Full: its last balance is its capacity, so the viewer has no change in it, and a check would find none.
        this.ready.delete(c.channelId);
        try {
          c.payer.giveUp(c.channelId, false);
        } catch {
          /* kept: its receiver closes it all the same */
        }
      }
    // Room goes to the newest first (each payer lists its channels oldest first).
    const toGive = channels.filter((c) => !full(c) && this.ready.has(c.channelId)).reverse();
    this.sent = this.sent.filter((s) => now - s.at < IN_FLIGHT_MS);
    let budget = KEEPALIVE_BUDGET - this.sent.reduce((t, s) => t + s.size, 0);
    const plan = new Map<string, Prepared[]>();
    const copies = Math.max(0, ...toGive.map((c) => this.ready.get(c.channelId)!.length));
    for (let i = 0; i < copies; i++)
      for (const c of toGive) {
        if (i > 0 && !plan.has(c.channelId)) continue; // a second copy only for a channel whose first went
        const p = this.ready.get(c.channelId)![i];
        const size = p?.size ?? UNKNOWN_SIZE;
        if (!p || size > budget) continue;
        budget -= size;
        plan.set(c.channelId, [...(plan.get(c.channelId) ?? []), p]);
      }
    // Sent in the viewing's order, all in this one task: the budget, not the order, decides what the browser takes.
    let n = 0;
    for (const c of [...toGive].reverse()) {
      const p = plan.get(c.channelId);
      if (!p) continue;
      try {
        c.payer.giveUp(c.channelId, keep); // first: written to storage before anything is sent
      } catch {
        continue; // not forgotten: not sent either (it stays for "Close all")
      }
      for (const copy of p) {
        copy.send();
        this.sent.push({ at: now, size: copy.size ?? UNKNOWN_SIZE });
      }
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
