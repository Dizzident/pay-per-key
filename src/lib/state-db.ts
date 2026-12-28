/**
 * Durable state for services that hold money: a key server's channels, its
 * accepted-but-unredeemed proofs, its purse and what it owes sites; a
 * seeder's channels. Node's built-in SQLite (no dependency), in WAL mode with
 * synchronous=FULL, so a write has reached the disk when the call returns:
 * a key or segment is only served after the payment for it is stored.
 *
 * Writes are synchronous on purpose. A payment check can then stay a plain
 * function call, with no window where the item has gone out but the payment
 * has not been recorded.
 *
 * Group commit (`groupCommitMs`): instead of one disk flush per write, writes
 * join an open transaction that commits every few milliseconds, one flush for
 * all of them. Readers see the writes at once; `durable()` resolves once
 * everything written so far is on disk. A server that uses it must await
 * durable() before anything that depends on its writes leaves the process
 * (the key server and seeder do it in their one `send`). Measured under load
 * (scripts/bench-keyserver.ts, docs/PERFORMANCE.md): a flush per key cost
 * 0.85 ms; grouped, the flush stops mattering.
 */
import { Resends, refusedByMint } from './keysets.ts';
import { chmodSync, closeSync, existsSync, openSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import type { CounterRange, CounterSource, Proof, Wallet } from '@cashu/cashu-ts';

export interface Table<T> {
  get(key: string): T | undefined;
  has(key: string): boolean;
  /** Insert or overwrite; `expires` (unix seconds) lets prune() remove it later. */
  put(key: string, value: T, expires?: number): void;
  delete(key: string): void;
  all(): [string, T][];
  size(): number;
  /** The keys alone, and how long one value is in the database: neither reads the values into memory. */
  keys(): string[];
  bytes(key: string): number;
  /** Remove this table's rows whose `expires` has passed; returns how many. */
  prune(now?: number): number;
  /**
   * Insert only if `key` is not there yet, in one statement (INSERT … ON
   * CONFLICT DO NOTHING): true if this call inserted it. No other writer,
   * in this process or another, can come between a check and the insert.
   */
  insertNew(key: string, value: T, expires?: number): boolean;
}

/** An exclusive lease on a database (StateDb.takeLease). */
export interface Lease {
  readonly id: string;
  /** Still ours? A holder that was paused (Ctrl-Z, a sleeping computer) may find that another has taken it: ask before writing what the other may have changed. */
  held(): boolean;
  /** Let it go (and stop renewing it): another holder may take it at once. */
  release(): void;
}

/** Another holder has the lease: refused. */
export class LeaseHeld extends Error {}

/** What a lease row holds: who holds it, and when it was last renewed (unix seconds). */
interface LeaseRow {
  id: string;
  host: string;
  pid: number;
  renewed: number;
}

/** Leases held in this process, by id: does the holder still run? */
const heldHere = new Map<string, () => boolean>();

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'; // there, but not ours
  }
};

export class StateDb {
  /** Process-wide counters (scripts/bench-keyserver.ts): commits that reached the disk, and time spent writing. */
  static readonly counters = { commits: 0, writeMs: 0 };
  private readonly db: DatabaseSync;
  private readonly st: Record<'get' | 'put' | 'insertNew' | 'del' | 'all' | 'keys' | 'bytes' | 'count' | 'prune' | 'pruneNs', StatementSync>;

  private readonly groupMs: number | undefined;
  private group = false;
  private groupTimer: ReturnType<typeof setTimeout> | undefined;
  private waiters: { resolve: () => void; reject: (e: Error) => void }[] = [];

