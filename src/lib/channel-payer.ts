import type { Proof } from '@cashu/cashu-ts';
import {
  SpilmanSender,
  keysetInfoFromWallet,
  normalizeMint,
  type CloseNotice,
  type CommitmentMode,
  type SenderState,
} from './spilman/index.ts';
import {
  encodePaymentHeader,
  requestCode,
  signCloseRequest,
  type ChannelOffer,
  type ChannelStatus,
  type CloseReply,
  type CloseRequest,
} from './channel-wire.ts';
import type { ProofStore, ViewerWallet } from './viewer-wallet.ts';

export { closeMessage, verifyCloseRequest, type CloseReply } from './channel-wire.ts';

/**
 * One channel as the payer keeps it: the NUT-XX sender state (keys, funding,
 * latest signed balance) plus what this app tracks around it.
 */
interface Stored extends SenderState {
  keyServer: string;
  /** Value of the items actually bought. `balance` (signed) can be higher when signing ahead. */
  used?: number;
  /** closed-remote: the receiver closed it; our change is still to be collected. */
  state: 'open' | 'closed-remote' | 'closed';
}

/** How a viewer wants a channel: its size, its lifetime, and how much to prepay with each signature. */
export interface ChannelWant {
  capacity: number;
  lifetime: number;
  /** Don't reuse a channel this close (seconds) to its expiry. */
  margin?: number;
  /**
   * Sign for this much at a time instead of one key's price ("signing ahead").
   * Fewer signatures to make and check; the viewer risks losing up to this
   * much if the key server takes it and stops serving.
   */
  ahead?: number;
}

export interface ChannelPayerOptions {
  /**
   * Commitment mode of new channels. `auto` (default): rerandomized when the
   * mint advertises NUT-03 PR #463 (`nuts["3"].rerandomize`) and the
   * receiver accepts it, so the receiver's close cannot be blocked; else
   * ordinary. `ordinary`/`rerandomized`: only that mode (an error if the mint
   * or the receiver cannot do it).
   */
  commitmentMode?: 'auto' | CommitmentMode;
}

/**
 * The commitment mode for a new channel: what we want, what the mint
 * advertises, and what the receiver's offer accepts (no `commitment_modes`:
 * an older receiver, ordinary only).
 */
export function chooseCommitmentMode(want: 'auto' | CommitmentMode, mintRerandomizes: boolean, offer: Pick<ChannelOffer, 'commitment_modes'>): CommitmentMode {
  const accepted = offer.commitment_modes ?? ['ordinary'];
  const possible = accepted.filter((m) => m === 'ordinary' || (m === 'rerandomized' && mintRerandomizes));
  if (want !== 'auto') {
    if (!possible.includes(want)) throw new Error(`cannot open a ${want} channel: ${want === 'rerandomized' && !mintRerandomizes ? 'the mint does not advertise rerandomized swaps' : 'the key server does not accept it'}`);
    return want;
  }
  if (possible.includes('rerandomized')) return 'rerandomized';
  if (possible.includes('ordinary')) return 'ordinary';
  throw new Error(`the key server accepts only ${accepted.join(', ') || 'no'} channels, which this mint cannot do`);
}

const sum = (ps: Proof[]) => ps.reduce((t, p) => t + p.amount.toNumber(), 0);

/**
 * The viewer's side of payment channels (NUT-XX Spilman channels, see
 * src/lib/spilman): at most one open channel per receiver, opened on first
 * use, paid by signing ever larger balances, and settled (closed, change
 * swept back into the wallet) when the viewer is done. The channel keys are
 * money: they are persisted next to the wallet's proofs.
 */
export class ChannelPayer {
  private readonly senders = new Map<string, SpilmanSender>();

  private constructor(
    readonly wallet: ViewerWallet,
    private readonly channels: Stored[],
    /** Entries in an older format, kept untouched (they are not used). */
    private readonly legacy: unknown[],
    private readonly store?: ProofStore,
    private readonly opts: ChannelPayerOptions = {},
  ) {}

  static async load(wallet: ViewerWallet, store?: ProofStore, opts: ChannelPayerOptions = {}): Promise<ChannelPayer> {
    const saved = await store?.load();
    const all = saved ? (JSON.parse(saved) as unknown[]) : [];
    const isCurrent = (x: unknown): x is Stored => typeof x === 'object' && x !== null && 'channel_id' in x && 'sender_secret_key' in x;
    return new ChannelPayer(wallet, all.filter(isCurrent), all.filter((x) => !isCurrent(x)), store, opts);
  }

