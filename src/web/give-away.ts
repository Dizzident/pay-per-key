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

/** No check starts less than this after the last one ended, in any tab. */
const CHECK_GAP = 10 * 60_000;
/** A check in flight longer than this was cut short (its tab died): its channel may be checked again. */
const IN_FLIGHT_STALE = 30 * 60_000;

/** What the tabs of an origin share about the opt-in checks: when the last one ran, and which channels are being checked. */
export interface CheckState {
  /** When the last check started or ended (ms), whichever is later. */
  last: number;
  inFlight: { id: string; at: number }[];
}

/**
 * How the tabs of an origin keep their checks apart: a lock held around each
 * check, and the CheckState, read before each check and written around it.
 */
export interface CheckCoordination {
  /** Run `fn` holding the lock; undefined at once, without running it, if another tab holds it. */
  tryLock<T>(fn: () => Promise<T>): Promise<T | undefined>;
  read(): CheckState;
  write(s: CheckState): void;
  /** Leave nothing behind (the setting was turned off). */
  clear(): void;
}

/** Web Locks: shared by the tabs and workers of an origin, in a secure context (and in Node 24). */
const webLocks = (): LockManager | undefined => (typeof navigator === 'undefined' ? undefined : navigator.locks);

/**
 * Can checks run here? Only with Web Locks (see sharedChecks). Browsers
 * give them only to pages in a secure context (https, or localhost).
 */
export const checksPossible = () => !!webLocks();

/** The CheckState within one JavaScript realm (Node, or a page without localStorage), by key. */
const local = new Map<string, { state: CheckState }>();

/**
 * The coordination of all tabs of this origin: a Web Lock
 * (`navigator.locks`, shared by the origin's tabs and workers) and one
 * localStorage entry (where it is missing, a stand-in shared by this realm
 * only; in Node, the process).
 *
 * Without Web Locks (a page not in a secure context), nothing can keep two
 * tabs' checks apart: the shared time alone leaves a race in which two tabs
 * check at the same moment, and two checks together link their viewings.
 * So no check runs there at all: the lock is never taken (audit RS1).
 */
export function sharedChecks(key = 'ppk-check-later'): CheckCoordination {
  const mem = local.get(key) ?? { state: { last: 0, inFlight: [] } };
  local.set(key, mem);
  const ls = typeof localStorage === 'undefined' ? undefined : localStorage;
  const locks = webLocks();
  return {
    tryLock: async <T>(fn: () => Promise<T>) => (locks ? locks.request(key, { ifAvailable: true }, async (lock) => (lock ? fn() : undefined)) : undefined),
    read: () => {
      if (!ls) return structuredClone(mem.state);
      try {
        const s = JSON.parse(ls.getItem(key) ?? 'null') as CheckState | null;
        return s && typeof s.last === 'number' && Array.isArray(s.inFlight) ? s : { last: 0, inFlight: [] };
      } catch {
        return { last: 0, inFlight: [] };
      }
    },
    write: (s) => (ls ? ls.setItem(key, JSON.stringify(s)) : void (mem.state = structuredClone(s))),
    clear: () => (ls ? ls.removeItem(key) : void (mem.state = { last: 0, inFlight: [] })),
  };
}

/**
 * Run the opt-in checks of channels given away (ChannelPayer.checkGiven), and
 * the sweeps of change waiting since a close (ChannelPayer.sweepChange, not
 * opt-in: the viewer's money; review 2026-12-23, item 6), one at a time while
 * the page is open: each alone, at its own random moment
 * (minutes after the page loads, and at least 10 minutes after the last
 * check), never while a viewing is busy (`busy`: in the app, from its first
 * payment until 10 minutes after its last payment or settle, playing or
 * paused, in any tab: viewing-activity.ts, audit S4), never two together:
 * checks batched would link their viewings to each other, as "Close all"
 * does. `busy` is asked again by the payer right before the check asks the
 * mint, after whatever its queue held first (a viewing's settle, say).
 * Requests go through the page's fetch (OHTTP). Returns a stop function.
 *
 * Every tab of the app runs this over the same stored channels, so the tabs
 * coordinate (`shared`, default sharedChecks()): each check runs holding a
 * lock no other tab can hold meanwhile, after reading when the last check
 * (in any tab) ran and which channels are being checked. No check starts
 * less than 10 minutes after the last one ended, whatever the number of tabs.
 *
 * `enabled` (the viewer's setting, read fresh each time): while it is off,
 * nothing is checked (and nothing is sent for a check), and `off` runs at
 * each tick: the app forgets there any record kept for a check that a tab
 * closing at the moment the setting went off wrote all the same (audit RS2).
 * Change is swept whatever the setting, kept apart from checks and from
 * other sweeps in the same way (`swept`: what came back).
 *
 * Without Web Locks (checksPossible), and no other `shared`, nothing is
 * scheduled at all: no check runs (audit RS1), and the app's payers sweep
 * their change at the close (they keep none for later).
 */
