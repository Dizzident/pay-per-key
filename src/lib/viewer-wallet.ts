import {
  Wallet,
  MeltQuoteState,
  MintQuoteState,
  deserializeProofs,
  getDecodedToken,
  getEncodedToken,
  getTokenMetadata,
  serializeProofs,
  type OutputDataLike,
  type OutputType,
  type P2PKOptions,
  type Proof,
} from '@cashu/cashu-ts';

const total = (proofs: Proof[]) => proofs.reduce((sum, p) => sum + p.amount.toNumber(), 0);

/**
 * The largest proof a top-up (or a token received) makes, if the mint has
 * that amount. A proof's amount is visible when it is made and when it is
 * spent; one few wallets hold (a single 4,096 from a 4,096-sat top-up) can
 * be followed from the top-up to the viewing that spends it, and its change
 * (2,048, 1,024, ...) on to the next (test/linkability.test.ts, "amounts (b),
 * (c)"). Capped, every wallet holds the same few amounts. 64: above one
 * 16-key channel's funding at 1–3 sat a key, so a channel is funded from
 * one or a few such proofs.
 */
export const STANDARD_PROOF_CAP = 64;
/** At most this many outputs in one mint request: a top-up so large that it would need more raises the cap (to a power of two) for that top-up. */
export const MAX_STANDARD_OUTPUTS = 500;

/**
 * `amount` as proofs of at most `cap` (the largest amount the mint has at or
 * under it), the rest split into powers of two, largest first.
 */
