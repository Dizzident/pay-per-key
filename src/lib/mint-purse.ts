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
import { inSwaps, onlyEcash, refusedByMint, onceMintAnswers } from './keysets.ts';
import { randomBytes } from 'node:crypto';
import { HttpResponseError, MeltQuoteState, MintOperationError, MintQuoteState, NetworkError, Wallet, deserializeProofs, getEncodedToken, serializeProofs, type P2PKOptions, type Proof } from '@cashu/cashu-ts';
import { StateDb, deterministicWallet } from './state-db.ts';
import { lockExpiry } from './locked.ts';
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

/** A failure to reach the mint, or of the mint itself, rather than its refusal of what it was sent. */
const isTransient = (e: unknown) => !refusedByMint(e) && (e instanceof NetworkError || e instanceof HttpResponseError);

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
  ) {
    this.id = mintId(url);
    this.purseT = db.table<string>('purse');
    this.queueT = db.table<string>('locked-queue');
    this.proofs = deserializeProofs(this.purseT.all().map(([, v]) => v));
    this.queue = onlyEcash(deserializeProofs(this.queueT.all().map(([, v]) => v)));
  }

  /** Open the purse for `mintUrl` in `db` (the primary mint keeps the unprefixed tables) and recover anything a crash left unsaved. */
  static async open(db: StateDb, mintUrl: string, opts: { unit: string; primary: boolean; hooks: PurseHooks }): Promise<MintPurse> {
    const url = normalizeMint(mintUrl);
    const sdb = opts.primary ? db : db.scoped(`mint:${mintId(url)}:`);
    const dw = deterministicWallet(sdb);
    const wallet = new Wallet(url, { unit: opts.unit, ...dw.options });
    await onceMintAnswers(() => wallet.loadMint(), opts.hooks.log);
    const p = new MintPurse(url, opts.unit, opts.primary, sdb, wallet, dw, opts.hooks);
    const recovered = await dw.recover(wallet, new Set(p.proofs.map((x) => x.secret)));
    if (dw.unsure() && !recovered.length) opts.hooks.log(`an earlier swap at ${url} may have been carried out without our hearing of it: the mint will be asked again`);
    if (recovered.length) {
      p.commit([...p.proofs, ...recovered]);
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
    this.db.atomic(() => {
      for (const [k] of this.purseT.all()) this.purseT.delete(k);
      serializeProofs(next).forEach((v, i) => this.purseT.put(next[i]!.secret, v));
      also?.();
      this.dw.markSaved();
    });
    this.proofs = next;
  }

  /**
   * Redeem a token or proofs at this mint (one swap) into the purse. `income: false`: our own money coming back (a
   * fee token taken back), not counted as earned nor written to the earnings file.
   */
  redeem(token: Parameters<Wallet['receive']>[0], privkey?: string | string[], opts: { income?: boolean } = {}): Promise<number> {
    return this.serial(async () => {
      this.hooks.stats.mintRedemptions++;
      const at = this.dw.counters();
      const answered = async () => {
        const got = await this.wallet.receive(token, privkey ? { privkey } : undefined);
        if (this.hooks.answerLost?.()) throw new Error('simulated: the mint carried the swap out and its answer was lost');
        return got;
      };
      const received = await answered().catch(async (e) => {
        const found = await this.dw.afterFailure(this.wallet, at, e);
        if (!found.length) throw e;
        return found;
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

  /** Ask the mint for what lost answers left there (run now and then, not only at start-up). Returns what came in. */
  recoverLost(): Promise<number> {
    if (!this.dw.unsure()) return Promise.resolve(0);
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
   * refunded). One it refuses by itself is tried ever more rarely, and dropped a day after its locktime.
   */
  async flushLocked(privkey: string | string[]): Promise<number> {
    const now = Date.now();
    const gone = this.queue.filter((p) => (this.refused.get(p.secret)?.times ?? 0) > 0 && lockExpiry(p.secret) + 86_400 < now / 1000);
    if (gone.length) {
      this.db.atomic(() => gone.forEach((p) => this.queueT.delete(p.secret)));
      gone.forEach((p) => this.refused.delete(p.secret));
      this.hooks.log(`error: ${gone.length} locked proofs worth ${sum(gone)} ${this.unit} were never taken by ${this.url}, and their locktime is past: dropped`);
    }
    const left = this.queue.filter((p) => !gone.includes(p));
    const due = (p: Proof) => (this.refused.get(p.secret)?.next ?? 0) <= now;
    this.queue = left.filter((p) => !due(p));
    const batch = left.filter(due);
    if (this.tooSmall(batch)) return this.queue.push(...batch), 0; // (worth no more than the mint's fee: they wait for others)
    // In another order each time, so that a good one is not refused for ever beside the same bad one.
    let amount = 0;
    const odd = this.stuck >= 3;
    for (const part of inSwaps(batch.map((p) => [Math.random(), p] as const).sort((a, b) => a[0] - b[0]).map(([, p]) => p))) amount += await this.flushBatch(part, privkey, odd);
    if (amount) this.stuck = 0;
    return amount;
  }
  private tooSmall = (ps: Proof[]) => sum(ps) <= this.wallet.getFeesForProofs(ps).toNumber();
  /** Times in a row that a batch failed while the mint answered other questions: from the third on that counts as a refusal (`odd`), whatever it says. */
  private stuck = 0;
  private async flushBatch(batch: Proof[], privkey: string | string[], odd = false): Promise<number> {
    if (!batch.length) return 0;
    try {
      const amount = await this.redeem(batch, privkey);
      this.db.atomic(() => batch.forEach((p) => this.queueT.delete(p.secret)));
      batch.forEach((p) => this.refused.delete(p.secret));
      this.hooks.log(`redeemed ${batch.length} locked proofs at ${this.url} in one swap: +${amount} ${this.unit}`);
      return amount;
    } catch (e) {
      const states = await this.wallet.checkProofsStates(batch).catch(() => []);
      const spent = new Set(batch.filter((_, i) => states[i]?.state === 'SPENT').map((p) => p.secret));
      if (spent.size) this.db.atomic(() => spent.forEach((sec) => this.queueT.delete(sec)));
      this.hooks.log(`error: batch redemption at ${this.url} failed${spent.size ? ` (${spent.size} proofs already spent, dropped)` : ''}: ${(e as Error).message}`);
      const left = batch.filter((p) => !spent.has(p.secret));
      if (states.length && isTransient(e)) this.stuck++;
      const refused = !isTransient(e) || (odd && states.length > 0);
      // The mint answers, yet refused them together: in halves, so that one it will not take holds up no other (review 55, H3).
      if (states.length && batch.length > 1 && (spent.size || refused)) {
        const half = Math.ceil(left.length / 2);
        return (await this.flushBatch(left.slice(0, half), privkey, odd)) + (await this.flushBatch(left.slice(half), privkey, odd));
      }
      if (refused) {
        for (const p of left) {
          const times = (this.refused.get(p.secret)?.times ?? 0) + 1;
          this.refused.set(p.secret, { times, next: Date.now() + Math.min(60_000 * 2 ** times, 86_400_000) });
        }
      }
      this.queue.push(...left);
      return 0;
    }
  }

  /**
   * Redeem proofs from someone we cannot trust to have checked them: together, or in halves when the mint refuses that,
   * so that one it will not take holds up no other. Returns what came in, and the proofs that are done with (redeemed,
   * or spent) and refused; the rest were not decided (the mint did not answer).
   */
  async redeemEach(proofs: Proof[], privkey: string | string[]): Promise<{ amount: number; done: Proof[]; refused: Proof[] }> {
    if (!proofs.length || this.tooSmall(proofs)) return { amount: 0, done: [], refused: [] };
    return this.redeemHalves(proofs, privkey);
  }
  private async redeemHalves(proofs: Proof[], privkey: string | string[]): Promise<{ amount: number; done: Proof[]; refused: Proof[] }> {
    if (!proofs.length) return { amount: 0, done: [], refused: [] };
    try {
      return { amount: await this.redeem(proofs, privkey), done: proofs, refused: [] };
    } catch (e) {
      if (isTransient(e)) return { amount: 0, done: [], refused: [] };
      if (proofs.length === 1) {
        const [s] = await this.wallet.checkProofsStates(proofs).catch(() => []);
        return s?.state === 'SPENT' ? { amount: 0, done: proofs, refused: [] } : { amount: 0, done: [], refused: proofs };
      }
      const half = Math.ceil(proofs.length / 2);
      const [a, b] = [await this.redeemHalves(proofs.slice(0, half), privkey), await this.redeemHalves(proofs.slice(half), privkey)];
      return { amount: a.amount + b.amount, done: [...a.done, ...b.done], refused: [...a.refused, ...b.refused] };
    }
  }

  /**
   * Pay `amount` out of the purse as a token (optionally P2PK-locked), the
   * swap fee included. `also` runs in the same transaction as the purse
   * update (e.g. recording what was paid); if it throws, its writes are
   * undone and payOut throws, with the purse's change kept and the token
   * not returned. Returns undefined if the purse cannot cover it.
   */
  payOut(amount: number, opts: { lock?: P2PKOptions; also?: (token: string) => void } = {}): Promise<string | undefined> {
    return this.serial(async () => {
      if (this.balance < amount + this.wallet.getFeesForProofs(this.proofs).toNumber()) return undefined;
      const swap = async () => {
        let op = this.wallet.ops.send(amount, this.proofs);
        if (opts.lock) op = op.asP2PK(opts.lock);
        const at = this.dw.counters();
        return op.includeFees(true).run().catch(async (e) => {
          // The answer lost: what came of it (all of it, but for outputs locked to the payee) is the purse's, in place of what it spent.
          const dropped = await this.dropSpent(await this.dw.afterFailure(this.wallet, at, e));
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
        this.commit(keep, () => opts.also?.(token));
      } catch (e) {
        // `also` refused (its writes are undone): the token is not handed out. The swap took
        // place, so the purse still keeps its change; `send`, locked to the payee, is lost to both.
        this.commit(keep);
        this.hooks.log(`error: a payout of ${amount} ${this.unit} was made at the mint but not recorded, and not handed out: ${(e as Error).message}`);
        throw e;
      }
      return token;
    });
  }

  // ---------------------------------------------------------------- moves between mints

  private movesT() {
    // Shared by all purses: the unscoped table of the primary (moves name both ends).
    return this.db.table<MoveRecord>('moves');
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
    const moves = this.sharedMoves(to);
    const id = randomBytes(8).toString('hex');
    const { r, melt, send } = await this.serial(async () => {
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
      const change = await (r.change ? this.dw.recoverRange(this.wallet, have, r.change.keysetId, r.change.start, r.change.count) : this.dw.recover(this.wallet, have, r.counters)).catch(() => [] as Proof[]);
      r.state = 'minting';
      r.fee = sum(sent) - sum(change) - r.amount;
      this.commit([...this.proofs, ...change], () => moves.put(id, r));
      return true;
    }
    if (q?.state === MeltQuoteState.UNPAID) {
      const states = await this.wallet.checkProofsStates(sent).catch(() => []);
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
        // Minted before a crash: the proofs were recovered at start-up.
        return this.serial(async () => {
          if (moves.get(id)?.state === 'done') return false;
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
      const minted = await this.wallet.mintProofsBolt11(r.amount, r.mintQuote);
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

  /** The moves table lives with the primary's (unprefixed) tables; both ends must see the same one. */
  private sharedMoves(other: MintPurse) {
    return (this.primary ? this : other.primary ? other : this).movesT();
  }

  /**
   * Finish moves left in flight: at start-up (after a crash), and periodically
   * while running (a Lightning payment can take a while to settle). Returns
   * the moves this call finished.
   */
  static async resumeMoves(purses: MintPurse[]): Promise<PurseMoveResult[]> {
    const primary = purses.find((p) => p.primary) ?? purses[0];
    if (!primary) return [];
    const moves = primary.movesT();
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
