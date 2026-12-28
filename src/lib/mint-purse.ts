/**
 * What a key server holds at one mint (GAPS P6): its redeemed ecash (the
 * purse), locked proofs accepted offline and not yet redeemed, and the
 * wallet that talks to that mint. A key server that accepts several mints
 * keeps one MintPurse per mint, so each mint's ecash stays separate and
 * each balance is known.
 *
 * All of it is in the key server's StateDb. The first (primary) mint uses
 * the table names the key server always used, so existing state files keep
 * working; every other mint's tables are prefixed with `mint:<id>:`.
 * Secrets are deterministic per purse (NUT-13), so outputs of a swap whose
 * answer was lost are recovered from the mint at start-up (NUT-09).
 *
 * Moving value to another mint is a NUT-05 melt here paying a NUT-04 mint
 * quote there. Every step is recorded before the mint is asked, so a crash
 * at any point is resumed by resumeMoves().
 */
import { SWAP_PROOFS, inSwaps, keysetRefused, onlyEcash, onceMintAnswers } from './keysets.ts';
import { SPACED_MS, mayAskMint, restMs, swapInHalves } from './mint-manners.ts';
import { randomBytes } from 'node:crypto';
import { HttpResponseError, MeltQuoteState, MintOperationError, MintQuoteState, NetworkError, OutputData, StaleKeysetError, Wallet, deserializeProofs, getEncodedToken, serializeProofs, type P2PKOptions, type Proof, type SerializedOutputData, RateLimitError } from '@cashu/cashu-ts';
import { StateDb, deterministicWallet } from './state-db.ts';
import { lockExpiry } from './locked.ts';
import { restoreOwnOutputs } from './spilman/settle.ts';
import { mintId, normalizeMint } from './multi-mint.ts';

const sum = (ps: Proof[]) => ps.reduce((t, p) => t + p.amount.toNumber(), 0);

/** Counters a purse updates (the key server's stats object). */
export interface PurseStats {
  earned: number;
  mintRedemptions: number;
  mintMoves: number;
  moveFees: number;
}

export interface PurseHooks {
  log: (msg: string) => void;
  stats: PurseStats;
  /** Called with every batch of proofs redeemed (e.g. to append them to an earnings file). */
  onRedeemed?: (proofs: Proof[]) => Promise<void> | void;
  /** TEST ONLY: returns true once to fail right after the mint answers a redemption, before saving. */
  crashNow?: () => boolean;
  /** TEST ONLY: the next swap is carried out and its answer lost, as on a reset connection. */
  answerLost?: () => boolean;
  /** TEST ONLY: awaited after a move's proofs leave the purse, just before the melt (e.g. to freeze the payee's node). */
  beforeMelt?: () => Promise<void> | void;
}

/** One move between mints, as recorded before each step. */
interface MoveRecord {
  from: string;
  to: string;
  amount: number;
  mintQuote: string;
  meltQuote: string;
  /** The proofs given to the melt (taken out of the purse when the record was written). */
  proofs: string[];
  state: 'melting' | 'minting' | 'done' | 'failed';
  fee?: number;
  detail?: string;
  at: number;
  /** The NUT-13 counters reserved for the melt's change outputs (NUT-08 blanks): restored exactly, after a crash. */
  change?: { keysetId: string; start: number; count: number };
  /**
   * The counters when the move was recorded: a fallback for a crash in the
   * moment between reserving the change outputs and recording them. It may
   * also pick up later outputs the purse handed out and are still unspent.
   */
  counters?: Record<string, number>;
}

export interface PurseMoveResult {
  state: 'moved' | 'failed' | 'pending';
  amount: number;
  fee: number;
  detail?: string;
}

/** Where the ecash of `url` is in a key server's database, unless its tables are those without a prefix. */
export const tablesOf = (db: StateDb, url: string) => db.scoped(`mint:${mintId(url)}:`);

/**
 * Proofs of keysets that this mint does not have go to a table of their own (one of them would otherwise make every sum
 * over the purse fail, and with it every payout), and come back once it has them.
 */
