/**
 * What this device remembers of paid seeders between viewings, so that fakes
 * cost it little however many offers they post (docs/SEEDING.md, "Fake
 * seeders"). Offers are free to make under any number of names and addresses,
 * so refusing known fakes is not enough: what unproven seeders together may
 * cost is limited too, and one that has served is tried before one that has
 * not.
 *
 * Kept on the device only, and sent nowhere: a seeder's address, up to three
 * good segments, its failures and the day; no video, no amount, no time of
 * day but the hour of a loss. Forgotten after 30 days without use.
 */

/** Segments a seeder must have served, with no loss since, to count as proven. */
const PROVEN = 3;
/** Losses to seeders in any 24 hours after which only proven ones are paid. */
export const DAY_LOSSES = 4;
/** An unproven seeder is chosen over a proven one only at less than half its price. */
const UNPROVEN_FACTOR = 2;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const KEEP_DAYS = 30;
const MAX_ENTRIES = 200;

interface Entry {
  /** Segments served since its last loss, counted up to PROVEN. */
  ok: number;
  /** Times it was blamed. */
  bad: number;
  /** Not paid before this (ms). */
  until: number;
  /** Day (since 1970) of the last change or use. */
  day: number;
}
interface Data {
  seeders: Record<string, Entry>;
  /** The hours of the last day's losses (ms). */
  losses: number[];
}

/** Where it is kept: read and written whole each time, so that tabs share it. */
export interface BookStore {
  get(): unknown;
  set(data: unknown): void;
}

export class SeederBook {
  constructor(
    private store: BookStore,
    private now: () => number = Date.now,
  ) {}

  private read(): Data {
    const out: Data = { seeders: Object.create(null) as Record<string, Entry>, losses: [] };
    const today = Math.floor(this.now() / DAY);
    let d: Partial<Data> | undefined;
    try {
      d = this.store.get() as Partial<Data> | undefined;
    } catch {
      // unreadable: as if empty
    }
    if (d?.seeders && typeof d.seeders === 'object')
      for (const [url, e] of Object.entries(d.seeders))
        if (e && [e.ok, e.bad, e.until, e.day].every(Number.isFinite) && today - e.day <= KEEP_DAYS) out.seeders[url] = { ok: e.ok, bad: e.bad, until: e.until, day: e.day };
    if (Array.isArray(d?.losses)) out.losses = d.losses.filter((t) => Number.isFinite(t) && t <= this.now() && this.now() - t < DAY);
    return out;
  }

  private write(d: Data) {
    const all = Object.entries(d.seeders).sort((a, b) => b[1].day - a[1].day);
    try {
      this.store.set({ seeders: Object.fromEntries(all.slice(0, MAX_ENTRIES)), losses: d.losses });
    } catch {
      // no room: the rules within a viewing still hold
    }
  }

  private static proven = (e: Entry | undefined) => !!e && e.ok >= PROVEN;

  /** Cheapest first, an unproven one counted at twice its price; the given order among equals. `endorsed`: those the video's creator retains, unproven or not. */
  order<T extends { url: string; price: number }>(offers: T[], endorsed: string[] = []): T[] {
    const d = this.read();
    const cost = (o: T) => o.price * (SeederBook.proven(d.seeders[o.url]) || endorsed.includes(o.url) ? 1 : UNPROVEN_FACTOR);
    return [...offers].sort((a, b) => cost(a) - cost(b));
  }

  /** Why this seeder is not to be paid now, if it is not. */
  refuses(url: string): string | undefined {
    const d = this.read();
    const e = d.seeders[url];
    if (e && e.until > this.now()) return 'it took money for nothing before';
    if (!SeederBook.proven(e) && d.losses.length >= DAY_LOSSES) return `${DAY_LOSSES} payments to seeders were lost in the last day: only those that have served this device before are paid`;
    return undefined;
  }

  /** It served a segment it was paid for. */
  served(url: string) {
    const d = this.read();
    const today = Math.floor(this.now() / DAY);
    const e = d.seeders[url] ?? { ok: 0, bad: 0, until: 0, day: today };
    if (e.ok >= PROVEN && e.day === today) return; // nothing new to write
    d.seeders[url] = { ...e, ok: Math.min(PROVEN, e.ok + 1), day: today };
    this.write(d);
  }

  /** A payment to it bought nothing. `blamed`: by its own doing (not only slow), so not paid for a day, then two, four, … 30. */
  lost(url: string, blamed: boolean) {
    const d = this.read();
    const e = d.seeders[url] ?? { ok: 0, bad: 0, until: 0, day: 0 };
    const bad = e.bad + (blamed ? 1 : 0);
    d.seeders[url] = { ok: 0, bad, until: blamed ? this.now() + DAY * Math.min(KEEP_DAYS, 2 ** (bad - 1)) : e.until, day: Math.floor(this.now() / DAY) };
    d.losses.push(Math.floor(this.now() / HOUR) * HOUR);
    this.write(d);
  }

  /** A payment to it hangs (the mint says PENDING): counted as a loss from now on, since the page may be closed before it is settled. */
  held() {
    const d = this.read();
    d.losses.push(Math.floor(this.now() / HOUR) * HOUR);
    this.write(d);
  }
  /** That payment is settled: back again, or to be counted by `lost`. */
  settled() {
    const d = this.read();
    d.losses.pop();
    this.write(d);
  }

  /** For the network page. */
  summary() {
    const d = this.read();
    const es = Object.values(d.seeders);
    return { proven: es.filter(SeederBook.proven).length, refused: es.filter((e) => e.until > this.now()).length, lostToday: d.losses.length };
  }

  forget() {
    this.write({ seeders: {}, losses: [] });
  }
}
