import {
  Wallet,
  MintQuoteState,
  deserializeProofs,
  getEncodedToken,
  serializeProofs,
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

  static async open(mintUrl: string, opts: { store?: ProofStore; unit?: string } = {}): Promise<ViewerWallet> {
    const unit = opts.unit ?? 'sat';
    const wallet = new Wallet(mintUrl, { unit });
    await wallet.loadMint();
    const saved = await opts.store?.load();
    const proofs = saved ? deserializeProofs(JSON.parse(saved) as string[]) : [];
    return new ViewerWallet(wallet, mintUrl, unit, proofs, opts.store);
  }

  get balance(): number {
    return total(this.proofs);
  }

  private async save() {
    await this.store?.save(JSON.stringify(serializeProofs(this.proofs)));
  }

  /** Drop all proofs (e.g. after switching to a fresh test mint). */
  async clear() {
    this.proofs = [];
    await this.save();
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
    const minted = await this.wallet.mintProofsBolt11(amount, quote.quote);
    this.proofs.push(...minted);
    await this.save();
    return this.balance;
  }

  /**
   * Lock `amount` (split into `denoms`) to someone else's key in a single mint
   * swap. The returned proofs are no longer spendable by this wallet except via
   * the lock's refund path.
   */
  async lockOut(amount: number, lock: P2PKOptions, denoms?: number[]): Promise<Proof[]> {
    if (amount > this.balance) throw new Error(`insufficient balance: have ${this.balance}, need ${amount}`);
    const { keep, send } = await this.wallet.ops.send(amount, this.proofs).asP2PK(lock, denoms).run();
    this.proofs = keep;
    await this.save();
    return send;
  }

  /** Add proofs this wallet already owns outright (e.g. a channel refund). */
  async add(proofs: Proof[]) {
    this.proofs.push(...proofs);
    await this.save();
  }

  /** Take in a token (e.g. a commission payout), unlocking it with `privkey` if it is P2PK-locked to us. */
  async receive(token: string, privkey?: string): Promise<number> {
    const got = await this.wallet.receive(token, privkey ? { privkey } : undefined);
    this.proofs.push(...got);
    await this.save();
    return total(got);
  }

  /**
   * Split off exactly `amount` as a cashuB token. Returns the token and a
   * `refund` function that reclaims it if the payee rejected it unspent.
   */
  async pay(amount: number): Promise<{ token: string; refund: () => Promise<boolean> }> {
    if (amount > this.balance) throw new Error(`insufficient balance: have ${this.balance}, need ${amount}`);
    const { keep, send } = await this.wallet.send(amount, this.proofs, { includeFees: true });
    this.proofs = keep;
    await this.save();
    const token = getEncodedToken({ mint: this.mintUrl, unit: this.unit, proofs: send });
    return {
      token,
      refund: async () => {
        try {
          const back = await this.wallet.receive(token);
          this.proofs.push(...back);
          await this.save();
          return true;
        } catch {
          return false; // already spent by the payee
        }
      },
    };
  }
}