export function scheduleChecks(
  payers: () => ChannelPayer[],
  o: { busy: () => boolean | Promise<boolean>; enabled?: () => boolean; off?: () => void; done?: (returned: number) => void; swept?: (returned: number) => void; shared?: CheckCoordination },
): () => void {
  if (!o.shared && !checksPossible()) return () => {};
  const shared = o.shared ?? sharedChecks();
  const on = () => !o.enabled || o.enabled();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const next = (ms: number) => void (stopped || (timer = setTimeout(() => void tick(), ms)));
  type Due = { p: ChannelPayer; id: string; sweep?: boolean };
  /** One check (or sweep), holding the lock: how long to wait before the next try (0: the usual wait). */
  const checkOne = async (due: Due[]): Promise<number> => {
    const now = Date.now();
    const st = shared.read();
    const since = now - st.last;
    if (since < 0) {
      // The clock was set back: count the gap from now.
      shared.write({ ...st, last: now });
      return CHECK_GAP;
    }
    if (since < CHECK_GAP) return CHECK_GAP - since; // a check (in this tab or another) ended a moment ago
    const inFlight = st.inFlight.filter((f) => now - f.at < IN_FLIGHT_STALE);
    const free = due.filter((d) => !inFlight.some((f) => f.id === d.id));
    const allowed = free.filter((d) => d.sweep || on());
    if (!allowed.length || stopped || (await Promise.resolve(o.busy()).catch(() => true))) return 0;
    const pick = allowed[crypto.getRandomValues(new Uint32Array(1))[0]! % allowed.length]!;
    shared.write({ last: now, inFlight: [...inFlight, { id: pick.id, at: now }] });
    let r: { returned: number; done: boolean } | undefined;
    try {
      // The payer asks `busy` again in its queue, right before the mint: a settle or a payment queued ahead of the
      // check would otherwise run just before it (audit S4). Busy then: not checked (done false), tried again later.
      r = await (pick.sweep ? pick.p.sweepChange(pick.id, { busy: o.busy }) : pick.p.checkGiven(pick.id, { busy: o.busy })).catch(() => undefined);
    } finally {
      // (A check's record is forgotten once the setting is off, RS2; the time of the last check or sweep is kept until it no
      // longer decides anything (forgetChecks): a sweep, which runs whatever the setting, must not come close to it.)
      if (!on() && !pick.sweep) forgetChecks(shared, Date.now());
      else {
        const after = shared.read();
        shared.write({ last: Math.max(after.last, Date.now()), inFlight: after.inFlight.filter((f) => f.id !== pick.id) });
      }
    }
    if (r?.done) (pick.sweep ? o.swept : o.done)?.(r.returned);
    return 0;
  };
  const tick = async () => {
    if (stopped) return;
    const checking = on();
    if (!checking) o.off?.();
    if (await Promise.resolve(o.busy()).catch(() => true)) return next(minutes(5, 20));
    const due: Due[] = payers().flatMap((p) => [...(p.changeDue?.() ?? []).map((id) => ({ p, id, sweep: true })), ...(checking ? p.givenDue().map((id) => ({ p, id })) : [])]);
    if (!due.length) return next(minutes(20, 60));
    const wait = await shared.tryLock(() => checkOne(due)).catch(() => 0);
    // undefined: another tab is checking now.
    next(wait === undefined ? minutes(10, 40) : wait > 0 ? wait + minutes(0, 30) : minutes(10, 40));
  };
  next(minutes(2, 15));
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/**
 * What the tabs share about the checks, forgotten: which channels are being
 * checked, and the time of the last check or sweep once it no longer decides
 * anything (10 minutes after it). Until then it is kept: change is swept
 * whatever the setting, and a sweep must not come within 10 minutes of a
 * check or another sweep (review 2026-12-23, item 6).
 */
function forgetChecks(shared: CheckCoordination, now = Date.now()) {
  const { last } = shared.read();
  if (last > now || now - last >= CHECK_GAP) shared.clear();
  else shared.write({ last, inFlight: [] });
}

/**
 * The viewer turned "Check later" off: forget every channel kept for a check
 * (ChannelPayer.forgetGiven: in these payers, and every such record in their
 * stores, whichever tab kept it) and what the tabs share about the checks
 * (forgetChecks). Nothing about those channels is kept or sent any more; a
 * check already under way finishes. Returns how many records were forgotten.
 */
export async function checkLaterOff(payers: ChannelPayer[], shared: CheckCoordination = sharedChecks()): Promise<number> {
  let n = 0;
  for (const p of payers) n += await p.forgetGiven();
  forgetChecks(shared);
  return n;
}