  /** `path` ':memory:' keeps nothing across restarts (tests, throwaway services). */
  constructor(readonly path: string, opts: { groupCommitMs?: number } = {}) {
    this.groupMs = opts.groupCommitMs;
    try {
      // Wallet seeds are in here. (SQLite gives its -wal and -shm files the database's own mode.)
      if (path !== ':memory:') {
        closeSync(openSync(path, 'a', 0o600));
        for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
      }
      this.db = new DatabaseSync(path);
      this.db.prepare('SELECT count(*) AS n FROM sqlite_schema').get();
    } catch (e) {
      throw new Error(`cannot open ${path}, which was left as it is: ${(e as Error).message}`, { cause: e });
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS state (
        ns TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, expires INTEGER,
        PRIMARY KEY (ns, k)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS state_expires ON state (expires) WHERE expires IS NOT NULL;
    `);
    this.st = {
      get: this.db.prepare('SELECT v FROM state WHERE ns = ? AND k = ?'),
      put: this.db.prepare('INSERT INTO state (ns, k, v, expires) VALUES (?, ?, ?, ?) ON CONFLICT (ns, k) DO UPDATE SET v = excluded.v, expires = excluded.expires'),
      insertNew: this.db.prepare('INSERT INTO state (ns, k, v, expires) VALUES (?, ?, ?, ?) ON CONFLICT (ns, k) DO NOTHING'),
      del: this.db.prepare('DELETE FROM state WHERE ns = ? AND k = ?'),
      all: this.db.prepare('SELECT k, v FROM state WHERE ns = ? ORDER BY k'),
      keys: this.db.prepare('SELECT k FROM state WHERE ns = ?'),
      bytes: this.db.prepare('SELECT octet_length(v) AS n FROM state WHERE ns = ? AND k = ?'),
      count: this.db.prepare('SELECT count(*) AS n FROM state WHERE ns = ?'),
      prune: this.db.prepare('DELETE FROM state WHERE expires IS NOT NULL AND expires < ?'),
      pruneNs: this.db.prepare('DELETE FROM state WHERE ns = ? AND expires IS NOT NULL AND expires < ?'),
    };
  }

  table<T>(ns: string): Table<T> {
    const { st } = this;
    return {
      get: (k) => {
        const row = st.get.get(ns, k) as { v: string } | undefined;
        return row ? (JSON.parse(row.v) as T) : undefined;
      },
      has: (k) => st.get.get(ns, k) !== undefined,
      put: (k, v, expires) => this.timed(() => st.put.run(ns, k, JSON.stringify(v), expires ?? null)),
      delete: (k) => this.timed(() => st.del.run(ns, k)),
      all: () => (st.all.all(ns) as { k: string; v: string }[]).map((r) => [r.k, JSON.parse(r.v) as T]),
      keys: () => (st.keys.all(ns) as { k: string }[]).map((r) => r.k),
      bytes: (k) => (st.bytes.get(ns, k) as { n: number } | undefined)?.n ?? 0,
      size: () => (st.count.get(ns) as { n: number }).n,
      prune: (now = Math.floor(Date.now() / 1000)) => {
        let n = 0;
        this.timed(() => (n = Number(st.pruneNs.run(ns, now).changes)));
        return n;
      },
      insertNew: (k, v, expires) => {
        let n = 0;
        this.timed(() => (n = Number(st.insertNew.run(ns, k, JSON.stringify(v), expires ?? null).changes)));
        return n === 1;
      },
    };
  }

  /**
   * Take the exclusive lease `name` on this database, or throw LeaseHeld if
   * another holder has it and still runs. A lease row names its holder (a
   * random id, the host and the process id) and when it was last renewed;
   * the holder renews it every `ttlSec / 3` while it runs. A holder counts
   * as gone, and its lease is taken over, when:
   *   - it was not renewed for `ttlSec` (a crash anywhere, or a holder on
   *     another host that stopped);
   *   - on this host, its process is gone (a crash: taken over at once);
   *   - in this process, its `alive` says it stopped (or it was released).
   * `onLost`: another holder took it over (this one was taken for gone): stop.
   * Throws LeaseHeld too if the database stays locked by another writer.
   */
  async takeLease(name: string, o: { alive?: () => boolean; ttlSec?: number; onLost?: () => void } = {}): Promise<Lease> {
    const ttl = o.ttlSec ?? 30;
    const t = this.table<LeaseRow>('lease');
    const id = randomBytes(16).toString('hex');
    const me = (): LeaseRow => ({ id, host: hostname(), pid: process.pid, renewed: Math.floor(Date.now() / 1000) });
    const live = (r: LeaseRow) => {
      if (Math.floor(Date.now() / 1000) - r.renewed > ttl) return false;
      if (r.host !== hostname()) return true;
      if (r.pid !== process.pid) return pidAlive(r.pid);
      return heldHere.get(r.id)?.() ?? false;
    };
    /** The row as first seen, and since when by this process's own clock: numbers of processes are given again after a start of the machine, and its clock may be behind. */
    let same: { row: string; since: number } | undefined;
    for (let tries = 0; ; tries++) {
      try {
        const held = this.atomic(() => {
          const r = t.get(name);
          if (r && r.id !== id && live(r) && !(same?.row === JSON.stringify(r) && performance.now() - same.since > ttl * 1000)) return r;
          t.put(name, me());
          return undefined;
        });
        if (held && held.host === hostname() && held.pid !== process.pid) {
          // Seen to be renewed: it runs. Not for as long as a lease is good for: nobody has it.
          const row = JSON.stringify(held);
          same ??= { row, since: performance.now() };
          if (same.row === row) {
            tries = 0;
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
        }
        if (held) throw new LeaseHeld(`another holder has the lease "${name}" on ${this.path} (process ${held.pid} on ${held.host}, renewed ${Math.floor(Date.now() / 1000) - held.renewed} s ago)`);
        break;
      } catch (e) {
        // Locked by another connection's write (another process, say): wait a little, then refuse.
        if (e instanceof LeaseHeld || !/locked|busy/i.test((e as Error).message) || tries >= 40) throw e instanceof LeaseHeld ? e : new LeaseHeld(`${this.path} stays locked by another writer: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    this.commitGroup(); // on disk now: another process sees it
    let released = false;
    heldHere.set(id, () => !released && (o.alive?.() ?? true));
    const stop = () => {
      released = true;
      clearInterval(timer);
      heldHere.delete(id);
    };
    const timer = setInterval(() => {
      // A holder that stopped (o.alive) is not renewed: after `ttlSec`, another process may take over.
      if (o.alive && !o.alive()) return;
      try {
        const lost = this.atomic(() => {
          if (t.get(name)?.id !== id) return true;
          t.put(name, me());
          return false;
        });
        if (lost) {
          stop();
          o.onLost?.();
        }
      } catch {
        // Busy or closed: try again at the next renewal.
      }
    }, (ttl * 1000) / 3);
    timer.unref();
    return {
      id,
      held: () => !released && t.get(name)?.id === id,
      release: () => {
        if (released) return;
        stop();
        if (!this.db.isOpen) return;
        this.atomic(() => {
          if (t.get(name)?.id === id) t.delete(name);
        });
        this.commitGroup();
      },
    };
  }

  private timed(fn: () => unknown): void {
    if (this.groupMs !== undefined && this.depth === 0) this.begin();
    const t = performance.now();
    fn();
    StateDb.counters.writeMs += performance.now() - t;
    if (this.depth === 0 && !this.group) StateDb.counters.commits++;
  }

  /** Group commit: open the shared transaction if none is open, and schedule its commit. */
  private begin() {
    if (this.group) return;
    this.db.exec('BEGIN IMMEDIATE');
    this.group = true;
    this.groupTimer = setTimeout(() => this.commitGroup(), this.groupMs);
  }

  /** Commit the shared transaction (one flush) and wake everyone waiting on durable(). */
  commitGroup() {
    if (this.groupTimer) clearTimeout(this.groupTimer);
    this.groupTimer = undefined;
    const waiters = this.waiters;
    this.waiters = [];
    if (!this.group) {
      waiters.forEach((w) => w.resolve());
      return;
    }
    this.group = false;
    const t = performance.now();
    try {
      this.db.exec('COMMIT');
    } catch (e) {
      // The writes are lost: nothing that waited on them may go out.
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      waiters.forEach((w) => w.reject(e as Error));
      return;
    }
    StateDb.counters.writeMs += performance.now() - t;
    StateDb.counters.commits++;
    waiters.forEach((w) => w.resolve());
  }

  /** Resolves once every write made so far is on disk (at once without group commit). */
  durable(): Promise<void> {
    if (!this.group) return Promise.resolve();
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  private depth = 0;
  /** Run several writes as one: all of them reach the disk, or none. Nests (inner calls join the outer one). */
  atomic<R>(fn: () => R): R {
    if (this.depth > 0) {
      this.depth++;
      try {
        return fn();
      } finally {
        this.depth--;
      }
    }
    this.depth = 1;
    try {
      return this.run(fn);
    } finally {
      this.depth = 0;
    }
  }

  private run<R>(fn: () => R): R {
    if (this.groupMs !== undefined) {
      // Inside the shared transaction: a savepoint keeps all-or-nothing; the group commit flushes it.
      this.begin();
      this.db.exec('SAVEPOINT atomic');
      try {
        const r = fn();
        this.db.exec('RELEASE atomic');
        return r;
      } catch (e) {
        this.db.exec('ROLLBACK TO atomic');
        this.db.exec('RELEASE atomic');
        throw e;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      const t = performance.now();
      this.db.exec('COMMIT');
      StateDb.counters.writeMs += performance.now() - t;
      StateDb.counters.commits++;
      return r;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* a commit that failed (the disk is full) has rolled back already */
      }
      throw e;
    }
  }

  /**
   * The same database with every table name prefixed, so several wallets or
   * channel receivers (one per mint) can share one file without seeing each
   * other's rows. Transactions, group commit and durable() stay shared.
   */
  scoped(prefix: string): StateDb {
    if (!prefix) return this;
    return new Proxy(this, {
      get: (target, prop) => {
        if (prop === 'table') return <T>(ns: string) => target.table<T>(prefix + ns);
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
  }

  /** Remove rows whose `expires` has passed. */
  prune(now = Math.floor(Date.now() / 1000)): number {
    return Number(this.st.prune.run(now).changes);
  }

  close() {
    if (this.db.isOpen && this.group) this.commitGroup();
    if (this.db.isOpen) this.db.close();
  }
}

/**
 * Deterministic ecash secrets (NUT-13) for a service's own wallet, so a crash
 * between the mint answering a swap and the new proofs being saved loses
 * nothing: the outputs can be derived again and their signatures fetched
 * from the mint (NUT-09). The seed and the counters live in `db`.
 *
 * `saved` marks, per keyset, the counter below which every output's proofs
 * are known to be stored. Call markSaved() after storing proofs, and
 * recover() at start-up. Wallet operations must run one at a time, or a
 * later save could mark an earlier, unsaved operation's outputs as saved.
 */
export function deterministicWallet(db: StateDb) {
  const meta = db.table<string>('wallet-seed');
  let seedHex = meta.get('seed');
  if (!seedHex) meta.put('seed', (seedHex = randomBytes(64).toString('hex')));
  const next = db.table<number>('counter-next');
  const saved = db.table<number>('counter-saved');
  /** Counters of swaps whose outcome is not known (their answer was lost), so that saving later ones does not pass over them. */
  const lost = db.table<{ keysetId: string; start: number; count: number; at: number; joined?: boolean }>('counter-lost');
  /** Of those, the ones whose proofs are about to be saved. */
  const settled = new Set<string>();
  /** When each of them is asked for again. */
  const asked = new Map<string, { times: number; next: number }>();
  /** What cashu-ts has sent again by itself, now and at each `counters()`. */
  const resends = new Resends();
  const resentAt = new WeakMap<object, number>();
  /** Swaps the mint did whose proofs could not be written (a full disk): how far, per keyset. On record as lost as soon as anything can be written. */
  const failed = new Map<string, number>();
  /** (In a transaction.) As `recover` does at a start: later saves do not pass over them. */
  const failedOnRecord = () => {
    for (const [keysetId, n] of failed) {
      const from = saved.get(keysetId) ?? 0;
      if (n <= from) continue;
      lost.put(`${keysetId}:${from}`, { keysetId, start: from, count: n - from, at: Date.now() });
      saved.put(keysetId, n);
    }
  };
  const counterSource: CounterSource = {
    // Each reservation is on disk before the wallet sends the outputs to the mint.
    reserve: async (keysetId: string, n: number): Promise<CounterRange> => {
      const r = db.atomic(() => {
        const start = next.get(keysetId) ?? 0;
        if (n > 0) next.put(keysetId, start + n);
        return { start, count: n };
      });
      await db.durable();
      return r;
    },
    reserveAt: async (keysetId: string, start: number, count: number): Promise<CounterRange> => {
      db.atomic(() => {
        const cur = next.get(keysetId) ?? 0;
        if (start < cur) throw new Error(`counter ${start} already issued for keyset ${keysetId}`);
        next.put(keysetId, start + count);
      });
      await db.durable();
      return { start, count };
    },
    advanceToAtLeast: async (keysetId: string, minNext: number) => {
      db.atomic(() => {
        if ((next.get(keysetId) ?? 0) < minNext) next.put(keysetId, minNext);
      });
      await db.durable();
    },
    snapshot: async () => Object.fromEntries(next.all()),
    setNext: async (keysetId: string, n: number) => {
      next.put(keysetId, n);
      await db.durable();
    },
  };
  return {
    options: { bip39seed: Uint8Array.from(Buffer.from(seedHex, 'hex')), counterSource, secretsPolicy: 'deterministic' as const, logger: resends },
    /** Everything reserved so far has been stored. */
    markSaved: () => {
      db.atomic(() => {
        failedOnRecord();
        next.all().forEach(([k, v]) => saved.put(k, v));
        for (const k of settled) lost.delete(k);
      });
      settled.clear();
      failed.clear();
    },
    /** Proofs of a swap could not be written (a full disk). Call it when that write has failed. */
    notSaved: () => {
      for (const [k, n] of next.all()) if (n > (saved.get(k) ?? 0)) failed.set(k, n);
    },
    /**
     * A swap begun at counters `at` (`counters`) failed with `e`. Refused by
     * the mint: it signed nothing. Any other failure, or one that was sent
     * more than once: it may have carried the swap out, or may yet, and its
     * answer is lost. Its outputs are asked for now, to be stored and
     * markSaved; if the mint does not answer, or has not signed them yet, they
     * are on record and `recover` asks again (review 55, M4).
     */
    async afterFailure(wallet: Wallet, at: Record<string, number>, e: unknown): Promise<Proof[]> {
      const { code: said, status } = (e ?? {}) as { code?: number; status?: number };
      const refusedWith = refusedByMint(e) ? (said ?? (status === 400 ? 0 : -1)) : undefined;
      // (An error of the mint's own, or a proxy's 4xx, is about the last try only. Any other code says that this swap is
      // none it will take, so it took none before.)
      const code = (refusedWith === 0 || refusedWith === -1) && resends.n !== resentAt.get(at) ? undefined : refusedWith;
      // Spent or signed already (11001, 11003): perhaps by this very request, sent before (cashu-ts sends it again when the
      // line fails). The mint can say so now. Pending (11002, 11004): not decided yet, like a lost answer.
      // So with a quote issued already (20002).
      // So with a 400 without a code: Nutshell answers that to any error, also to one after the swap.
      const finished = code === 11001 || code === 11003 || code === 20002 || code === 0;
      const holes = next.all().filter(([k, n]) => n > (at[k] ?? 0)).map(([keysetId, n]) => ({ keysetId, start: at[keysetId] ?? 0, count: n - (at[keysetId] ?? 0), at: Date.now() }));
      /** Nothing was signed for these: nothing to look for at the next start (unless something before them is still open). */
      const nothing = (h: (typeof holes)[number]) => (saved.get(h.keysetId) ?? 0) === h.start && saved.put(h.keysetId, h.start + h.count);
      if (code !== undefined && !finished) {
        db.atomic(() => holes.forEach(nothing));
        return [];
      }
      const key = (h: (typeof holes)[number]) => `${h.keysetId}:${h.start}`;
      /** On record; joined to the one it touches, so that many failures cost the mint one question. True if it has a row of its own. */
      const record = (h: (typeof holes)[number]) => {
        const [k, x] = lost.all().find(([, x]) => x.keysetId === h.keysetId && x.start + x.count === h.start && x.count < 400) ?? [];
        if (!k || !x) return lost.put(key(h), h), true;
        lost.put(k, { ...x, count: x.count + h.count, at: h.at, joined: true });
        asked.delete(k);
        return false;
      };
      const own = new Set<string>();
      if (!finished) db.atomic(() => holes.forEach((h) => record(h) && own.add(key(h))));
      const found: Proof[] = [];
      for (const h of holes) {
        const got = await this.recoverRange(wallet, new Set(), h.keysetId, h.start, h.count).catch(() => undefined);
        if (finished) db.atomic(() => (got ? !got.length && nothing(h) : record(h)));
        else if (got?.length && own.has(key(h))) settled.add(key(h));
        found.push(...(got ?? []));
      }
      return found;
    },
    /**
     * Outputs reserved but never marked saved: ask the mint for their
     * signatures, keep those still unspent and not already in `have`.
     */
    /** Restore exactly these outputs (e.g. one melt's change), keeping those unspent and not in `have`. */
    async recoverRange(wallet: Wallet, have: Set<string>, keysetId: string, start: number, count: number): Promise<Proof[]> {
      if (count <= 0) return [];
      const { proofs } = await wallet.restore(start, count, { keysetId });
      const fresh = proofs.filter((p) => !have.has(p.secret));
      if (!fresh.length) return [];
      const states = await wallet.checkProofsStates(fresh);
      return fresh.filter((_, i) => states[i]?.state === 'UNSPENT');
    },
    /**
     * Ask the mint for the outputs of swaps whose answers were lost, each
     * again after a growing pause, three at most (or `all` now): someone may be waiting for this wallet. The proofs found are to be
     * stored and markSaved. Like any use of this wallet, one at a time.
     */
    async askAgain(wallet: Wallet, have: Set<string>, all = false): Promise<Proof[]> {
      const found: Proof[] = [];
      let n = 0;
      if (failed.size) (db.atomic(failedOnRecord), failed.clear());
      for (const [k, h] of lost.all()) {
        if (!all && n === 3) break;
        const t = asked.get(k) ?? { times: 0, next: 0 };
        if (settled.has(k) || (!all && Date.now() < t.next)) continue;
        n++;
        asked.set(k, { times: t.times + 1, next: Date.now() + Math.min(15_000 * 2 ** t.times, 3_600_000) });
        const got = await this.recoverRange(wallet, have, h.keysetId, h.start, h.count).catch(() => undefined);
        if (!got) continue; // (no answer: it stays on record)
        found.push(...got);
        // (Of several swaps in one row, some may be found later than others: it stays for its day.)
        if (got.length && !h.joined) settled.add(k);
        else if (Date.now() - h.at > 86_400_000) (lost.delete(k), asked.delete(k)); // the mint never signed them, or they are ours already
      }
      return found;
    },
    /** On record as lost, to be asked for (`askAgain`): these outputs, or all from these counters on. */
    lostSince: (x: { keysetId: string; start: number; count: number } | Record<string, number>) => {
      const ranges = typeof x.keysetId === 'string' ? [x as { keysetId: string; start: number; count: number }] : next.all().map(([keysetId, n]) => ({ keysetId, start: (x as Record<string, number>)[keysetId] ?? 0, count: n - ((x as Record<string, number>)[keysetId] ?? 0) }));
      for (const h of ranges) if (h.count > 0) lost.put(`${h.keysetId}:${h.start}`, { keysetId: h.keysetId, start: h.start, count: h.count, at: Date.now() });
    },
    /** Has a request been sent again by itself since `at` (`counters`)? */
    resentSince: (at: Record<string, number>) => resends.n !== resentAt.get(at),
    /** Swaps whose outcome is not known yet. */
    unsure: () => lost.size() + failed.size,
    /** The next counter per keyset now (record it before an operation whose outputs may need restoring later). */
    counters: (): Record<string, number> => {
      const at = Object.fromEntries(next.all());
      resentAt.set(at, resends.n);
      return at;
    },
    /**
     * `since`: restore from these counters instead of the last saved ones.
     * Needed for outputs whose answer is still pending (a melt's change)
     * while later operations are saved past them.
     */
    async recover(wallet: Wallet, have: Set<string>, since?: Record<string, number>): Promise<Proof[]> {
      const found: Proof[] = [];
      if (!since) {
        // What the last run left unsaved goes on record as lost first: should the mint not answer now, saving later outputs does not pass over it.
        db.atomic(() => {
          for (const [keysetId, n] of next.all()) {
            const from = saved.get(keysetId) ?? 0;
            if (n <= from) continue;
            lost.put(`${keysetId}:${from}`, { keysetId, start: from, count: n - from, at: Date.now() });
            saved.put(keysetId, n);
          }
          // (Ranges that touch are asked for together.)
          let last: { keysetId: string; start: number; count: number; at: number; joined?: boolean } | undefined;
          for (const [, h] of lost.all().sort(([, a], [, b]) => (a.keysetId < b.keysetId ? -1 : a.keysetId > b.keysetId ? 1 : a.start - b.start))) {
            if (last && last.keysetId === h.keysetId && h.start <= last.start + last.count && last.count < 400) {
              lost.delete(`${h.keysetId}:${h.start}`);
              last = { ...last, count: Math.max(last.count, h.start + h.count - last.start), at: Math.max(last.at, h.at), joined: true };
              lost.put(`${last.keysetId}:${last.start}`, last);
            } else last = h;
          }
        });
        return this.askAgain(wallet, have, true);
      }
      for (const [keysetId, n] of next.all()) {
        const from = since[keysetId] ?? 0;
        if (n <= from) continue;
        const { proofs } = await wallet.restore(from, n - from, { keysetId });
        const fresh = proofs.filter((p) => !have.has(p.secret));
        if (fresh.length) {
          const states = await wallet.checkProofsStates(fresh);
          found.push(...fresh.filter((_, i) => states[i]?.state === 'UNSPENT'));
        }
      }
      return found;
    },
  };
}