function setAside(db: StateDb, wallet: Wallet, tell: (n: number, amount: number) => void) {
  const aside = db.table<{ of: string; proof: string }>('unknown-keyset');
  const knows = (v: string) => {
    try {
      return wallet.getFeesForProofs(deserializeProofs([v])), true;
    } catch {
      return false;
    }
  };
  const strange: string[] = [];
  db.atomic(() => {
    for (const [k, { of, proof }] of aside.all()) if (knows(proof)) db.table<string>(of).put(k, proof), aside.delete(k);
    for (const of of ['purse', 'locked-queue'])
      for (const [k, proof] of db.table<string>(of).all()) if (!knows(proof)) strange.push(proof), aside.put(k, { of, proof }), db.table(of).delete(k);
  });
  if (strange.length) tell(strange.length, sum(deserializeProofs(strange)));
}

export class MintPurse {
  readonly id: string;
  private chain: Promise<unknown> = Promise.resolve();
  private proofs: Proof[];
  private queue: Proof[];
  private readonly purseT;
  private readonly queueT;

  private constructor(
    readonly url: string,
    readonly unit: string,
    readonly primary: boolean,
    /** The key server's database, scoped to this mint's tables. */
    readonly db: StateDb,
    readonly wallet: Wallet,
    private readonly dw: ReturnType<typeof deterministicWallet>,
    private readonly hooks: PurseHooks,
    /** Of all purses together. */
    private readonly shared: StateDb,
  ) {
    this.id = mintId(url);
    this.purseT = db.table<string>('purse');
    this.queueT = db.table<string>('locked-queue');
    this.proofs = deserializeProofs(this.purseT.all().map(([, v]) => v));
    this.queue = onlyEcash(deserializeProofs(this.queueT.all().map(([, v]) => v)));
  }

  /** Open the purse for `mintUrl` in `db` (`primary`: the tables without a prefix are this mint's) and recover anything a crash left unsaved. */
  static async open(db: StateDb, mintUrl: string, opts: { unit: string; primary: boolean; hooks: PurseHooks; /** Fail at once if the mint does not answer, instead of waiting for it. */ noWait?: boolean }): Promise<MintPurse> {
    const url = normalizeMint(mintUrl);
    const sdb = opts.primary ? db : db.scoped(`mint:${mintId(url)}:`);
    const dw = deterministicWallet(sdb);
    const wallet = new Wallet(url, { unit: opts.unit, ...dw.options });
    await (opts.noWait ? wallet.loadMint() : onceMintAnswers(() => wallet.loadMint(), opts.hooks.log));
    setAside(sdb, wallet, (n, amount) => opts.hooks.log(`error: ${n} proofs (${amount} ${opts.unit}) are not of any keyset of ${url}: another mint's, perhaps the one named here before. They are kept aside, and count again if a mint here knows them`));
    const p = new MintPurse(url, opts.unit, opts.primary, sdb, wallet, dw, opts.hooks, db);
    const recovered = await dw.recover(wallet, new Set(p.proofs.map((x) => x.secret)));
    if (dw.unsure() && !recovered.length) opts.hooks.log(`an earlier swap at ${url} may have been carried out without our hearing of it: the mint will be asked again`);
    if (recovered.length) {
      await p.dropSpent(recovered); // (what that swap spent is still in the purse)
      opts.hooks.log(`recovered ${sum(recovered)} ${opts.unit} at ${url} the mint had paid us but we had not saved (NUT-09 restore)`);
    }
    return p;
  }

