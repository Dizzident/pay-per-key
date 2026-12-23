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
