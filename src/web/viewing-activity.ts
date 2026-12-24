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
 * Shared by the tabs of an origin, as the checks are: a viewing in progress
 * holds a Web Lock (`ppk-activity:<id>`) from its start until it settles,
 * or until its page goes (the browser drops the lock with it); the
 * time of the last payment or settle, in any tab, is kept in one
 * localStorage entry. Nothing about either leaves the device. Without Web
 * Locks no check runs at all (give-away.ts, checksPossible), so nothing here
 * needs them to be safe.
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

/** The origin's localStorage entry (where it is missing, a stand-in shared by this realm only). */
export function sharedLastActivity(key = 'ppk-last-activity'): LastActivity {
  const mem = local.get(key) ?? { ms: 0 };
  local.set(key, mem);
  const ls = typeof localStorage === 'undefined' ? undefined : localStorage;
  return {
    read: () => {
      if (!ls) return mem.ms;
      const n = Number(ls.getItem(key) ?? 0);
      return Number.isFinite(n) ? n : 0;
    },
    write: (ms) => (ls ? ls.setItem(key, String(ms)) : void (mem.ms = ms)),
  };
}

const webLocks = (): LockManager | undefined => (typeof navigator === 'undefined' ? undefined : navigator.locks);

export class ViewingActivity {
  /** Viewings in progress in this tab, with the release of each one's lock. */
  private readonly live = new Map<string, Promise<(() => void) | undefined>>();
  /** Viewings that have ended here: a late event about one does not take its lock again (as review R7 found for a viewing's channel lock). */
  private readonly over = new Set<string>();

  constructor(private readonly last: LastActivity = sharedLastActivity()) {}

  private stamp() {
    this.last.write(Math.max(Date.now(), this.last.read()));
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
    this.stamp();
    this.live.delete(id);
    (await lock)?.();
  }

  /** Channels settled outside a viewing (left from an earlier visit, or "Close all"): busy 10 minutes more. */
  settledOutside() {
    this.stamp();
  }

  /** Is a viewing in progress, in this tab or another, or did one pay or settle less than 10 minutes ago? */
  async busy(now = Date.now()): Promise<boolean> {
    if (this.live.size) return true;
    const t = this.last.read();
    if (t > now) {
      // The clock was set back: count the 10 minutes from now.
      this.last.write(now);
      return true;
    }
    if (now - t < QUIET_MS) return true;
    const locks = webLocks();
    if (!locks) return false;
    const { held = [], pending = [] } = await locks.query();
    return [...held, ...pending].some((l) => l.name?.startsWith(PREFIX));
  }
}