export function standardDenominations(amount: number, mintAmounts: number[], cap = STANDARD_PROOF_CAP, maxOutputs = MAX_STANDARD_OUTPUTS): number[] {
  const desc = [...new Set(mintAmounts)].sort((a, b) => b - a);
  let top = desc.find((a) => a <= cap) ?? desc[desc.length - 1]!;
  // Too many outputs: raise the cap, as little as it takes.
  while (Math.floor(amount / top) > maxOutputs && desc.some((a) => a > top)) top = desc.filter((a) => a > top).pop()!;
  const out: number[] = [];
  let rest = amount;
  for (let n = Math.floor(rest / top); n > 0; n--) out.push(top);
  rest -= out.length * top;
  for (const a of desc) while (a <= rest && a < top) {
    out.push(a);
    rest -= a;
  }
  if (rest !== 0) throw new Error(`cannot split ${amount} into the mint's amounts`);
  return out;
}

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
 * With `entries` (the browser's store, src/web/local-store.ts), each item
 * has an entry of its own: each proof, each Lightning payment in flight, each
 * channel. Several tabs of an origin share the store, each with its own copy
 * in memory, and a tab writes only the entries of what it added, changed or
 * removed. Two tabs that write at the same moment then write different
 * entries, so neither write can erase the other (audit 2026-12-22, R1). The
 * single entry (`load`/`save`) then only holds data from before entries,
 * which is moved into them on load.
 *
 * Without `entries`, everything is one entry (a file in Node). A writer never
 * puts its whole list over what is stored: it reads the entry again and
 * writes back only its own changes. `read` reads what is stored now, at once:
 * only for a store whose `save` also writes at once. The read and the write
 * then happen together. Without it, the entry is read with `load` first and
 * written after that answer, one write at a time. That is safe for one
 * process, and for tabs whose writes come apart; tabs of one browser that
 * write at the same moment each merge into their own stale copy (R1), which
 * is why the browser uses `entries`.
 */
export interface ProofStore {
  load(): Promise<string | null>;
  save(data: string): Promise<void>;
  read?(): string | null;
  entries?: Entries;
}

/**
 * A store's items, one entry each, each read and written alone and at once
 * (localStorage: one key each). One writer's change to an item is one entry
 * written or removed, never a rewrite of what other writers own.
 */
export interface Entries {
  /** Every entry now, by id. */
  all(): Map<string, string>;
  get(id: string): string | null;
  set(id: string, data: string): void;
  remove(id: string): void;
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
/** Entry ids in a wallet store with `entries`: one per proof (by secret), one per Lightning payment in flight (by quote). */
const proofEntry = (secret: string) => `p:${secret}`;
const meltEntry = (quote: string) => `m:${quote}`;

/** A wallet's proofs and Lightning payments in flight, from its entries. */
function readEntries(e: Entries): { list: string[]; pending: PendingMelt[] } {
  const list: string[] = [];
  const pending: PendingMelt[] = [];
  for (const [id, data] of e.all()) {
    try {
      if (id.startsWith('p:') && deserializeProofs([data]).length === 1) list.push(data);
      else if (id.startsWith('m:')) pending.push(JSON.parse(data) as PendingMelt);
    } catch {
      /* unreadable: skipped */
    }
  }
  return { list, pending };
}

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
    let list = Array.isArray(data) ? data : data.proofs;
    let pending = Array.isArray(data) ? [] : (data.pendingMelts ?? []);
    const e = opts.store?.entries;
    if (e && opts.store) {
      // Proofs kept in the single entry (before entries): each into its own entry, unless one is there already, then the single entry goes.
      // What is added comes first: a crash in between leaves both, never neither.
      const one = serializeProofs(deserializeProofs(list));
      deserializeProofs(list).forEach((p, i) => e.get(proofEntry(p.secret)) === null && e.set(proofEntry(p.secret), one[i]!));
      for (const m of pending) if (e.get(meltEntry(m.quote)) === null) e.set(meltEntry(m.quote), JSON.stringify(m));
      if (saved) await opts.store.save('');
      ({ list, pending } = readEntries(e));
    }
    return new ViewerWallet(wallet, mintUrl, unit, deserializeProofs(list), opts.store, pending);
  }

  /** Value held aside in Lightning payments the mint has not settled or failed yet (see settlePending). */
  get pendingBalance(): number {
    return this.pendingMelts.reduce((t, m) => t + total(deserializeProofs(m.proofs)), 0);
  }

  get balance(): number {
    return total(this.proofs);
  }

  /** New proofs for `amount` from outside the wallet (a top-up, a token received): standard amounts (standardDenominations), the wallet's usual secrets. */
  private standardOutputs(amount: number) {
    const mintAmounts = Object.keys(this.wallet.getKeyset().keys).map(Number);
    return { ...this.wallet.defaultOutputType(), denominations: standardDenominations(amount, mintAmounts) } as OutputType;
  }

  /**
   * Which proofs a swap paying `amount` spends: the smallest single proof that
   * covers it with its fee; else the largest ones, as few as cover it. The
   * mint sees the inputs' amounts together: several small proofs spent at
   * once (8 and 16, say, left from one top-up's odd amount) can show which
   * top-up they came from, where one proof, or several of the cap
   * (STANDARD_PROOF_CAP, which every wallet holds), shows little
   * (test/linkability.test.ts, "amounts (b), (c)"). The library spends from
   * these (it may use fewer); the others are not offered.
   */
  private inputsFor(amount: number): Proof[] | undefined {
    const fee = (ps: Proof[]) => this.wallet.getFeesForProofs(ps).toNumber();
    const asc = [...this.proofs].sort((a, b) => a.amount.toNumber() - b.amount.toNumber());
    const one = asc.find((p) => p.amount.toNumber() - fee([p]) >= amount);
    if (one) return [one];
    const out: Proof[] = [];
    let sum = 0;
    for (const p of asc.reverse()) {
      out.push(p);
      sum += p.amount.toNumber();
      if (sum - fee(out) >= amount) return out;
    }
    return undefined;
  }

  /**
   * Could the wallet send `amount` now, its input fees included? (Offline.)
   * Not the library's selection (cashu-ts 4.15): with many proofs of one
   * amount and one proof of exactly `amount`, it often finds none, because
   * its improvement step swaps in the exact proof before counting that
   * proof's fee (seen with 312 proofs of 64 and one of 32, asked for 32).
   */
  canSend(amount: number): boolean {
    return amount <= this.balance && this.inputsFor(amount) !== undefined;
  }

  private queue: Promise<unknown> = Promise.resolve();
  /**
   * Run wallet changes one at a time. Each change reads the proof list, waits
   * for the mint, then writes it back: two at once could restore proofs the
   * other just spent (counting money that is gone) or drop ones it just added.
   * Each starts from the store as it is now (see sync).
   */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(() => {
      this.sync();
      return fn();
    });
    this.queue = p.catch(() => undefined);
    return p;
  }

  /**
   * With `entries`: drop the proofs (and Lightning payments in flight) another
   * tab has spent (or settled) since this wallet last read or wrote them, so
   * this wallet never offers them again. Proofs another tab added stay that
   * tab's until the next page load, as before.
   */
  private sync() {
    const e = this.store?.entries;
    if (!e) return;
    const gone = new Set([...this.baseProofs].filter((s) => e.get(proofEntry(s)) === null));
    if (gone.size) {
      this.proofs = this.proofs.filter((p) => !gone.has(p.secret));
      for (const s of gone) this.baseProofs.delete(s);
    }
    const settled = new Set([...this.baseMelts].filter((q) => e.get(meltEntry(q)) === null));
    if (settled.size) {
      this.pendingMelts = this.pendingMelts.filter((m) => !settled.has(m.quote));
      for (const q of settled) this.baseMelts.delete(q);
    }
  }

  /**
   * Write this wallet's changes since it last read or wrote the store: the
   * proofs it added or spent, the payments it started or settled. Proofs
   * another tab added or spent stay as that tab left them (see ProofStore).
   * With `entries`, each change is its own entry, written at once.
   */
  private async save() {
    if (!this.store) return;
    if (this.store.entries) return this.saveEntries(this.store.entries);
    await writeMerged(this.store, (current) => this.merged(current), this.writes);
  }

  private saveEntries(e: Entries) {
    const mine = new Set(this.proofs.map((p) => p.secret));
    const myMelts = new Set(this.pendingMelts.map((m) => m.quote));
    const added = this.proofs.filter((p) => !this.baseProofs.has(p.secret));
    const one = serializeProofs(added);
    // What is added first: a crash between two writes leaves a spent proof listed (the mint refuses it), never change lost.
    added.forEach((p, i) => e.set(proofEntry(p.secret), one[i]!));
    for (const m of this.pendingMelts) if (!this.baseMelts.has(m.quote)) e.set(meltEntry(m.quote), JSON.stringify(m));
    for (const s of this.baseProofs) if (!mine.has(s)) e.remove(proofEntry(s));
    for (const q of this.baseMelts) if (!myMelts.has(q)) e.remove(meltEntry(q));
    this.baseProofs = mine;
    this.baseMelts = myMelts;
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
      const minted = await this.wallet.mintProofsBolt11(amount, quote, undefined, this.standardOutputs(amount));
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
      const offered = this.inputsFor(amount) ?? this.proofs;
      const { keep, send } = await this.wallet.ops.send(amount, offered).asCustom(outputs).run();
      // `keep` is what is left of the proofs offered; the rest were never offered.
      const was = new Set(offered.map((p) => p.secret));
      this.proofs = [...this.proofs.filter((p) => !was.has(p.secret)), ...keep];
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
      const amount = getTokenMetadata(token).amount.toNumber();
      // The fee the swap takes comes out of the outputs: split what is left.
      const fee = this.wallet.getFeesForProofs(getDecodedToken(token, this.wallet.keyChain.getAllKeysetIds()).proofs).toNumber();
      const got = await this.wallet.receive(token, privkey ? { privkey } : undefined, this.standardOutputs(amount - fee));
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