  private queue: Promise<unknown> = Promise.resolve();
  /** Channel state changes run one at a time (two payments must not sign from the same old balance). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn);
    this.queue = p.catch(() => undefined);
    return p;
  }

  private async save() {
    await this.store?.save(JSON.stringify([...this.legacy, ...this.channels]));
  }

  /** The NUT-XX sender for a stored channel; it reads and writes the stored object itself. */
  private sender(s: Stored): SpilmanSender {
    let sd = this.senders.get(s.channel_id);
    if (!sd) {
      sd = SpilmanSender.load(s, keysetInfoFromWallet(this.wallet.wallet, s.params.keyset_id), { persist: () => this.save() });
      this.senders.set(s.channel_id, sd);
    }
    return sd;
  }

  private used = (c: Stored) => c.used ?? c.balance;

  /** Channels, with what is still unspent in each. */
  list() {
    return this.channels.map((s) => ({
      channelId: s.channel_id,
      keyServer: s.keyServer,
      state: s.state,
      capacity: s.params.capacity,
      balance: s.balance,
      used: this.used(s),
      expiry: s.params.expiry_timestamp,
      unit: s.params.unit,
      mode: s.params.commitment_mode ?? ('ordinary' as const),
    }));
  }

  /**
   * Value in open channels not yet used: what comes back when they close
   * (including credit signed ahead, which an honest receiver refunds on a
   * cooperative close).
   */
  get lockedRemaining() {
    return this.channels.filter((s) => s.state !== 'closed').reduce((t, s) => t + s.params.capacity - this.used(s), 0);
  }

  private usable(c: Stored, server: string, price: number, margin: number, now = Math.floor(Date.now() / 1000)) {
    return c.keyServer === server && c.state === 'open' && c.status === 'open' && c.params.capacity - this.used(c) >= price && c.params.expiry_timestamp - now > margin;
  }

  /** Is there an open channel to `server` with room for `price` more? */
  hasRoom(server: string, price: number) {
    return this.channels.some((c) => this.usable(c, server, price, 120));
  }

  /**
   * An `X-PPK-Channel` header paying `price` more to `keyServer`. Opens a
   * channel (one mint swap) if there is none with room left; otherwise no
   * mint call at all.
   */
  pay(keyServer: string, price: number, want: ChannelWant, path?: string): Promise<{ header: string; channelId: string; opened?: { capacity: number }; undo: () => Promise<void> }> {
    return this.serial(() => this.payNow(keyServer, price, want, path));
  }