  /** Wallet operations one at a time (see deterministicWallet). */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => undefined);
    return p;
  }

  /** Resolves once no operation is queued or running (a service closing waits for it before its db closes). */
  async idle(): Promise<void> {
    for (let c = this.chain; ; c = this.chain) {
      await c;
      if (c === this.chain) return;
    }
  }

  /** Is this proof of one of this mint's keysets? */
  knows(p: Pick<Proof, 'id'>): boolean {
    try {
      return this.wallet.getFeesForProofs([p as Proof]), true;
    } catch {
      return false;
    }
  }

  /** Redeemed ecash held here. */
  get balance(): number {
    return sum(this.proofs);
  }
  /** Locked proofs accepted offline, not yet redeemed. */
  get pending(): number {
    return sum(this.queue);
  }
  get pendingCount(): number {
    return this.queue.length;
  }
  /** Everything this mint holds for us (what we lose if it fails). */
  get held(): number {
    return this.balance + this.pending;
  }
  get purse(): readonly Proof[] {
    return this.proofs;
  }

  /** Replace the purse, with `also` in the same transaction, and mark every reserved output saved. */
  private commit(proofs: Proof[], also?: () => void) {
    const next = [...new Map(proofs.map((p) => [p.secret, p])).values()]; // (each once, also when it was both answered and asked for)
    try {
      this.db.atomic(() => {
        for (const [k] of this.purseT.all()) this.purseT.delete(k);
        serializeProofs(next).forEach((v, i) => this.purseT.put(next[i]!.secret, v));
        also?.();
        this.dw.markSaved();
      });
    } catch (e) {
      // Not written (the disk is full): the mint is asked for them once something can be. A later save would mark these as saved.
      this.dw.notSaved();
      throw e;
    }
    this.proofs = next;
  }

  /**
   * Redeem a token or proofs at this mint (one swap) into the purse. `income: false`: our own money coming back (a
   * fee token taken back), not counted as earned nor written to the earnings file.
   */
  redeem(token: Parameters<Wallet['receive']>[0], privkey?: string | string[], opts: { income?: boolean } = {}): Promise<number> {
    return this.serial(async () => {
      mayAskMint(this.url, typeof token === 'string');
      this.hooks.stats.mintRedemptions++;
      let at = this.dw.counters();
      const answered = async () => {
        const got = await this.wallet.receive(token, privkey ? { privkey } : undefined);
        if (this.hooks.answerLost?.()) throw new Error('simulated: the mint carried the swap out and its answer was lost');
        return got;
      };
      const received = await answered().catch((e) => {
        // The mint has changed its keyset: nothing was signed, and the wallet has read the new one.
        if (e instanceof StaleKeysetError && e.repaired) return answered();
        throw e;
      }).catch(async (e) => {
        for (let i = 0; ; i++) {
          const found = await this.dw.afterFailure(this.wallet, at, e);
          // Spent or signed before (11001, 11003), and not by a request of ours that was sent twice: what is found belongs to
          // other payments. This is an older copy of the purse, put back. It is ours all the same, but does not pay for this.
          if (e instanceof MintOperationError && (e.code === 11001 || e.code === 11003) && (!found.length || e.code === 11003 || !this.dw.resentSince(at))) {
            const state = e.code === 11001 ? 'spent' : await this.stateOf(token);
            if (state === 'spent' && found.length && this.dw.resentSince(at)) return found; // (it was this one, sent twice)
            if (found.length) {
              this.commit([...this.proofs, ...found]);
              this.hooks.log(`recovered ${sum(found)} ${this.unit} at ${this.url} that came in after this copy of the purse was made`);
            }
            if (e.code === 11001) throw e;
            if (state === 'spent') throw new MintOperationError(11001, 'Token already spent.');
            // (Still to be taken, with outputs further on: now, or at the next try.)
            if (state === 'unknown' || i >= 200) throw new NetworkError('the mint does not say what became of this payment');
            at = this.dw.counters();
            try {
              return await answered();
            } catch (again) {
              e = again;
              continue;
            }
          }
          // (Limited, but it was sent twice: the first may have been taken.)
          if (!found.length) throw e instanceof RateLimitError && this.dw.resentSince(at) ? new NetworkError(`the mint did not answer, and then: ${e.message}`) : e;
          return found;
        }
      });
      if (this.hooks.crashNow?.()) throw new Error('simulated crash after the mint answered');
      // (The mint answers: the moment to ask for what an earlier lost answer left there.)
      this.commit([...this.proofs, ...received]);
      await this.findLost();
      const amount = sum(received);
      if (opts.income === false) return amount;
      this.hooks.stats.earned += amount;
      await this.hooks.onRedeemed?.(received);
      return amount;
    });
  }

  /** Where this payment is, says the mint: 'spent' if any of its proofs is. */
  private async stateOf(token: Parameters<Wallet['receive']>[0]): Promise<'unspent' | 'spent' | 'unknown'> {
    try {
      const { proofs } = typeof token === 'string' ? this.wallet.decodeToken(token) : Array.isArray(token) ? { proofs: token } : token;
      const states = await this.wallet.checkProofsStates(proofs);
      if (states.some((x) => x.state === 'SPENT')) return 'spent';
      return states.length === proofs.length && states.every((x) => x.state === 'UNSPENT') ? 'unspent' : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  /** Ask the mint for what lost answers left there (run now and then, not only at start-up). Returns what came in. */
  recoverLost(): Promise<number> {
    if (!this.dw.unsure() || restMs(this.url)) return Promise.resolve(0);
    return this.serial(() => this.findLost());
  }
  private async findLost(all = false): Promise<number> {
    if (!this.dw.unsure()) return 0;
    const found = await this.dw.askAgain(this.wallet, new Set(this.proofs.map((p) => p.secret)), all);
    if (!found.length) return 0;
    await this.dropSpent(found);
    this.hooks.log(`recovered ${sum(found)} ${this.unit} at ${this.url} from a swap whose answer was lost (NUT-09 restore)`);
    return sum(found);
  }
  /** Take the proofs out of the purse that the mint says are spent, and put these in. */
  private async dropSpent(also: Proof[] = []): Promise<boolean> {
    const states = await this.wallet.checkProofsStates(this.proofs).catch(() => []);
    const left = this.proofs.filter((_, i) => states[i]?.state !== 'SPENT');
    const dropped = left.length < this.proofs.length;
    if (dropped || also.length) this.commit([...left, ...also]);
    return dropped;
  }

  /** Keep locked proofs accepted offline (stored before the key goes out), to redeem in a batch. */
  enqueueLocked(proofs: Proof[]) {
    this.db.atomic(() => serializeProofs(proofs).forEach((v, i) => this.queueT.put(proofs[i]!.secret, v)));
    this.queue.push(...proofs);
  }

  /** Queued proofs that the mint refused, each by itself: how often, and when it is asked again. */
  private readonly refused = new Map<string, { times: number; next: number }>();

  /**
   * Redeem every queued locked proof in one swap. Proofs the mint says are spent are dropped (redeemed before a crash, or
   * refunded). One it refuses by itself is tried ever more rarely, and dropped a day after its locktime. `last`: before a
   * stop, so one try is enough.
   */
  async flushLocked(privkey: string | string[], last = false): Promise<number> {
    const now = Date.now();
    const gone = this.queue.filter((p) => (this.refused.get(p.secret)?.times ?? 0) > 0 && lockExpiry(p.secret) + 86_400 < now / 1000);
    if (gone.length) {
      this.db.atomic(() => gone.forEach((p) => this.queueT.delete(p.secret)));
      gone.forEach((p) => this.refused.delete(p.secret));
      this.hooks.log(`error: ${gone.length} locked proofs worth ${sum(gone)} ${this.unit} were never taken by ${this.url}, and their locktime is past: dropped`);
    }
    const left = this.queue.filter((p) => !gone.includes(p));
    this.queue = left;
    if (restMs(this.url) || (now < this.nextRound && !last)) return 0;
    const due = (p: Proof) => (this.refused.get(p.secret)?.next ?? 0) <= now;
    this.queue = left.filter((p) => !due(p));
    const batch = left.filter(due);
    if (this.tooSmall(batch)) return this.queue.push(...batch), 0; // (worth no more than the mint's fee: they wait for others)
    // In another order each time, so that a good one is not refused for ever beside the same bad one.
    let amount = 0;
    let odd = false;
    const parts = inSwaps(batch.map((p) => [Math.random(), p] as const).sort((a, b) => a[0] - b[0]).map(([, p]) => p));
    for (const [i, part] of parts.entries()) {
      const r = await this.swapEach(part, privkey, !last && this.stuck >= 3, (ps) => this.db.atomic(() => ps.forEach((p) => this.queueT.delete(p.secret))));
      amount += r.amount;
      odd ||= r.odd;
      try {
        if (r.spent.length) this.db.atomic(() => r.spent.forEach((p) => this.queueT.delete(p.secret)));
      } catch (e) {
        this.hooks.log(`error: ${(e as Error).message}`); // (the next start finds them spent)
      }
      r.done.forEach((p) => this.refused.delete(p.secret));
      if (r.error) this.hooks.log(`error: batch redemption at ${this.url} failed${r.spent.length ? ` (${r.spent.length} proofs already spent, dropped)` : ''}: ${r.error.message}`);
      for (const p of [...r.refused, ...r.alone]) {
        const times = (this.refused.get(p.secret)?.times ?? 0) + 1;
        this.refused.set(p.secret, { times, next: r.alone.includes(p) ? 0 : Date.now() + Math.min(60_000 * 2 ** times, 86_400_000) });
      }
      this.queue.push(...r.left, ...r.alone, ...r.refused);
      // (Nothing came in, for no reason of the payments': the others would fare no better now.)
      if (r.left.length && !r.amount) {
        this.queue.push(...parts.slice(i + 1).flat());
        break;
      }
    }
    this.stuck = odd && !amount ? this.stuck + 1 : 0;
    this.nextRound = this.stuck > 3 ? now + SPACED_MS : 0;
    return amount;
  }
  private tooSmall = (ps: Proof[]) => sum(ps) <= this.wallet.getFeesForProofs(ps).toNumber();
  /** Rounds in a row that brought nothing for no reason of the payments' while the mint answered other questions (`odd`, mint-manners.ts): one of the queue, and of what others hold for us. */
  private stuck = 0;
  private stuckEach = 0;
  private nextRound = 0;
  private swapEach(proofs: Proof[], privkey: string | string[], odd: boolean, took?: (ps: Proof[]) => void) {
    return swapInHalves(proofs, {
      odd,
      states: (ps) => this.wallet.checkProofsStates(ps),
      swap: async (ps) => {
        const amount = await this.redeem(ps, privkey);
        took?.(ps);
        if (took) this.hooks.log(`redeemed ${ps.length} locked proofs at ${this.url} in one swap: +${amount} ${this.unit}`);
        return amount;
      },
    });
  }

  /**
   * Redeem proofs from someone we cannot trust to have checked them: together, or in halves when the mint refuses that,
   * so that one it will not take holds up no other. Returns what came in, and the proofs that are done with (redeemed,
   * or spent) and refused; the rest were not decided.
   */
  async redeemEach(proofs: Proof[], privkey: string | string[]): Promise<{ amount: number; done: Proof[]; refused: Proof[] }> {
    const all = { amount: 0, done: [] as Proof[], refused: [] as Proof[] };
    if (!proofs.length || this.tooSmall(proofs)) return all;
    let odd = false;
    for (const part of inSwaps(proofs)) {
      const r = await this.swapEach(part, privkey, this.stuckEach >= 3);
      all.amount += r.amount;
      all.done.push(...r.done);
      all.refused.push(...r.refused);
      odd ||= r.odd;
      if (r.left.length && !r.amount) break;
    }
    this.stuckEach = odd && !all.amount ? this.stuckEach + 1 : 0;
    return all;
  }

  /** Small proofs into larger ones, if there are more than a mint takes in one payment. (Within `serial`.) */
  private async tidy(): Promise<void> {
    while (this.proofs.length > 2 * SWAP_PROOFS) {
      const small = [...this.proofs].sort((a, b) => a.amount.toNumber() - b.amount.toNumber()).slice(0, SWAP_PROOFS);
      if (this.tooSmall(small)) return;
      const at = this.dw.counters();
      const got = await this.wallet.receive(small).catch(async (e) => {
        const found = await this.dw.afterFailure(this.wallet, at, e);
        // Refused for proofs that an earlier swap spent, whose answer never came: they go, and the others are put together.
        if (!found.length && !(await this.dropSpent())) throw e;
        return found;
      });
      if (!got.length) {
        await this.findLost(true);
        continue;
      }
      this.commit([...this.proofs.filter((p) => !small.includes(p)), ...got]);
      if (got.length >= small.length) return;
    }
  }

  /**
   * Pay `amount` out of the purse as a token (optionally P2PK-locked), the
   * swap fee included. `also` runs in the same transaction as the purse
   * update (e.g. recording what was paid); if it throws, its writes are
   * undone and payOut throws, with the purse's change kept and the token
   * not returned. Returns undefined if the purse cannot cover it.
   *
   * With a lock, the outputs are on record before the mint sees them: only
   * the payee can spend them, so one whose answer was lost (or that `also`
   * refused) is what the next payout to that key hands out, at its own
   * amount (`also` is told which). If the mint has not signed them yet, it is
   * asked for the same ones again: it may still be at work on the first try,
   * and would then pay twice.
   */
  payOut(amount: number, opts: { lock?: P2PKOptions; also?: (token: string, amount: number) => void } = {}): Promise<string | undefined> {
    return this.serial(async () => {
      const made = this.db.table<{ amount: number; outputs: SerializedOutputData[] }>('payouts-made');
      const to = opts.lock && JSON.stringify(opts.lock.pubkey);
      const before = to ? made.get(to) : undefined;
      if (to && before) {
        mayAskMint(this.url);
        const proofs = await restoreOwnOutputs(this.wallet, before.outputs);
        if (proofs) {
          await this.findLost(true).catch(() => 0);
          await this.dropSpent();
          const token = getEncodedToken({ mint: this.url, unit: this.unit, proofs });
          this.commit(this.proofs, () => {
            opts.also?.(token, before.amount);
            made.delete(to);
          });
          return token;
        }
        amount = before.amount;
      }
      if (this.balance < amount + this.wallet.getFeesForProofs(this.proofs).toNumber()) return undefined;
      mayAskMint(this.url);
      await this.tidy();
      const swap = async () => {
        const at = this.dw.counters();
        const again = to ? made.get(to) : undefined;
        const outputs = again ? again.outputs.map((o) => OutputData.deserialize(o)) : opts.lock && this.lockedOutputs(amount, opts.lock);
        if (to && outputs && !again) made.put(to, { amount, outputs: outputs.map((o) => OutputData.serialize(o)) });
        const op = outputs
          ? this.wallet.ops.send(outputs.reduce((t, o) => t + o.blindedMessage.amount.toNumber(), 0), this.proofs).asCustom(outputs)
          : this.wallet.ops.send(amount, this.proofs).includeFees(true);
        return op.run().catch(async (e) => {
          // The answer lost: what came of it (all of it, but for outputs locked to the payee) is the purse's, in place of what it spent.
          const dropped = await this.dropSpent(await this.dw.afterFailure(this.wallet, at, e));
          const send = to && outputs && (await restoreOwnOutputs(this.wallet, made.get(to)!.outputs).then((x) => x ?? false, () => undefined));
          if (send) return { keep: this.proofs, send };
          // (The mint has changed its keyset: it never signs these. The next try makes others, at the amount asked for then.)
          if (to && send === false && keysetRefused(e)) made.delete(to);
          throw Object.assign(e as Error, { dropped });
        });
      };
      const { keep, send } = await swap().catch(async (e: Error & { dropped?: boolean }) => {
        // Refused, for proofs that an earlier swap spent whose answer never came: they are gone from the purse now. Once more, with others.
        if (!e.dropped || !((e as unknown) instanceof MintOperationError)) throw e;
        await this.findLost(true);
        if (this.balance < amount + this.wallet.getFeesForProofs(this.proofs).toNumber()) throw e;
        return swap();
      });
      const token = getEncodedToken({ mint: this.url, unit: this.unit, proofs: send });
      try {
        this.commit(keep, () => {
          opts.also?.(token, amount);
          if (to) made.delete(to);
        });
      } catch (e) {
        // `also` refused (its writes are undone): the token is not handed out. The swap took
        // place, so the purse still keeps its change; `send`, locked to the payee, stays on record for the next payout to it.
        this.commit(keep);
        this.hooks.log(`error: a payout of ${amount} ${this.unit} was made at the mint but not recorded, and not handed out: ${(e as Error).message}`);
        throw e;
      }
      return token;
    });
  }

  /** Outputs for a payee's key that are worth `amount` once it has paid the mint's fee for spending them. */
  private lockedOutputs(amount: number, lock: P2PKOptions): OutputData[] {
    const keyset = this.wallet.getKeyset();
    for (let total = amount; ; ) {
      const outputs = OutputData.createP2PKData(lock, total, keyset);
      const need = amount + Math.ceil((outputs.length * keyset.fee) / 1000);
      if (total >= need) return outputs;
      total = need;
    }
  }

  // ---------------------------------------------------------------- moves between mints

  private movesT() {
    // One for all purses, also while the primary is not open (moves name both ends).
    return this.shared.table<MoveRecord>('moves');
  }

  /**
   * Move `amount` to `to` over Lightning: `to` issues an invoice (NUT-04),
   * this purse pays it (NUT-05 melt, change back via NUT-08), then `to`
   * mints the ecash. Costs the Lightning fee plus input fees, paid here.
   */
  async moveTo(to: MintPurse, amount: number, opts: { invoiceDescription?: string; timeoutMs?: number; /** How long to wait for the melt's answer before reporting it in flight (default 60 s). */ waitMs?: number } = {}): Promise<PurseMoveResult> {
    if (to === this || to.url === this.url) throw new Error('source and destination are the same mint');
    if (to.unit !== this.unit) throw new Error('units differ');
    if (!(Number.isInteger(amount) && amount > 0)) throw new Error('amount must be a positive integer');
    const moves = this.movesT();
    const id = randomBytes(8).toString('hex');
    const { r, melt, send } = await this.serial(async () => {
      mayAskMint(this.url);
      await this.tidy();
      const mq = await to.wallet.createMintQuoteBolt11(amount, opts.invoiceDescription);
      const melt = await this.wallet.createMeltQuoteBolt11(mq.request);
      const need = melt.amount.toNumber() + melt.fee_reserve.toNumber();
      const { keep, send } = this.wallet.selectProofsToSend(this.proofs, need, true);
      if (!send.length || sum(send) - this.wallet.getFeesForProofs(send).toNumber() < need) throw new Error(`purse at ${this.url} holds ${this.balance} ${this.unit}; the move needs ${need} plus input fees`);
      const r: MoveRecord = { from: this.url, to: to.url, amount, mintQuote: mq.quote, meltQuote: melt.quote, proofs: serializeProofs(send), state: 'melting', at: Date.now(), counters: this.dw.counters() };
      // The proofs leave the purse and the move is on record in one step, before the mint sees them.
      this.commit(keep, () => moves.put(id, r));
      return { r, melt, send };
    });
    // The melt runs outside the purse's queue: over real Lightning a payment can
    // stay in flight for minutes (until the payee settles or an HTLC times out),
    // and the purse must keep taking payments meanwhile. Whichever comes first,
    // the melt's answer or settleMoves() asking the mint, applies the outcome once.
    await this.hooks.beforeMelt?.();
    const onCountersReserved = (c: { keysetId: string; start: number; count: number }) => {
      r.change = { keysetId: c.keysetId, start: c.start, count: c.count };
      this.db.atomic(() => moves.put(id, r));
    };
    const answer = this.wallet.meltProofsBolt11(melt, send, { onCountersReserved }).then((res) => ({ res }), (e: Error) => ({ e }));
    let timer: Parameters<typeof clearTimeout>[0];
    const first = await Promise.race([answer, new Promise<undefined>((res) => (timer = setTimeout(res, opts.waitMs ?? 60_000)))]);
    clearTimeout(timer);
    const finish = async (o: Awaited<typeof answer>) => {
      const changed = await this.serial(() => this.applyMelt(id, r, send, o, moves));
      if (r.state === 'minting' && (await to.finishMove(id, r, moves, opts.timeoutMs))) return true;
      return changed && r.state === 'failed';
    };
    if (!first) {
      r.detail = 'payment in flight';
      void answer.then(async (o) => (await finish(o)) && this.report(r)).catch(() => undefined);
      return this.report(r);
    }
    await finish(first);
    return this.report(r);
  }

  /** Apply a melt's answer to a move still 'melting'; false if something else settled it first. */
  private async applyMelt(id: string, r: MoveRecord, send: Proof[], o: { res?: Awaited<ReturnType<Wallet['meltProofsBolt11']>>; e?: Error }, moves: ReturnType<MintPurse['movesT']>): Promise<boolean> {
    const cur = moves.get(id);
    if (cur?.state !== 'melting') return Object.assign(r, cur), false;
    if (o.res?.quote.state === MeltQuoteState.PAID) {
      r.state = 'minting';
      r.fee = sum(send) - sum(o.res.change) - r.amount;
      this.commit([...this.proofs, ...o.res.change], () => moves.put(id, r));
      return true;
    }
    if (o.res?.quote.state === MeltQuoteState.UNPAID) {
      r.state = 'failed';
      r.detail = 'the mint could not pay the invoice';
      this.commit([...this.proofs, ...send], () => moves.put(id, r));
      return true;
    }
    if (o.res) return (r.detail = 'payment in flight'), false;
    r.detail = o.e?.message;
    return this.settleMelt(id, r, moves);
  }

  /** Ask the source mint how a melt ended; false if still in flight (or settled by someone else). Run in the purse's queue. */
  private async settleMelt(id: string, r: MoveRecord, moves: ReturnType<MintPurse['movesT']>): Promise<boolean> {
    const cur = moves.get(id);
    if (cur?.state !== 'melting') return Object.assign(r, cur), false;
    const sent = deserializeProofs(r.proofs);
    const q = await this.wallet.checkMeltQuoteBolt11(r.meltQuote).catch(() => undefined);
    if (q?.state === MeltQuoteState.PAID) {
      // Paid; our change outputs were deterministic, so the mint re-signs them (NUT-09).
      const have = new Set(this.proofs.map((p) => p.secret));
      const change = await (r.change ? this.dw.recoverRange(this.wallet, have, r.change.keysetId, r.change.start, r.change.count) : this.dw.recover(this.wallet, have, r.counters)).catch(() => (this.wallet.getMintInfo().isSupported(9).supported ? undefined : ([] as Proof[])));
      r.state = 'minting';
      r.fee = sum(sent) - sum(change ?? []) - r.amount;
      this.commit([...this.proofs, ...(change ?? [])], () => {
        moves.put(id, r);
        // (It does not say now: asked again with what other lost answers left there. The move itself goes on.)
        // (Not all since `counters`: the purse may have handed some of that out by then.)
        if (!change && r.change) this.dw.lostAt(r.change);
      });
      return true;
    }
    if (q?.state === MeltQuoteState.UNPAID) {
      // (Final, so only once the mint says of each where it is: one whose melt it has begun after all is PENDING.)
      const states = await this.wallet.checkProofsStates(sent).catch(() => []);
      if (states.length !== sent.length || states.some((x) => x.state === 'PENDING')) return false;
      const unspent = sent.filter((_, i) => states[i]?.state === 'UNSPENT');
      r.state = 'failed';
      this.commit([...this.proofs, ...unspent], () => moves.put(id, r));
      return true;
    }
    return false; // PENDING or no answer: left as 'melting', settled later
  }

  /** Mint the moved ecash at the destination once its invoice is paid; true if this call finished the move. */
  private async finishMove(id: string, r: MoveRecord, moves: ReturnType<MintPurse['movesT']>, timeoutMs = 60_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (moves.get(id)?.state === 'done') return Object.assign(r, moves.get(id)), false;
      const q = await this.wallet.checkMintQuoteBolt11(r.mintQuote).catch(() => undefined);
      if (q?.state === MintQuoteState.PAID) break;
      if (q?.state === MintQuoteState.ISSUED) {
        // Minted, and the answer never came: a crash (recovered at start-up), or a line that failed (asked for now, or later: it is on record).
        return this.serial(async () => {
          if (moves.get(id)?.state === 'done') return false;
          await this.findLost(true);
          r.state = 'done';
          this.db.atomic(() => moves.put(id, r));
          return true;
        });
      }
      if (Date.now() > deadline) return false; // stays 'minting': settled later
      await new Promise((res) => setTimeout(res, 500));
    }
    return this.serial(async () => {
      if (moves.get(id)?.state === 'done') return Object.assign(r, moves.get(id)), false;
      const at = this.dw.counters();
      const minted = await this.wallet.mintProofsBolt11(r.amount, r.mintQuote).catch(async (e: Error) => {
        r.detail = e.message;
        return this.dw.afterFailure(this.wallet, at, e);
      });
      if (!minted.length) return false; // (stays 'minting': settled later)
      r.state = 'done';
      this.commit([...this.proofs, ...minted], () => moves.put(id, r));
      return true;
    });
  }

  private report(r: MoveRecord): PurseMoveResult {
    const state = r.state === 'done' ? 'moved' : r.state === 'failed' ? 'failed' : 'pending';
    if (state === 'moved') {
      this.hooks.stats.mintMoves++;
      this.hooks.stats.moveFees += r.fee ?? 0;
      this.hooks.log(`moved ${r.amount} ${this.unit} from ${r.from} to ${r.to} over Lightning (melt, then mint), fee ${r.fee ?? '?'} ${this.unit}`);
    } else this.hooks.log(`move of ${r.amount} ${this.unit} from ${r.from} to ${r.to}: ${state}${r.detail ? ` (${r.detail})` : ''}`);
    return { state, amount: r.amount, fee: r.fee ?? 0, detail: r.detail };
  }

  /**
   * Finish moves left in flight: at start-up (after a crash), and periodically
   * while running (a Lightning payment can take a while to settle). Returns
   * the moves this call finished.
   */
  static async resumeMoves(purses: MintPurse[]): Promise<PurseMoveResult[]> {
    if (!purses[0]) return [];
    const moves = purses[0].movesT();
    const out: PurseMoveResult[] = [];
    for (const [id, r] of moves.all()) {
      if (r.state === 'done' || r.state === 'failed') continue;
      const from = purses.find((p) => p.url === r.from);
      const to = purses.find((p) => p.url === r.to);
      if (!from || !to) continue;
      const state = () => r.state as MoveRecord['state']; // changed by the calls below
      let finished = false;
      if (state() === 'melting') finished = (await from.serial(() => from.settleMelt(id, r, moves))) && state() === 'failed';
      if (state() === 'minting') finished = await to.finishMove(id, r, moves, 5_000);
      if (finished) out.push(from.report(r));
    }
    return out;
  }

}
