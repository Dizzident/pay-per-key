/**
 * Live viewings, across the tabs of an origin. A viewing (KeySession) holds
 * a Web Lock named `ppk-viewing:<scope>` from its first key until it
 * settles or its page goes (the browser drops a page's locks with it).
 * "Close all" in any tab (ChannelPayer.settle() with no scope) skips the
 * channels of every viewing whose lock is held: a tab loaded while another
 * played a video holds that viewing's channel as it was stored, and would
 * otherwise close it under the viewing.
 *
 * Without Web Locks (a page not in a secure context), nothing is held and
 * nothing is skipped: "Close all" closes what it holds, as before.
 *
 * The lock is local to the browser (the origin's tabs and workers; in
 * Node, the process): nothing about it leaves the device.
 */

const PREFIX = 'ppk-viewing:';

const webLocks = (): LockManager | undefined => (typeof navigator === 'undefined' ? undefined : navigator.locks);

/** Hold the lock of viewing `scope`; resolves once held, with the function that lets it go. */
export async function holdViewing(scope: string): Promise<() => void> {
  const locks = webLocks();
  if (!locks) return () => {};
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  await new Promise<void>((held) => {
    // Shared: the lock only marks the viewing as live; sessions given one scope (SessionOptions.channelScope) all hold it.
    locks.request(PREFIX + scope, { mode: 'shared' }, () => (held(), released)).catch(() => held());
  });
  return release;
}

/** The scopes of viewings live now, in any tab; undefined without Web Locks (no way to tell). */
export async function liveViewings(): Promise<Set<string> | undefined> {
  const locks = webLocks();
  if (!locks) return undefined;
  const { held = [], pending = [] } = await locks.query();
  // Pending too: a viewing asking for its lock is about to open its channel.
  return new Set([...held, ...pending].map((l) => l.name ?? '').filter((n) => n.startsWith(PREFIX)).map((n) => n.slice(PREFIX.length)));
}

/**
 * Hold the exclusive Web Lock `name` (one nobody else asks for, so it is
 * held at once) until the returned function is called, or the page goes.
 * Undefined without Web Locks. The wallet holds one per mint operation
 * written down and not finished (viewer-wallet.ts), so another tab can tell
 * a live operation from one whose page has gone.
 */
export async function holdLock(name: string): Promise<(() => void) | undefined> {
  return (await take(name, {})) || undefined;
}

/** The same, only if nobody holds it: false if someone does. */
export const holdIfFree = (name: string): Promise<(() => void) | false | undefined> => take(name, { ifAvailable: true });

async function take(name: string, options: LockOptions): Promise<(() => void) | false | undefined> {
  const locks = webLocks();
  if (!locks) return undefined;
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  const held = await new Promise<boolean>((done) => {
    locks.request(name, options, (lock) => (done(!!lock), lock ? released : undefined)).catch(() => done(false));
  });
  return held && release;
}

/**
 * How long a tab holding a lock waits before it reads what the lock's last
 * holder wrote (lateWrites). Web Locks are the browser's, for every tab at
 * once; localStorage is not: a tab in another renderer process reads its own
 * copy, which another tab's writes reach as messages, in no order with the
 * lock (about a millisecond in Chromium, longer when a tab is busy). Waiting
 * lets the writes already on their way arrive (audit round 3, A3 across
 * renderers).
 */
export const LATE_WRITES_MS = 1000;
export const lateWrites = () => new Promise<void>((r) => setTimeout(r, LATE_WRITES_MS));

/**
 * Run `fn` holding the exclusive lock `name`, only if nobody holds it (its
 * holder's page has gone, or it never existed): `{ ran: false }` if it is
 * held, undefined without Web Locks (no way to tell).
 */
export async function ifFree<T>(name: string, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false } | undefined> {
  const locks = webLocks();
  if (!locks) return undefined;
  return locks.request(name, { ifAvailable: true }, async (lock) => (lock ? { ran: true as const, value: await fn() } : { ran: false as const }));
}
