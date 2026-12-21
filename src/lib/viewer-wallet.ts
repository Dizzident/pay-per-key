import { readFile, writeFile } from 'node:fs/promises';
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

/**
 * Minimal ecash wallet for a viewer: holds bearer proofs from one mint in a
 * JSON file. The mint cannot link a withdrawal (top-up) to a later spend: that
 * unlinkability is what makes the viewer anonymous to the key server.
 */
export class ViewerWallet {
  private constructor(
    readonly wallet: Wallet,
    readonly mintUrl: string,
    readonly unit: string,
    private proofs: Proof[],
    private readonly file?: string,
  ) {}

  static async open(mintUrl: string, opts: { file?: string; unit?: string } = {}): Promise<ViewerWallet> {
    const unit = opts.unit ?? 'sat';
    const wallet = new Wallet(mintUrl, { unit });
    await wallet.loadMint();
    let proofs: Proof[] = [];
    if (opts.file) {
      try {
        proofs = deserializeProofs(JSON.parse(await readFile(opts.file, 'utf8')) as string[]);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
    return new ViewerWallet(wallet, mintUrl, unit, proofs, opts.file);
  }

  get balance(): number {
    return total(this.proofs);
  }

  private async save() {
    if (this.file) await writeFile(this.file, JSON.stringify(serializeProofs(this.proofs)), { mode: 0o600 });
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
