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
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import type { CounterRange, CounterSource, Proof, Wallet } from '@cashu/cashu-ts';

export interface Table<T> {
  get(key: string): T | undefined;
  has(key: string): boolean;
  /** Insert or overwrite; `expires` (unix seconds) lets prune() remove it later. */
  put(key: string, value: T, expires?: number): void;
  delete(key: string): void;
  all(): [string, T][];
  size(): number;
  /** Remove this table's rows whose `expires` has passed; returns how many. */
  prune(now?: number): number;
}

export class StateDb {
  /** Process-wide counters (scripts/bench-keyserver.ts): commits that reached the disk, and time spent writing. */
  static readonly counters = { commits: 0, writeMs: 0 };
  private readonly db: DatabaseSync;
  private readonly st: Record<'get' | 'put' | 'del' | 'all' | 'count' | 'prune' | 'pruneNs', StatementSync>;

  private readonly groupMs: number | undefined;
  private group = false;
  private groupTimer: ReturnType<typeof setTimeout> | undefined;
  private waiters: { resolve: () => void; reject: (e: Error) => void }[] = [];

  /** `path` ':memory:' keeps nothing across restarts (tests, throwaway services). */
  constructor(readonly path: string, opts: { groupCommitMs?: number } = {}) {
    this.groupMs = opts.groupCommitMs;
    this.db = new DatabaseSync(path);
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
      del: this.db.prepare('DELETE FROM state WHERE ns = ? AND k = ?'),
      all: this.db.prepare('SELECT k, v FROM state WHERE ns = ? ORDER BY k'),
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
      size: () => (st.count.get(ns) as { n: number }).n,
      prune: (now = Math.floor(Date.now() / 1000)) => {
        let n = 0;
        this.timed(() => (n = Number(st.pruneNs.run(ns, now).changes)));
        return n;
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
      this.db.exec('ROLLBACK');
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
    options: { bip39seed: Uint8Array.from(Buffer.from(seedHex, 'hex')), counterSource, secretsPolicy: 'deterministic' as const },
    /** Everything reserved so far has been stored. */
    markSaved: () => db.atomic(() => next.all().forEach(([k, v]) => saved.put(k, v))),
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
    /** The next counter per keyset now (record it before an operation whose outputs may need restoring later). */
    counters: (): Record<string, number> => Object.fromEntries(next.all()),
    /**
     * `since`: restore from these counters instead of the last saved ones.
     * Needed for outputs whose answer is still pending (a melt's change)
     * while later operations are saved past them.
     */
    async recover(wallet: Wallet, have: Set<string>, since?: Record<string, number>): Promise<Proof[]> {
      const found: Proof[] = [];
      for (const [keysetId, n] of next.all()) {
        const from = since ? (since[keysetId] ?? 0) : (saved.get(keysetId) ?? 0);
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