  /** Define, fund and announce a new channel to `keyServer`. */
  private async open(keyServer: string, price: number, want: ChannelWant): Promise<Stored> {
    // A receiver taking several mints answers for the one named; others ignore the query (and the mint check below catches it).
    const offer = (await fetch(`${keyServer}/channel/info?mint=${encodeURIComponent(this.wallet.mintUrl)}`).then((r) => (r.ok ? r.json() : undefined), () => undefined)) as ChannelOffer | undefined;
    if (!offer?.receiver_pubkey) throw new Error('this key server does not take channel payments');
    const w = this.wallet;
    if (normalizeMint(offer.mint) !== normalizeMint(w.mintUrl) || offer.unit !== w.unit) throw new Error('the key server takes another mint or unit');
    const keyset = keysetInfoFromWallet(w.wallet, offer.keyset_id);
    if (keyset.input_fee_ppk !== offer.input_fee_ppk) throw new Error('the key server quotes a different fee than the mint');
    const commitmentMode = chooseCommitmentMode(this.opts.commitmentMode ?? 'auto', keyset.rerandomize === true, offer);
    const now = Math.floor(Date.now() / 1000);
    const sender = await SpilmanSender.create(
      {
        receiverPubkey: offer.receiver_pubkey,
        mint: offer.mint,
        unit: offer.unit,
        keyset,
        capacity: Math.min(Math.max(want.capacity, price), offer.max_capacity),
        expiry_timestamp: now + Math.min(Math.max(want.lifetime, offer.min_lifetime), offer.max_lifetime),
        setup_timestamp: now,
        maximum_amount_for_one_output: offer.maximum_amount_for_one_output,
        commitmentMode,
      },
      { persist: () => this.save() },
    );
    // Kept (with its key) before any money moves: if the funding swap's answer
    // is lost, settle() restores the funding from the mint and refunds it.
    const s = Object.assign(sender.state, { keyServer, used: 0, state: 'open' as const }) as Stored;
    this.channels.push(s);
    this.senders.set(s.channel_id, sender);
    await this.save();
    try {
      await sender.acceptFunding(await w.sendToOutputs(s.params.funding_token_amount, sender.fundingOutputData()));
    } catch (e) {
      // The swap may have gone through with its answer lost: the funding
      // outputs are deterministic, so ask the mint (NUT-09).
      const restored = await sender.restoreFunding(w.wallet).catch(() => undefined);
      if (!restored) {
        if (restored === false) {
          // The mint signed nothing: nothing is locked; forget the channel.
          this.channels.splice(this.channels.indexOf(s), 1);
          this.senders.delete(s.channel_id);
        } else s.state = 'closed-remote'; // unknown: settle() finds out (and refunds after expiry)
        await this.save();
        throw e;
      }
    }
    const res = await fetch(`${keyServer}/channel/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sender.openMessage()),
    });
    if (!res.ok) {
      // Not usable: settle() refunds it after expiry.
      s.state = 'closed-remote';
      await this.save();
      throw new Error(`key server refused the channel: ${await res.text()} (the funding is refundable after expiry)`);
    }
    return s;
  }

  private async payNow(keyServer: string, price: number, want: ChannelWant, path?: string) {
    let s = this.channels.find((c) => this.usable(c, keyServer, price, want.margin ?? 120));
    let opened: { capacity: number } | undefined;
    if (!s) {
      try {
        s = await this.open(keyServer, price, want);
      } catch (e) {
        if (!/insufficient|not enough funds/i.test((e as Error).message)) throw e;
        // Short of cash: close our other channels (their unused money comes back) and try once more.
        const freed = await this.settleNow(undefined, { except: keyServer });
        if (freed.returned === 0) throw e;
        s = await this.open(keyServer, price, want);
      }
      opened = { capacity: s.params.capacity };
    }
    const sender = this.sender(s);
    const before = { balance: s.balance, signature: s.signature, used: this.used(s) };
    const spentAfter = before.used + price;
    // Pay from credit already signed if it covers this item; otherwise sign a
    // new balance, `ahead` beyond what this item needs (capped at capacity).
    const balance = spentAfter <= s.balance && s.signature ? s.balance : Math.min(s.params.capacity, Math.max(spentAfter, before.used + (want.ahead ?? price)));
    const update = await sender.pay(balance);
    s.used = spentAfter;
    await this.save();
    const header = encodePaymentHeader({ ...update, ...(path && { code: requestCode(sender.channel.channelSecret, s.channel_id, path, balance) }) });
    const st = s;
    const undo = () =>
      this.serial(async () => {
        // Only if nothing was signed on top of it since.
        if (st.balance === balance && st.used === spentAfter) Object.assign(st, before);
        await this.save();
      });
    return { header, channelId: s.channel_id, opened, undo };
  }

  /** Ask each receiver about our open channels, and note any it has closed (their change is collected by `settle`). */
  refresh(): Promise<number> {
    return this.serial(() => this.refreshNow());
  }

  private async refreshNow(): Promise<number> {
    let found = 0;
    for (const s of this.channels.filter((c) => c.state === 'open' && c.status === 'open')) {
      const st = await fetch(`${s.keyServer}/channel/${s.channel_id}`)
        .then((r) => (r.ok ? (r.json() as Promise<ChannelStatus>) : undefined))
        .catch(() => undefined);
      if (st?.closed) {
        s.state = 'closed-remote';
        found++;
      }
    }
    if (found) await this.save();
    return found;
  }

  /**
   * Buy one item: pay `price` more through the channel to `keyServer` and
   * fetch `keyUrl`. If the receiver has closed the channel in the meantime
   * (e.g. to collect its earnings), mark it closed (its change is collected by
   * `settle`) and pay through a new one.
   */
  async buy(
    keyServer: string,
    keyUrl: string,
    price: number,
    want: ChannelWant,
    headers: Record<string, string> = {},
  ): Promise<{ res: Response; opened?: { capacity: number } }> {
    let opened: { capacity: number } | undefined;
    const path = new URL(keyUrl).pathname;
    for (let attempt = 0; ; attempt++) {
      const p = await this.pay(keyServer, price, want, path);
      opened ??= p.opened;
      const res = await fetch(keyUrl, { headers: { ...headers, 'X-PPK-Channel': p.header } });
      if (res.status === 400 && attempt === 0) {
        const why = await res.text();
        if (/channel closed|channel blocked|unknown channel|too close to expiry/.test(why)) {
          // That last payment bought nothing: take it back, and stop using the channel.
          await p.undo();
          const s = this.channels.find((c) => c.channel_id === p.channelId && c.state === 'open');
          if (s) {
            s.state = 'closed-remote';
            await this.save();
          }
          continue;
        }
        // Some other refusal: take the payment back and hand back an equivalent response (the body was read).
        await p.undo();
        return { res: new Response(why, { status: res.status, headers: res.headers }), opened };
      }
      if (!res.ok) {
        // Refused (busy, not held, …): it served nothing for this payment, so
        // take it back. If the server kept the signature anyway, the next
        // payment re-signs the same balance, so nothing is ever paid twice;
        // a server that also counted it as used gains one item at most.
        await p.undo();
      }
      return { res, opened };
    }
  }

  /**
   * Ask each receiver (or just one) to close now, at what we actually used,
   * and sweep our change back into the wallet. If the receiver already
   * closed, or is gone, recover our outputs from the mint (NUT-09) instead.
   * Expired channels nobody closed are refunded.
   */
  settle(keyServer?: string, opts: { dueWithin?: number } = {}): Promise<{ closed: number; returned: number }> {
    return this.serial(() => this.settleNow(keyServer, opts));
  }

  private async settleNow(keyServer?: string, opts: { dueWithin?: number; except?: string } = {}): Promise<{ closed: number; returned: number }> {
    let closed = 0;
    let returned = 0;
    const now = Math.floor(Date.now() / 1000);
    const w = this.wallet;
    const due = (c: Stored) => opts.dueWithin === undefined || c.params.expiry_timestamp - now <= opts.dueWithin;
    const candidates = this.channels.filter(
      (c) => (c.state === 'closed-remote' || (c.state === 'open' && due(c))) && (!keyServer || c.keyServer === keyServer) && c.keyServer !== opts.except,
    );
    /** Add proofs to the wallet, skipping any already spent (or already held); returns the value added. */
    const take = async (proofs: Proof[]) => {
      if (!proofs.length) return 0;
      const states = await w.wallet.checkProofsStates(proofs);
      const before = w.balance;
      await w.add(proofs.filter((_, i) => states[i]?.state === 'UNSPENT'));
      return w.balance - before;
    };
    for (const s of candidates) {
      try {
        const sender = this.sender(s);
        if (s.status === 'unfunded') {
          // The funding swap's answer was lost: did the mint sign our funding outputs?
          const restored = await sender.restoreFunding(w.wallet).catch(() => undefined);
          if (restored === undefined) continue; // the mint did not answer: try again later
          if (!restored) {
            // The funding swap never happened: nothing is locked.
            s.state = 'closed';
            await this.save();
            continue;
          }
        }
        const expired = now > s.params.expiry_timestamp;
        let proofs: Proof[] = [];
        let refund: Proof[] | undefined;
        if (s.status === 'open') {
          // 1. Ask the receiver to close now and hand back our outputs' signatures.
          // Signed ahead but not used (or never used): offer to settle for what we bought.
          const used = this.used(s);
          const body: CloseRequest = {
            sig: signCloseRequest(s.channel_id, s.sender_secret_key),
            ...((used < s.balance || s.balance === 0) && { final: sender.signBalance(used) }),
          };
          const reply = await fetch(`${s.keyServer}/channel/${s.channel_id}/close`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }).then((r) => (r.ok ? (r.json() as Promise<CloseReply>) : undefined), () => undefined);
          if (reply?.executed) {
            const mine = sender.channel.commitmentOutputs(reply.balance).filter((o) => o.context === 'sender').length;
            if (reply.sender_signatures.length === mine) proofs = await sender.acceptCloseNotice(w.wallet, reply as CloseNotice);
          }
        }
        if (s.status === 'open') {
          // 2. The receiver is gone, silent, or recovered its close from the mint: ask the mint.
          const r = await sender.recover(w.wallet).catch(() => undefined);
          if (r?.status === 'closed') proofs = r.proofs;
          if (r?.status === 'refunded') refund = r.proofs;
        }
        // 3. Never closed and past expiry: take everything back with the refund key.
        if (s.status === 'open' && expired) refund = await sender.reclaim(w.wallet).catch(() => undefined);
        if (s.status === 'open') {
          // Spent by a close that left us nothing: nothing to wait for. Otherwise still open at the receiver: try later.
          if (!expired || (await sender.fundingState(w.wallet).catch(() => 'unknown')) !== 'spent') continue;
        }
        if (s.status === 'refunded') {
          // The refund proofs: from the swap, or again from the mint if a crash lost them.
          returned += await take(refund ?? (await sender.refundProofs(w.wallet)));
        }
        if (s.status === 'closed') {
          // Our change, still locked to our per-proof keys: sweep it into the wallet (or, after a
          // crash, fetch what an earlier sweep gave), unless the fee would eat all of it.
          const swept = await sender.sweptProofs(w.wallet);
          if (swept) returned += await take(swept);
          else {
            if (!proofs.length) proofs = (await sender.recover(w.wallet).then((r) => (r.status === 'closed' ? r.proofs : []))) ?? [];
            if (proofs.length && sum(proofs) - w.wallet.getFeesForProofs(proofs).toNumber() > 0) returned += await take(await sender.sweep(w.wallet, proofs));
          }
        }
        s.state = 'closed';
        closed++;
        await this.save();
      } catch {
        // The mint or the receiver failed mid-way: the channel is still ours; try again later.
      }
    }
    return { closed, returned };
  }
}
