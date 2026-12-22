import {
  Wallet,
  MeltQuoteState,
  MintQuoteState,
  deserializeProofs,
  getEncodedToken,
  serializeProofs,
  type OutputDataLike,
  type P2PKOptions,
  type Proof,
} from '@cashu/cashu-ts';

const total = (proofs: Proof[]) => proofs.reduce((sum, p) => sum + p.amount.toNumber(), 0);

/** A Lightning payment (NUT-05 melt) whose outcome the mint has not told us yet: its proofs are held aside, not spendable, not lost. */
interface PendingMelt {
  quote: string;
  proofs: string[];
}

/** What came of paying an invoice. `fee` is what it cost beyond the invoice amount (Lightning fee plus input fees). */
export interface InvoicePayment {
  state: 'paid' | 'failed' | 'pending';
  amount: number;
  fee: number;
  quote: string;
  detail?: string;
}

/**
 * Where a wallet keeps its proofs (and a ChannelPayer its channels): a file
 * in Node, localStorage in the browser, or nothing.
 *
 * Several tabs of an origin share one localStorage entry, each with its own
 * copy of the list in memory. So a writer never puts its whole list over
 * what is stored: it reads the entry again and writes back only its own
 * changes (what it added, changed or removed since it last read or wrote).
 * `read` reads what is stored now, at once: only for a store whose `save`
 * also writes at once (localStorage). The read and the write then happen
 * together, before the caller goes on. Without it, the entry is read with
 * `load` first and written after that answer, one write at a time.
 */
export interface ProofStore {
  load(): Promise<string | null>;
  save(data: string): Promise<void>;
  read?(): string | null;
}

/** A writer's changes applied to what is stored now: the data to write, and what to note once it is written. */
export interface Merged {
  data: string;
  written(): void;
}

/**
 * Write `merge(what is stored now)`: at once if the store can be read at
 * once (the read and the write before this returns, for localStorage),
 * otherwise after reading it, one write at a time (`chain`).
 */
export function writeMerged(store: ProofStore, merge: (current: string | null) => Merged, chain: { last: Promise<unknown> }): Promise<void> {
  if (store.read) {
    try {
      const m = merge(store.read());
      return store.save(m.data).then(() => m.written());
    } catch (e) {
      return Promise.reject(e);
    }
  }
  const p = chain.last.then(async () => {
    const m = merge(await store.load());
    await store.save(m.data);
    m.written();
  });
  chain.last = p.catch(() => undefined);
  return p;
}

/**
 * Minimal ecash wallet for a viewer (Node or browser): holds bearer proofs
 * from one mint in a pluggable store. The mint cannot link a withdrawal (top-up) to a later spend: that
 * unlinkability is what makes the viewer anonymous to the key server.
 */
export class ViewerWallet {
  /** The proofs (by secret) and Lightning payments in flight (by quote) as this wallet last read or wrote them: what differs now is its own change. */
  private baseProofs: Set<string>;
  private baseMelts: Set<string>;
  private readonly writes = { last: Promise.resolve() as Promise<unknown> };

  private constructor(
    readonly wallet: Wallet,
    readonly mintUrl: string,
    readonly unit: string,
    private proofs: Proof[],
    private readonly store?: ProofStore,
    private pendingMelts: PendingMelt[] = [],
  ) {
    this.baseProofs = new Set(proofs.map((p) => p.secret));
    this.baseMelts = new Set(pendingMelts.map((m) => m.quote));
  }

  static async open(
    mintUrl: string,
    opts: { store?: ProofStore; unit?: string; /** e.g. deterministic secrets from a seed (NUT-13), so the wallet can be restored from words. */ walletOptions?: Partial<ConstructorParameters<typeof Wallet>[1]> } = {},
  ): Promise<ViewerWallet> {
    const unit = opts.unit ?? 'sat';
    const wallet = new Wallet(mintUrl, { ...opts.walletOptions, unit });
    await wallet.loadMint();
    const saved = await opts.store?.load();
    // A plain array of proofs; or, only while a Lightning payment is unresolved, { proofs, pendingMelts }.
    const data = saved ? (JSON.parse(saved) as string[] | { proofs: string[]; pendingMelts?: PendingMelt[] }) : [];
    const list = Array.isArray(data) ? data : data.proofs;
    const pending = Array.isArray(data) ? [] : (data.pendingMelts ?? []);
    return new ViewerWallet(wallet, mintUrl, unit, deserializeProofs(list), opts.store, pending);
  }

  /** Value held aside in Lightning payments the mint has not settled or failed yet (see settlePending). */
  get pendingBalance(): number {
    return this.pendingMelts.reduce((t, m) => t + total(deserializeProofs(m.proofs)), 0);
  }

