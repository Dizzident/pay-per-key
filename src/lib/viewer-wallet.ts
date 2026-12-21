import {
  Wallet,
  MintQuoteState,
  deserializeProofs,
  getEncodedToken,
  serializeProofs,
  type OutputDataLike,
  type P2PKOptions,
  type Proof,
} from '@cashu/cashu-ts';

const total = (proofs: Proof[]) => proofs.reduce((sum, p) => sum + p.amount.toNumber(), 0);

/** Where a wallet keeps its proofs: a file in Node, localStorage in the browser, or nothing. */
export interface ProofStore {
  load(): Promise<string | null>;
  save(data: string): Promise<void>;
}

/**
 * Minimal ecash wallet for a viewer (Node or browser): holds bearer proofs
 * from one mint in a pluggable store. The mint cannot link a withdrawal (top-up) to a later spend: that
 * unlinkability is what makes the viewer anonymous to the key server.
 */
export class ViewerWallet {
  private constructor(
    readonly wallet: Wallet,
    readonly mintUrl: string,
    readonly unit: string,
    private proofs: Proof[],
    private readonly store?: ProofStore,
  ) {}

  static async open(
    mintUrl: string,
    opts: { store?: ProofStore; unit?: string; /** e.g. deterministic secrets from a seed (NUT-13), so the wallet can be restored from words. */ walletOptions?: Partial<ConstructorParameters<typeof Wallet>[1]> } = {},
  ): Promise<ViewerWallet> {
    const unit = opts.unit ?? 'sat';
    const wallet = new Wallet(mintUrl, { ...opts.walletOptions, unit });
    await wallet.loadMint();
    const saved = await opts.store?.load();
    const proofs = saved ? deserializeProofs(JSON.parse(saved) as string[]) : [];
    return new ViewerWallet(wallet, mintUrl, unit, proofs, opts.store);
  }

  get balance(): number {
    return total(this.proofs);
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

  private async save() {
    await this.store?.save(JSON.stringify(serializeProofs(this.proofs)));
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
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const q = await this.wallet.checkMintQuoteBolt11(quote.quote);
      if (q.state === MintQuoteState.PAID || q.state === MintQuoteState.ISSUED) break;
      if (Date.now() > deadline) throw new Error('invoice not paid in time');
      await new Promise((r) => setTimeout(r, 500));
    }
    return this.serial(async () => {
      const minted = await this.wallet.mintProofsBolt11(amount, quote.quote);
      this.proofs.push(...minted);
      await this.save();
      return this.balance;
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
    const token = getEncodedToken({ mint: this.mintUrl, unit: this.unit, proofs: send });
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
