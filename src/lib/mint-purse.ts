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
import { randomBytes } from 'node:crypto';
import { MeltQuoteState, MintQuoteState, Wallet, deserializeProofs, getEncodedToken, serializeProofs, type P2PKOptions, type Proof } from '@cashu/cashu-ts';
import { StateDb, deterministicWallet } from './state-db.ts';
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
}

export interface PurseMoveResult {
  state: 'moved' | 'failed' | 'pending';
  amount: number;
  fee: number;
  detail?: string;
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
  ) {
    this.id = mintId(url);
    this.purseT = db.table<string>('purse');
    this.queueT = db.table<string>('locked-queue');
    this.proofs = deserializeProofs(this.purseT.all().map(([, v]) => v));
    this.queue = deserializeProofs(this.queueT.all().map(([, v]) => v));
  }

  /** Open the purse for `mintUrl` in `db` (the primary mint keeps the unprefixed tables) and recover anything a crash left unsaved. */
  static async open(db: StateDb, mintUrl: string, opts: { unit: string; primary: boolean; hooks: PurseHooks }): Promise<MintPurse> {
    const url = normalizeMint(mintUrl);
    const sdb = opts.primary ? db : db.scoped(`mint:${mintId(url)}:`);
    const dw = deterministicWallet(sdb);
    const wallet = new Wallet(url, { unit: opts.unit, ...dw.options });
    await wallet.loadMint();
    const p = new MintPurse(url, opts.unit, opts.primary, sdb, wallet, dw, opts.hooks);
    const recovered = await dw.recover(wallet, new Set(p.proofs.map((x) => x.secret))).catch((e) => (opts.hooks.log(`error: recovering unsaved proofs at ${url}: ${(e as Error).message}`), [] as Proof[]));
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
  private commit(next: Proof[], also?: () => void) {
    this.db.atomic(() => {
      for (const [k] of this.purseT.all()) this.purseT.delete(k);
      serializeProofs(next).forEach((v, i) => this.purseT.put(next[i]!.secret, v));
      also?.();
      this.dw.markSaved();
    });
    this.proofs = next;
  }

  /** Redeem a token or proofs at this mint (one swap) into the purse. */
  redeem(token: Parameters<Wallet['receive']>[0], privkey?: string): Promise<number> {
    return this.serial(async () => {
      this.hooks.stats.mintRedemptions++;
      const received = await this.wallet.receive(token, privkey ? { privkey } : undefined);
      if (this.hooks.crashNow?.()) throw new Error('simulated crash after the mint answered');
      this.commit([...this.proofs, ...received]);
      const amount = sum(received);
      this.hooks.stats.earned += amount;
      await this.hooks.onRedeemed?.(received);
      return amount;
    });
  }

  /** Keep locked proofs accepted offline (stored before the key goes out), to redeem in a batch. */
  enqueueLocked(proofs: Proof[]) {
    this.db.atomic(() => serializeProofs(proofs).forEach((v, i) => this.queueT.put(proofs[i]!.secret, v)));
    this.queue.push(...proofs);
  }

  /** Redeem every queued locked proof in one swap. Proofs the mint says are spent are dropped (redeemed before a crash, or refunded). */
  async flushLocked(privkey: string): Promise<number> {
    if (!this.queue.length) return 0;
    const batch = this.queue;
    this.queue = [];
    try {
      const amount = await this.redeem(batch, privkey);
      this.db.atomic(() => batch.forEach((p) => this.queueT.delete(p.secret)));
      this.hooks.log(`redeemed ${batch.length} locked proofs at ${this.url} in one swap: +${amount} ${this.unit}`);
      return amount;
    } catch (e) {
      const states = await this.wallet.checkProofsStates(batch).catch(() => []);
      const spent = new Set(batch.filter((_, i) => states[i]?.state === 'SPENT').map((p) => p.secret));
      if (spent.size) this.db.atomic(() => spent.forEach((sec) => this.queueT.delete(sec)));
      this.queue.push(...batch.filter((p) => !spent.has(p.secret)));
      this.hooks.log(`error: batch redemption at ${this.url} failed${spent.size ? ` (${spent.size} proofs already spent, dropped)` : ''}: ${(e as Error).message}`);
      return 0;
    }
  }

  /**
   * Pay `amount` out of the purse as a token (optionally P2PK-locked), the
   * swap fee included. `also` runs in the same transaction as the purse
   * update (e.g. recording what was paid). Returns undefined if the purse
   * cannot cover it.
   */
  payOut(amount: number, opts: { lock?: P2PKOptions; also?: (token: string) => void } = {}): Promise<string | undefined> {
    return this.serial(async () => {
      if (this.balance < amount + this.wallet.getFeesForProofs(this.proofs).toNumber()) return undefined;
      let op = this.wallet.ops.send(amount, this.proofs);
      if (opts.lock) op = op.asP2PK(opts.lock);
      const { keep, send } = await op.includeFees(true).run();
      const token = getEncodedToken({ mint: this.url, unit: this.unit, proofs: send });
      this.commit(keep, () => opts.also?.(token));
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
  async moveTo(to: MintPurse, amount: number, opts: { invoiceDescription?: string; timeoutMs?: number } = {}): Promise<PurseMoveResult> {
    if (to === this || to.url === this.url) throw new Error('source and destination are the same mint');
    if (to.unit !== this.unit) throw new Error('units differ');
    if (!(Number.isInteger(amount) && amount > 0)) throw new Error('amount must be a positive integer');
    const moves = this.sharedMoves(to);
    const id = randomBytes(8).toString('hex');
    const rec = await this.serial(async () => {
      const mq = await to.wallet.createMintQuoteBolt11(amount, opts.invoiceDescription);
      const melt = await this.wallet.createMeltQuoteBolt11(mq.request);
      const need = melt.amount.toNumber() + melt.fee_reserve.toNumber();
      const { keep, send } = this.wallet.selectProofsToSend(this.proofs, need, true);
      if (!send.length || sum(send) - this.wallet.getFeesForProofs(send).toNumber() < need) throw new Error(`purse at ${this.url} holds ${this.balance} ${this.unit}; the move needs ${need} plus input fees`);
      const r: MoveRecord = { from: this.url, to: to.url, amount, mintQuote: mq.quote, meltQuote: melt.quote, proofs: serializeProofs(send), state: 'melting', at: Date.now() };
      // The proofs leave the purse and the move is on record in one step, before the mint sees them.
      this.commit(keep, () => moves.put(id, r));
      try {
        const res = await this.wallet.meltProofsBolt11(melt, send);
        if (res.quote.state === MeltQuoteState.PAID) {
          r.state = 'minting';
          r.fee = sum(send) - sum(res.change) - amount;
          this.commit([...this.proofs, ...res.change], () => moves.put(id, r));
        } else if (res.quote.state === MeltQuoteState.UNPAID) {
          r.state = 'failed';
          r.detail = 'the mint could not pay the invoice';
          this.commit([...this.proofs, ...send], () => moves.put(id, r));
        } else r.detail = 'payment in flight';
      } catch (e) {
        r.detail = (e as Error).message;
        await this.settleMelt(id, r, moves);
      }
      return r;
    });
    if (rec.state === 'minting') await to.finishMove(id, rec, moves, opts.timeoutMs);
    return this.report(rec);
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

  /** After a melt with no clear answer: the quote (or the proofs) at the mint say whether it was paid. */
  private async settleMelt(id: string, r: MoveRecord, moves: ReturnType<MintPurse['movesT']>) {
    const sent = deserializeProofs(r.proofs);
    const q = await this.wallet.checkMeltQuoteBolt11(r.meltQuote).catch(() => undefined);
    if (q?.state === MeltQuoteState.PAID) {
      // Paid; our change outputs were deterministic, so the mint re-signs them (NUT-09).
      const change = await this.dw.recover(this.wallet, new Set(this.proofs.map((p) => p.secret))).catch(() => [] as Proof[]);
      r.state = 'minting';
      r.fee = sum(sent) - sum(change) - r.amount;
      this.commit([...this.proofs, ...change], () => moves.put(id, r));
      return;
    }
    if (q?.state === MeltQuoteState.UNPAID) {
      const states = await this.wallet.checkProofsStates(sent).catch(() => []);
      const unspent = sent.filter((_, i) => states[i]?.state === 'UNSPENT');
      r.state = 'failed';
      this.commit([...this.proofs, ...unspent], () => moves.put(id, r));
    }
    // PENDING or no answer: left as 'melting', resumed later.
  }

  /** Mint at this (destination) purse what the other mint paid for. */
  private async finishMove(id: string, r: MoveRecord, moves: ReturnType<MintPurse['movesT']>, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const q = await this.wallet.checkMintQuoteBolt11(r.mintQuote).catch(() => undefined);
      if (q?.state === MintQuoteState.ISSUED) {
        // Minted before a crash: the proofs were recovered at start-up.
        r.state = 'done';
        this.db.atomic(() => moves.put(id, r));
        return;
      }
      if (q?.state === MintQuoteState.PAID) break;
      if (Date.now() > deadline) return; // stays 'minting': resumed later
      await new Promise((res) => setTimeout(res, 500));
    }
    await this.serial(async () => {
      const minted = await this.wallet.mintProofsBolt11(r.amount, r.mintQuote);
      r.state = 'done';
      this.commit([...this.proofs, ...minted], () => moves.put(id, r));
    });
  }

  /** Finish or settle moves a crash (or a slow payment) left open. `purses` must include both ends. */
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
      if (state() === 'melting') await from.serial(() => from.settleMelt(id, r, moves));
      if (state() === 'minting') await to.finishMove(id, r, moves, 5_000);
      if (state() === 'done' || state() === 'failed') out.push(from.report(r));
    }
    return out;
  }
}