  get balance(): number {
    return total(this.proofs);
  }

  /** Could the wallet send `amount` now, its input fees included? (Offline.) */
  canSend(amount: number): boolean {
    return amount <= this.balance && this.wallet.selectProofsToSend(this.proofs, amount, true).send.length > 0;
  }

  private queue: Promise<unknown> = Promise.resolve();
  /**
   * Run wallet changes one at a time. Each change reads the proof list, waits
   * for the mint, then writes it back: two at once could restore proofs the
   * other just spent (counting money that is gone) or drop ones it just added.
   */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn);
    this.queue = p.catch(() => undefined);
    return p;
  }

  /**
   * Write this wallet's changes since it last read or wrote the store: the
   * proofs it added or spent, the payments it started or settled. Proofs
   * another tab added or spent stay as that tab left them (see ProofStore).
   */
  private async save() {
    if (this.store) await writeMerged(this.store, (current) => this.merged(current), this.writes);
  }

  private merged(current: string | null): Merged {
    let stored: { proofs: Proof[]; pendingMelts: PendingMelt[] } = { proofs: [], pendingMelts: [] };
    try {
      const data = current ? (JSON.parse(current) as string[] | { proofs: string[]; pendingMelts?: PendingMelt[] }) : [];
      stored = Array.isArray(data) ? { proofs: deserializeProofs(data), pendingMelts: [] } : { proofs: deserializeProofs(data.proofs), pendingMelts: data.pendingMelts ?? [] };
    } catch {
      /* unreadable: what this wallet holds is all there is */
    }
    const mine = new Set(this.proofs.map((p) => p.secret));
    const spent = new Set([...this.baseProofs].filter((s) => !mine.has(s)));
    const proofs = stored.proofs.filter((p) => !spent.has(p.secret));
    const kept = new Set(proofs.map((p) => p.secret));
    for (const p of this.proofs) if (!this.baseProofs.has(p.secret) && !kept.has(p.secret)) proofs.push(p);
    const myMelts = new Set(this.pendingMelts.map((m) => m.quote));
    const settled = new Set([...this.baseMelts].filter((q) => !myMelts.has(q)));
    const melts = stored.pendingMelts.filter((m) => !settled.has(m.quote));
    for (const m of this.pendingMelts) if (!this.baseMelts.has(m.quote) && !melts.some((x) => x.quote === m.quote)) melts.push(m);
    const list = serializeProofs(proofs);
    return {
      data: JSON.stringify(melts.length ? { proofs: list, pendingMelts: melts } : list),
      written: () => {
        this.baseProofs = mine;
        this.baseMelts = myMelts;
      },
    };
  }

  /** Drop all proofs (e.g. after switching to a fresh test mint). */
  clear() {
    return this.serial(async () => {
      this.proofs = [];
      await this.save();
    });
  }

  /**
   * Top up by minting ecash. Against a test mint with the FakeWallet backend the
   * Lightning invoice is settled automatically; against a real mint you would pay it.
   */
  async topUp(amount: number, onInvoice?: (bolt11: string) => void, timeoutMs = 60_000): Promise<number> {
    const quote = await this.wallet.createMintQuoteBolt11(amount);
    onInvoice?.(quote.request);
    return this.claimQuote(quote.quote, amount, timeoutMs);
  }

  /**
   * Wait for a mint quote's invoice to be paid (NUT-04), then mint its ecash
   * into this wallet. Used by top-ups, and by moves between mints: the other
   * mint pays the invoice.
   */
  async claimQuote(quote: string, amount: number, timeoutMs = 60_000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const q = await this.wallet.checkMintQuoteBolt11(quote);
      if (q.state === MintQuoteState.PAID || q.state === MintQuoteState.ISSUED) break;
      if (Date.now() > deadline) throw new Error('invoice not paid in time');
      await new Promise((r) => setTimeout(r, 500));
    }
    return this.serial(async () => {
      const minted = await this.wallet.mintProofsBolt11(amount, quote);
      this.proofs.push(...minted);
      await this.save();
      return this.balance;
    });
  }

  /**
   * Pay a Lightning invoice from this wallet (NUT-05 melt). Proofs are picked
   * offline, covering the amount and the mint's fee reserve; whatever the
   * payment did not use comes back as change (NUT-08). If the mint fails the
   * payment the proofs stay ours. If it is still in flight they are held
   * aside (saved, not spendable) until settlePending() learns the outcome.
   */
  async payInvoice(bolt11: string, opts: { /** How long to wait for the mint's answer before reporting the payment in flight (default 60 s). */ waitMs?: number } = {}): Promise<InvoicePayment> {
    const q = await this.wallet.createMeltQuoteBolt11(bolt11);
    const amount = q.amount.toNumber();
    const need = amount + q.fee_reserve.toNumber();
    const base = { amount, quote: q.quote };
    const { send, held } = await this.serial(async () => {
      const { keep, send } = this.wallet.selectProofsToSend(this.proofs, need, true);
      const inputFee = this.wallet.getFeesForProofs(send).toNumber();
      if (!send.length || total(send) - inputFee < need) throw new Error(`insufficient balance: have ${this.balance}, need ${need + inputFee} (invoice, fee reserve and input fee)`);
      // Held aside (and saved) before the mint sees them: a crash mid-payment leaves them pending, not lost.
      const held: PendingMelt = { quote: q.quote, proofs: serializeProofs(send) };
      this.proofs = keep;
      this.pendingMelts.push(held);
      await this.save();
      return { send, held };
    });
    // Applied once, in the wallet's queue; a no-op for the proofs if settlePending() got there first.
    const apply = (o: { r?: Awaited<ReturnType<Wallet['meltProofsBolt11']>>; e?: Error }) =>
      this.serial(async (): Promise<InvoicePayment> => {
        const mine = this.pendingMelts.includes(held);
        const resolve = async (back: Proof[]) => {
          if (!mine) return;
          this.pendingMelts.splice(this.pendingMelts.indexOf(held), 1);
          this.proofs.push(...back);
          await this.save();
        };
        if (o.r?.quote.state === MeltQuoteState.PAID) {
          await resolve(o.r.change);
          return { ...base, state: 'paid', fee: total(send) - total(o.r.change) - amount };
        }
        if (o.r?.quote.state === MeltQuoteState.UNPAID) {
          await resolve(send);
          return { ...base, state: 'failed', fee: 0, detail: 'the mint could not pay the invoice' };
        }
        if (o.r) return { ...base, state: 'pending', fee: 0, detail: 'payment in flight' };
        // No answer, or an error: the proofs' state at the mint says what happened.
        const detail = o.e?.message;
        const states = await this.wallet.checkProofsStates(send).catch(() => []);
        if (states.length === send.length && states.every((st) => st.state === 'UNSPENT')) {
          await resolve(send);
          return { ...base, state: 'failed', fee: 0, detail };
        }
        if (states.length === send.length && states.every((st) => st.state === 'SPENT')) {
          // Paid, but the answer (and with it any change) was lost.
          await resolve([]);
          return { ...base, state: 'paid', fee: total(send) - amount, detail: 'change lost with the answer' };
        }
        return { ...base, state: 'pending', fee: 0, detail };
      });
    // The melt runs outside the wallet's queue: over real Lightning a payment
    // can stay in flight for minutes, and the wallet must stay usable meanwhile.
    const answer = this.wallet.meltProofsBolt11(q, send).then((r) => ({ r }), (e: Error) => ({ e }));
    let timer: Parameters<typeof clearTimeout>[0];
    const first = await Promise.race([answer, new Promise<undefined>((res) => (timer = setTimeout(res, opts.waitMs ?? 60_000)))]);
    clearTimeout(timer);
    if (first) return apply(first);
    // Still in flight: answer now, and apply the mint's answer (with its change) when it comes.
    void answer.then(apply).catch(() => undefined);
    return { ...base, state: 'pending', fee: 0, detail: 'payment in flight' };
  }

  /** Ask the mint about Lightning payments still in flight: failed ones give their proofs back. Returns how many were resolved. */
  settlePending(): Promise<number> {
    return this.serial(async () => {
      let resolved = 0;
      for (const m of [...this.pendingMelts]) {
        const q = await this.wallet.checkMeltQuoteBolt11(m.quote).catch(() => undefined);
        if (!q || q.state === MeltQuoteState.PENDING) continue;
        this.pendingMelts.splice(this.pendingMelts.indexOf(m), 1);
        if (q.state === MeltQuoteState.UNPAID) this.proofs.push(...deserializeProofs(m.proofs));
        resolved++;
      }
      if (resolved) await this.save();
      return resolved;
    });
  }

  /**
   * Lock `amount` (split into `denoms`) to someone else's key in a single mint
   * swap. The returned proofs are no longer spendable by this wallet except via
   * the lock's refund path.
   */
  lockOut(amount: number, lock: P2PKOptions, denoms?: number[]): Promise<Proof[]> {
    return this.serial(async () => {
      if (amount > this.balance) throw new Error(`insufficient balance: have ${this.balance}, need ${amount}`);
      const { keep, send } = await this.wallet.ops.send(amount, this.proofs).asP2PK(lock, denoms).run();
      this.proofs = keep;
      await this.save();
      return send;
    });
  }

  /** Hand over `amount` (or everything, if omitted) as a cashuB token: the wallet no longer holds it. */
  async withdraw(amount?: number): Promise<string> {
    return this.serial(async () => {
      const want = amount ?? this.balance;
      if (want > this.balance) throw new Error(`insufficient balance: have ${this.balance}, need ${want}`);
      let send: Proof[];
      if (amount === undefined) {
        send = this.proofs;
        this.proofs = [];
      } else {
        const r = await this.wallet.ops.send(want, this.proofs).run();
        send = r.send;
        this.proofs = r.keep;
      }
      await this.save();
      return getEncodedToken({ mint: this.mintUrl, unit: this.unit, proofs: send });
    });
  }

  /**
   * Swap `amount` into outputs someone else prepared (e.g. a payment
   * channel's deterministic funding outputs), in one mint swap. Returns the
   * mint-signed proofs for those outputs; the change stays in this wallet.
   */
  sendToOutputs(amount: number, outputs: OutputDataLike[]): Promise<Proof[]> {
    return this.serial(async () => {
      if (amount > this.balance) throw new Error(`insufficient balance: have ${this.balance}, need ${amount}`);
      const { keep, send } = await this.wallet.ops.send(amount, this.proofs).asCustom(outputs).run();
      this.proofs = keep;
      await this.save();
      return send;
    });
  }

  /** Add proofs this wallet already owns outright (e.g. a channel refund). */
  add(proofs: Proof[]) {
    return this.serial(async () => {
      const have = new Set(this.proofs.map((p) => p.secret));
      this.proofs.push(...proofs.filter((p) => !have.has(p.secret)));
      await this.save();
    });
  }

  /**
   * Take in proofs of ours restored from the mint (NUT-09) after a crash:
   * perhaps already in the wallet, perhaps spent since. They are swapped for
   * fresh proofs (dropping any copy held), so the wallet never keeps a proof
   * whose Y the mint has been shown outside a spend. Returns the value added.
   */
  adopt(proofs: Proof[]): Promise<number> {
    return this.serial(async () => {
      const mine = new Set(proofs.map((p) => p.secret));
      const swap = async (ps: Proof[]) => (ps.length ? this.wallet.receive(getEncodedToken({ mint: this.mintUrl, unit: this.unit, proofs: ps })) : []);
      let got: Proof[];
      try {
        got = await swap(proofs);
      } catch {
        // Some are spent (taken and spent before the crash): asking about them is fine, they are swapped away next.
        const states = await this.wallet.checkProofsStates(proofs);
        got = await swap(proofs.filter((_, i) => states[i]?.state === 'UNSPENT')).catch(() => []);
      }
      const before = this.balance;
      this.proofs = [...this.proofs.filter((p) => !mine.has(p.secret)), ...got];
      await this.save();
      return Math.max(0, this.balance - before);
    });
  }

  /** Take in a token (e.g. a commission payout), unlocking it with `privkey` if it is P2PK-locked to us. */
  receive(token: string, privkey?: string): Promise<number> {
    return this.serial(async () => {
      const got = await this.wallet.receive(token, privkey ? { privkey } : undefined);
      this.proofs.push(...got);
      await this.save();
      return total(got);
    });
  }

  /**
   * Split off exactly `amount` as a cashuB token. Returns the token and a
   * `refund` function that reclaims it if the payee rejected it unspent.
   */
  async pay(amount: number): Promise<{ token: string; refund: () => Promise<boolean> }> {
    const send = await this.serial(async () => {
      if (amount > this.balance) throw new Error(`insufficient balance: have ${this.balance}, need ${amount}`);
      const r = await this.wallet.send(amount, this.proofs, { includeFees: true });
      this.proofs = r.keep;
      await this.save();
      return r.send;
    });
    // Without the DLEQ proofs (NUT-12): the payee redeems at the mint at once and
    // needs none, and their `r` (and e, s) would let it and the mint, together,
    // tell which earlier swap made these proofs, perhaps one for another
    // viewing (test/linkability.test.ts).
    const token = getEncodedToken({ mint: this.mintUrl, unit: this.unit, proofs: send.map(({ dleq: _, ...p }) => p) });
    return {
      token,
      refund: async () => {
        try {
          await this.receive(token);
          return true;
        } catch {
          return false; // already spent by the payee
        }
      },
    };
  }
}
