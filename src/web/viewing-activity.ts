/**
 * When a viewing counts as busy, for the opt-in "Check later" (give-away.ts,
 * scheduleChecks; audit S4, decided 2026-12-23): from its start (its first
 * payment) until 10 minutes after its last payment or settle, whether its
 * video plays or is paused. A check that comes next to a viewing lets the mint see the
 * two together in time, which links the checked viewing to the current one;
 * the label promises each check comes alone. Before, only a playing video
 * counted, so a paused one, or a viewing being settled as the viewer left
 * it, did not.
 *
 * Shared by the tabs of an origin (not by other sites' pages, nor other
 * browsers), as the checks are: a viewing in progress holds a Web Lock
 * (`ppk-activity:<id>`) from its start until it settles, or until its page
 * goes (the browser drops the lock with it); the time of the last payment
 * or settle, in any tab, is kept in one localStorage entry. Nothing about
 * either leaves the device. Without Web Locks no check runs at all
 * (give-away.ts, checksPossible), so nothing here needs them to be safe.
 *
 * A viewing whose tab closes mid-way gives its channel away at pagehide, and
 * the key server closes that at the mint at once: the app stamps the time
 * there too (settledOutside in its leave handler), and any tab that sees a
 * viewing in progress (busy()) stamps the time it saw it, so the 10 minutes
 * also run from the last moment one was seen (review 2026-12-23, item 10).
 *
 * The time is a trace of when this device last paid: it is written only
 * while something scheduled needs it (`enabled`: in the app, the opt-in
 * check on, or change waiting to be swept, item 6; this tab still remembers
 * it in memory), and taken off the device once its 10 minutes are over
 * (item 17).
 * A full storage never stops a viewing: a write that fails is skipped, the
 * time then kept by this tab alone (item 16).
 */
import { holdLock } from '../lib/viewing-lock.ts';

/** A viewing stays busy this long after its last payment or settle. */
export const QUIET_MS = 10 * 60_000;
const PREFIX = 'ppk-activity:';

/** Where the time of the last payment or settle is kept (ms; 0: none). */
export interface LastActivity {
  read(): number;
  write(ms: number): void;
}

/** Within one JavaScript realm (Node, or a page without localStorage), by key. */
const local = new Map<string, { ms: number }>();

/**
 * The origin's localStorage entry (where it is missing, a stand-in shared by this realm only). Writing 0 removes
 * it. Neither throws: storage full (QuotaExceededError) or refused, a write is skipped and a read finds nothing.
 */
export function sharedLastActivity(key = 'ppk-last-activity'): LastActivity {
  const mem = local.get(key) ?? { ms: 0 };
  local.set(key, mem);
  const ls = typeof localStorage === 'undefined' ? undefined : localStorage;
  return {
    read: () => {
      if (!ls) return mem.ms;
      try {
        const n = Number(ls.getItem(key) ?? 0);
        return Number.isFinite(n) ? n : 0;
      } catch {
        return 0;
      }
    },
    write: (ms) => {
      if (!ls) return void (mem.ms = ms);
      try {
        if (ms) ls.setItem(key, String(ms));
        else ls.removeItem(key);
      } catch {
        /* storage full or refused: this tab still remembers (ViewingActivity) */
      }
    },
  };
}

const webLocks = (): LockManager | undefined => (typeof navigator === 'undefined' ? undefined : navigator.locks);
/** A random id for one activity's lock (never leaves the device). */
const bytesId = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');

export class ViewingActivity {
  /** Viewings in progress in this tab, with the release of each one's lock. */
  private readonly live = new Map<string, Promise<(() => void) | undefined>>();
  /** Viewings that have ended here: a late event about one does not take its lock again (as review R7 found for a viewing's channel lock). */
  private readonly over = new Set<string>();

  /** The last payment, settle or viewing seen in progress, as this tab knows it (ms): never written anywhere. */
  private mine = 0;

  /** `enabled`: is the opt-in check on (read fresh each time)? Off, nothing is written to `last`, and it is cleared. */
  constructor(
    private readonly last: LastActivity = sharedLastActivity(),
    private readonly opts: { enabled?: () => boolean } = {},
  ) {
    // Left from an earlier visit, its 10 minutes over: it no longer decides anything.
    try {
      const t = last.read();
      if (t && Date.now() - t >= QUIET_MS) last.write(0);
    } catch {
      /* as in stamp */
    }
  }

  private on() {
    try {
      return !this.opts.enabled || this.opts.enabled();
    } catch {
      return false;
    }
  }

  /** Now is a moment of activity. Never throws (a full storage must not stop a viewing). */
  private stamp(now = Date.now()) {
    this.mine = Math.max(this.mine, now);
    try {
      this.last.write(this.on() ? Math.max(now, this.last.read()) : 0);
    } catch {
      /* not shared with the other tabs: this one still knows */
    }
  }

  /** The time of the last activity, as stored for the tabs and as this tab knows it. */
  private lastTime() {
    let t = 0;
    try {
      t = this.on() ? this.last.read() : 0;
    } catch {
      /* unreadable: this tab's own */
    }
    return Math.max(t, this.mine);
  }

  /**
   * Viewing `id` starts, or pays (a key, a seeder's segment, a channel's funding): in progress from now until
   * `ended(id)`, and the time of its last payment is now.
   */
  active(id: string) {
    this.stamp();
    if (!this.live.has(id) && !this.over.has(id)) this.live.set(id, holdLock(PREFIX + id).catch(() => undefined));
  }

  /**
   * Viewing `id` has settled (its channels closed and the change back, or tried), or is left: busy 10 minutes
   * more if it had begun, then not. The time is written before the lock goes, so a tab that looks between the two
   * still sees it busy.
   */
  async ended(id: string) {
    this.over.add(id);
    const lock = this.live.get(id);
    if (!lock) return;
    this.live.delete(id);
    try {
      this.stamp();
    } finally {
      (await lock)?.();
    }
  }

  /** "Check later" is off: the time kept on the device for the other tabs is removed, unless `enabled` still needs it (change waiting to be swept). This tab still remembers it. */
  forgetStored() {
    if (this.on()) return;
    try {
      this.last.write(0);
    } catch {
      /* as in stamp */
    }
  }

  /** Channels settled outside a viewing (left from an earlier visit, or "Close all"): busy 10 minutes more. */
  settledOutside() {
    this.stamp();
  }

  /**
   * Any other request the app makes to a mint (a top-up, money received from the viewer's wallet or handed back to
   * it, payments taken back): busy while `fn` runs and 10 minutes after, as for a viewing, so a scheduled sweep or
   * check is not seen next to it either (review 2026-12-23 round 2). Its lock and its time are those of a viewing.
   */
  async during<T>(fn: () => Promise<T>): Promise<T> {
    const id = `mint-${bytesId()}`;
    this.active(id);
    try {
      return await fn();
    } finally {
      await this.ended(id);
      this.over.delete(id);
    }
  }

  /**
   * Is a viewing in progress, in this tab or another, or did one pay or settle (or was one seen in progress) less
   * than 10 minutes ago? One in progress: the time is stamped, so its 10 minutes run from now even if its tab
   * then goes without a word. Quiet: the stored time is taken off the device.
   */
  async busy(now = Date.now()): Promise<boolean> {
    if (this.live.size) return this.stamp(now), true;
    const t = this.lastTime();
    if (t > now) {
      // The clock was set back: count the 10 minutes from now.
      this.mine = 0;
      try {
        this.last.write(0);
      } catch {
        /* as in stamp */
      }
      this.stamp(now);
      return true;
    }
    if (now - t < QUIET_MS) return true;
    const locks = webLocks();
    const { held = [], pending = [] } = locks ? await locks.query().catch(() => ({ held: [], pending: [] })) : {};
    if ([...held, ...pending].some((l) => l.name?.startsWith(PREFIX))) return this.stamp(now), true;
    // Quiet: what is kept no longer decides anything (unless another tab wrote since).
    if (t) {
      this.mine = 0;
      try {
        const stored = this.last.read();
        if (stored && (now - stored >= QUIET_MS || !this.on())) this.last.write(0);
      } catch {
        /* as in stamp */
      }
    }
    return false;
  }
}
