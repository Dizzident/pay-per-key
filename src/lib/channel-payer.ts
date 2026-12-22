import type { Proof } from '@cashu/cashu-ts';
import {
  AmountRules,
  SpilmanSender,
  keysetAmounts,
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
import { writeMerged, type Merged, type ProofStore, type ViewerWallet } from './viewer-wallet.ts';

export { closeMessage, verifyCloseRequest, type CloseReply } from './channel-wire.ts';

/**
 * One channel as the payer keeps it: the NUT-XX sender state (keys, funding,
 * latest signed balance) plus what this app tracks around it.
 */
interface Stored extends SenderState {
  keyServer: string;
  /** The viewing (or other scope) this channel belongs to: it pays for nothing else (see ChannelWant.scope). */
  scope?: string;
  /** Value of the items actually bought. `balance` (signed) can be higher when signing ahead. */
  used?: number;
  /**
   * closed-remote: the receiver closed it; our change is still to be collected.
   * given: given away at pagehide and kept for the viewer's opt-in check
   * (`checkGiven`, from `checkAfter`); never paid from, settled or left over.
   */
  state: 'open' | 'closed-remote' | 'closed' | 'given';
  /** A given channel's check: not before this (unix seconds), after the channel's lifetime. */
  checkAfter?: number;
}

/** How a viewer wants a channel: its size, its lifetime, and how much to prepay with each signature. */
export interface ChannelWant {
  capacity: number;
  lifetime: number;
  /** Don't reuse a channel this close (seconds) to its expiry. */
  margin?: number;
  /**
   * Use (and open) only channels of this scope: e.g. one video viewing, so
   * a channel never links purchases from two viewings (GAPS V2). Without a
   * scope, any open channel to the receiver is reused.
   */
  scope?: string;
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
 * A given channel is checked (opt-in) only once the key server must have
 * closed it: after its expiry, plus this, plus a random wait of up to
 * CHECK_SPREAD, so the check's moment says little about the viewing's.
 */
const CHECK_MARGIN = 600;
const CHECK_SPREAD = 12 * 3600;

/** Most a receiver's clock may differ from ours (its time sets the channel's expiry). */
const MAX_CLOCK_GAP = 3600;

/**
 * A channel the payer will not open, for its viewer's privacy (an offer in
 * another keyset, no receiver time). Nothing was spent: pay per key instead.
 */
export class ChannelRefused extends Error {}

const isCurrent = (x: unknown): x is Stored => typeof x === 'object' && x !== null && 'channel_id' in x && 'sender_secret_key' in x;

/**
 * The wallet cannot fund a whole channel (ChannelWant.capacity). Found
 * before any request to the receiver, so it learns nothing: the viewing pays
 * per key, as an online viewer does. A smaller channel ("halving", until
 * 2026-12-22) would show the receiver and the mint a low balance.
 */
export class ShortOfFunds extends ChannelRefused {}

/**
 * The viewer's side of payment channels (NUT-XX Spilman channels, see
 * src/lib/spilman): at most one open channel per receiver, opened on first
 * use, paid by signing ever larger balances, and settled (closed, change
 * swept back into the wallet) when the viewer is done. The channel keys are
 * money: they are persisted next to the wallet's proofs.
 */
export class ChannelPayer {
  private readonly senders = new Map<string, SpilmanSender>();
  /** Each channel as this payer last read or wrote it (JSON): one that differs now was changed here. */
  private base = new Map<string, string>();
  /** Channels this payer forgot (given away, checked, never funded): dropped from the store whoever else wrote them. */
  private readonly forgotten = new Set<string>();
  /** Set by forgetGiven until written: every channel kept for a check is dropped from the store, whichever tab kept it. */
  private dropGiven = false;
  private readonly writes = { last: Promise.resolve() as Promise<unknown> };

  private constructor(
    readonly wallet: ViewerWallet,
    private readonly channels: Stored[],
    private readonly store?: ProofStore,
    private readonly opts: ChannelPayerOptions = {},
  ) {
    for (const c of channels) this.base.set(c.channel_id, JSON.stringify(c));
  }

  /** Entries in an older format are left in the store as they are (they are not used). */
  static async load(wallet: ViewerWallet, store?: ProofStore, opts: ChannelPayerOptions = {}): Promise<ChannelPayer> {
    const saved = await store?.load();
    const all = saved ? (JSON.parse(saved) as unknown[]) : [];
    return new ChannelPayer(wallet, all.filter(isCurrent), store, opts);
  }

  private queue: Promise<unknown> = Promise.resolve();
  /** Channel state changes run one at a time (two payments must not sign from the same old balance). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn);
    this.queue = p.catch(() => undefined);
    return p;
  }

  /**
   * Write this payer's changes to the store, never its whole list: other
   * tabs keep their channels in the same entry (audit 2026-12-22, F6). What
   * is stored now is read again; the channels this payer changed since it
   * last read or wrote them replace their stored copies; the ones it opened
   * are added; the ones it forgot are dropped; everything else stays as
   * stored. With localStorage this all happens before save() returns, so a
   * channel given away at pagehide leaves storage before its request goes.
   */
  private save(): Promise<void> {
    return this.store ? writeMerged(this.store, (current) => this.merged(current), this.writes) : Promise.resolve();
  }

  private merged(current: string | null): Merged {
    let stored: unknown[] = [];
    try {
      const all = current ? (JSON.parse(current) as unknown) : [];
      if (Array.isArray(all)) stored = all;
    } catch {
      /* unreadable: what this payer holds is all there is */
    }
    const now = new Map(this.channels.map((c) => [c.channel_id, JSON.stringify(c)]));
    const changed = (id: string) => now.has(id) && this.base.get(id) !== now.get(id);
    const out: unknown[] = [];
    const seen = new Set<string>();
    const dropped: string[] = [];
    for (const e of stored) {
      if (!isCurrent(e)) {
        out.push(e);
        continue;
      }
      seen.add(e.channel_id);
      if (this.forgotten.has(e.channel_id)) continue;
      if (this.dropGiven && e.state === 'given' && !now.has(e.channel_id)) {
        dropped.push(e.channel_id);
        continue;
      }
      out.push(changed(e.channel_id) ? this.channels.find((c) => c.channel_id === e.channel_id) : e);
    }
    // Opened here (or changed here after another tab dropped it): added. Unchanged and gone from the store: another tab forgot it.
    for (const c of this.channels) if (!seen.has(c.channel_id) && changed(c.channel_id)) out.push(c);
    const dropping = this.dropGiven;
    return {
      data: JSON.stringify(out),
      written: () => {
        this.base = now;
        for (const id of dropped) this.forgotten.add(id);
        if (dropping) this.dropGiven = false;
      },
    };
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
      scope: s.scope,
      checkAfter: s.checkAfter,
    }));
  }

  /**
   * Value in open channels not yet used: what comes back when they close
   * (including credit signed ahead, which an honest receiver refunds on a
   * cooperative close).
   */
  get lockedRemaining() {
    return this.channels.filter((s) => s.state === 'open' || s.state === 'closed-remote').reduce((t, s) => t + s.params.capacity - this.used(s), 0);
  }

  private usable(c: Stored, server: string, price: number, margin: number, scope: string | undefined, now = Math.floor(Date.now() / 1000)) {
    return c.keyServer === server && c.scope === scope && c.state === 'open' && c.status === 'open' && c.params.capacity - this.used(c) >= price && c.params.expiry_timestamp - now > margin;
  }

  /** Is there an open channel to `server` (in `scope`) with room for `price` more? */
  hasRoom(server: string, price: number, scope?: string) {
    return this.channels.some((c) => this.usable(c, server, price, 120, scope));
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
  /** What funding a channel of `capacity` takes in this wallet's keyset (no limit on one output's amount). */
  private fundingFor(capacity: number) {
    const k = keysetInfoFromWallet(this.wallet.wallet, this.wallet.wallet.keysetId);
    return new AmountRules(keysetAmounts(k.keys), 0, k.input_fee_ppk).minimumFundingAmount(capacity);
  }

  private async open(keyServer: string, price: number, want: ChannelWant): Promise<Stored> {
    const w = this.wallet;
    // Short of a whole channel: say so before asking the receiver anything (see ShortOfFunds).
    const wanted = Math.max(want.capacity, price);
    if (!w.canSend(this.fundingFor(wanted))) throw new ShortOfFunds(`insufficient balance for a channel of ${wanted} ${w.unit}: paying per key`);
    // A receiver taking several mints answers for the one named; others ignore the query (and the mint check below catches it).
    const offer = (await fetch(`${keyServer}/channel/info?mint=${encodeURIComponent(this.wallet.mintUrl)}`).then((r) => (r.ok ? r.json() : undefined), () => undefined)) as ChannelOffer | undefined;
    if (!offer?.receiver_pubkey) throw new Error('this key server does not take channel payments');
    if (normalizeMint(offer.mint) !== normalizeMint(w.mintUrl) || offer.unit !== w.unit) throw new Error('the key server takes another mint or unit');
    // The keyset this wallet pays tokens in, never one the receiver picks: a channel in a
    // keyset few wallets use would mark its change wherever it is spent.
    const own = w.wallet.keysetId;
    if (offer.keyset_id !== own && !offer.keyset_ids?.includes(own)) throw new ChannelRefused(`the key server does not take channels in this wallet's keyset (${own.slice(0, 10)}…)`);
    const keyset = keysetInfoFromWallet(w.wallet, own);
    if (offer.keyset_id === own && keyset.input_fee_ppk !== offer.input_fee_ppk) throw new Error('the key server quotes a different fee than the mint');
    const commitmentMode = chooseCommitmentMode(this.opts.commitmentMode ?? 'auto', keyset.rerandomize === true, offer);
    // The receiver's clock, not ours: a clock off by a few seconds tags every channel it sets up.
    const local = Math.floor(Date.now() / 1000);
    if (typeof offer.now !== 'number') throw new ChannelRefused('the key server does not say its time (an older version)');
    if (Math.abs(offer.now - local) > MAX_CLOCK_GAP) throw new ChannelRefused(`the key server's clock is ${Math.round((offer.now - local) / 60)} min away from this device's`);
    const now = offer.now;
    const create = (capacity: number) =>
      SpilmanSender.create(
        {
          receiverPubkey: offer.receiver_pubkey,
          mint: offer.mint,
          unit: offer.unit,
          keyset,
          capacity,
          expiry_timestamp: now + Math.min(Math.max(want.lifetime, offer.min_lifetime), offer.max_lifetime),
          setup_timestamp: now,
          maximum_amount_for_one_output: offer.maximum_amount_for_one_output,
          commitmentMode,
        },
        { persist: () => this.save() },
      );
    // The receiver's limits are the same for every viewer: a smaller maximum, or a limit on one output's
    // amount (which can raise the funding), may leave this wallet short after all; it pays per key then.
    const sender = await create(Math.min(wanted, offer.max_capacity));
    if (!w.canSend(sender.state.params.funding_token_amount)) throw new ShortOfFunds(`insufficient balance for this key server's channel: paying per key`);
    // Kept (with its key) before any money moves: if the funding swap's answer
    // is lost, settle() restores the funding from the mint and refunds it.
    const s = Object.assign(sender.state, { keyServer, used: 0, state: 'open' as const, ...(want.scope !== undefined && { scope: want.scope }) }) as Stored;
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
          this.forgotten.add(s.channel_id);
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
    let s = this.channels.find((c) => this.usable(c, keyServer, price, want.margin ?? 120, want.scope));
    let opened: { capacity: number } | undefined;
    if (!s) {
      try {
        s = await this.open(keyServer, price, want);
      } catch (e) {
        if (!/insufficient|not enough funds/i.test((e as Error).message)) throw e;
        // Short of cash: close our other channels (their unused money comes back) and try once more.
        // Only this scope's (or unscoped ones): another viewing's left-over channel stays put, as on load.
        const freed = await this.settleNow(undefined, { except: keyServer, ...(want.scope !== undefined ? { scope: want.scope } : { includeScoped: false }) });
        if (freed.returned === 0) throw e;
        // Still short: ShortOfFunds again, and the viewing pays per key.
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
  refresh(opts: { includeScoped?: boolean } = {}): Promise<number> {
    return this.serial(() => this.refreshNow(opts));
  }

  private async refreshNow(opts: { includeScoped?: boolean } = {}): Promise<number> {
    let found = 0;
    for (const s of this.channels.filter((c) => c.state === 'open' && c.status === 'open' && (opts.includeScoped !== false || c.scope === undefined))) {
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
   *
   * `scope`: only that scope's channels (the end of a viewing settles its own
   * channels, nothing else). `includeScoped: false`: leave every scoped
   * channel alone (see settleOnLoad).
   */
  settle(keyServer?: string, opts: { dueWithin?: number; scope?: string; includeScoped?: boolean } = {}): Promise<{ closed: number; returned: number; peers: string[] }> {
    return this.serial(() => this.settleNow(keyServer, opts));
  }

  /**
   * On page load: settle the unscoped channels left from an earlier visit,
   * but not scoped ones (a viewing interrupted by closing the tab). Taking a
   * viewing's change back later would tell the mint and the receiver, who
   * know that channel's outputs, that its viewer is back now: a timing link
   * between that viewing and this visit (test/linkability.test.ts), which
   * per-segment tokens never make. The receiver closes such a channel
   * itself before it expires (and is paid then); the viewer's unspent part
   * waits, in the channel list, until the viewer takes it back (settle()).
   */
  settleOnLoad(): Promise<{ closed: number; returned: number }> {
    return this.serial(async () => {
      await this.refreshNow({ includeScoped: false });
      return this.settleNow(undefined, { includeScoped: false });
    });
  }

  /** Open channels of a scope (a viewing), by id, oldest first. */
  openIn(scope: string): string[] {
    return this.channels.filter((c) => c.scope === scope && c.state === 'open' && c.status === 'open').map((c) => c.channel_id);
  }

  /** What is left of an open channel for items not bought yet (capacity less used); 0 if it is full or not open. */
  valueLeft(channelId: string): number {
    const c = this.channels.find((x) => x.channel_id === channelId && x.state === 'open' && x.status === 'open');
    return c ? Math.max(0, c.params.capacity - this.used(c)) : 0;
  }

  /**
   * The request that gives a channel away (docs/CHANNELS.md, "Leftover
   * channels"): the payer's close request with a final balance of the whole
   * capacity, which the receiver takes as a payment and closes at. Built now,
   * sent later (at pagehide, through OHTTP: web/give-away.ts); changes nothing.
   */
  giveAwayRequest(channelId: string): [url: string, init: RequestInit] {
    const c = this.channels.find((x) => x.channel_id === channelId && x.state === 'open' && x.status === 'open');
    if (!c) throw new Error(`no open channel ${channelId.slice(0, 8)}`);
    const body: CloseRequest = { sig: signCloseRequest(c.channel_id, c.sender_secret_key), final: this.sender(c).signBalance(c.params.capacity) };
    return [`${c.keyServer}/channel/${c.channel_id}/close`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }];
  }

  /**
   * A channel given away (web/give-away.ts): forgotten, or with `keep` (the
   * viewer's opt-in check) kept as 'given' until its check, due at a random
   * moment after its lifetime. Synchronous up to the store's save.
   */
  giveUp(channelId: string, keep = false) {
    const c = this.channels.find((x) => x.channel_id === channelId);
    if (!c) return;
    if (!keep) return this.forget(channelId);
    const spread = crypto.getRandomValues(new Uint32Array(1))[0]! % CHECK_SPREAD;
    c.state = 'given';
    c.checkAfter = c.params.expiry_timestamp + CHECK_MARGIN + spread;
    void this.save().catch(() => undefined);
  }

  /** Given channels whose check is due (and that no other tab has checked or forgotten since: see stillStored). */
  givenDue(now = Math.floor(Date.now() / 1000)): string[] {
    const stored = this.storedIds();
    return this.channels.filter((c) => c.state === 'given' && (c.checkAfter ?? 0) <= now && (!stored || stored.has(c.channel_id))).map((c) => c.channel_id);
  }

  /**
   * The channel ids in the store now, if it can be read at once (localStorage):
   * a channel kept for a check that another tab has since checked, or forgot
   * when the viewer turned the check off, is not in it any more.
   */
  private storedIds(): Set<string> | undefined {
    if (!this.store?.read) return undefined;
    try {
      const all = JSON.parse(this.store.read() ?? '[]') as unknown;
      return new Set(Array.isArray(all) ? all.filter(isCurrent).map((c) => c.channel_id) : []);
    } catch {
      return undefined;
    }
  }

  /**
   * The viewer turned the opt-in check off: forget every channel kept for a
   * check, in this payer and in the store (those other tabs kept too).
   * Nothing about them is kept on the device. Returns how many were
   * forgotten.
   */
  async forgetGiven(): Promise<number> {
    const ids = new Set(this.channels.filter((c) => c.state === 'given').map((c) => c.channel_id));
    for (const id of this.storedGiven()) ids.add(id);
    for (const c of this.channels.filter((x) => x.state === 'given')) {
      this.channels.splice(this.channels.indexOf(c), 1);
      this.senders.delete(c.channel_id);
      this.forgotten.add(c.channel_id);
    }
    this.dropGiven = true;
    await this.save();
    return ids.size;
  }

  /** Ids of channels kept for a check in the store (empty if it cannot be read at once). */
  private storedGiven(): string[] {
    try {
      const all = JSON.parse(this.store?.read?.() ?? '[]') as unknown;
      return Array.isArray(all) ? all.filter(isCurrent).filter((c) => c.state === 'given').map((c) => c.channel_id) : [];
    } catch {
      return [];
    }
  }

  /**
   * The opt-in check of one channel given away: did the give-away arrive? Asks
   * the mint alone (NUT-07 on the funding, NUT-09 restore of our commitment
   * outputs), never the key server. If a lost give-away left change at the
   * mint (the key server closed at the last balance), it is swept back; if
   * nobody closed it, it is refunded after expiry. Then the record is
   * forgotten. `done: false`: not settled yet (still open before expiry, or
   * the mint did not answer); try again later. The caller runs each check
   * alone, at its own moment: two together would link the two viewings.
   */
  checkGiven(channelId: string): Promise<{ returned: number; done: boolean }> {
    return this.serial(async () => {
      const stored = this.storedIds();
      if (stored && !stored.has(channelId)) {
        // Checked by another tab, or forgotten when the viewer turned the check off: nothing to ask.
        const i = this.channels.findIndex((c) => c.channel_id === channelId && c.state === 'given');
        if (i >= 0) this.channels.splice(i, 1);
        this.senders.delete(channelId);
        this.forgotten.add(channelId);
        return { returned: 0, done: true };
      }
      const r = await this.settleNow(undefined, { only: channelId });
      const c = this.channels.find((x) => x.channel_id === channelId);
      if (c?.state !== 'closed') return { returned: r.returned, done: false };
      this.forget(channelId);
      return { returned: r.returned, done: true };
    });
  }

  /**
   * Forget a channel given away: its keys, its funding, everything. It is
   * never paid from, settled, recovered or counted as left over again, and
   * the device keeps nothing that ties it to that viewing. Synchronous up to
   * the store's save (localStorage: written before this returns).
   */
  forget(channelId: string) {
    const i = this.channels.findIndex((c) => c.channel_id === channelId);
    if (i < 0) return;
    this.channels.splice(i, 1);
    this.senders.delete(channelId);
    this.forgotten.add(channelId);
    void this.save().catch(() => undefined);
  }

  /** Value waiting in scoped channels left by interrupted viewings (not settled on load). */
  get leftOver() {
    return this.channels.filter((s) => (s.state === 'open' || s.state === 'closed-remote') && s.scope !== undefined).reduce((t, s) => t + s.params.capacity - this.used(s), 0);
  }

  /** `only`: one given channel (checkGiven): the mint alone is asked, never the receiver. */
  private async settleNow(keyServer?: string, opts: { dueWithin?: number; except?: string; scope?: string; includeScoped?: boolean; only?: string } = {}): Promise<{ closed: number; returned: number; peers: string[] }> {
    let closed = 0;
    const peers: string[] = []; // whose channels were closed, for the viewer's log
    let returned = 0;
    const now = Math.floor(Date.now() / 1000);
    const w = this.wallet;
    const due = (c: Stored) => opts.dueWithin === undefined || c.params.expiry_timestamp - now <= opts.dueWithin;
    const inScope = (c: Stored) => (opts.scope !== undefined ? c.scope === opts.scope : opts.includeScoped !== false || c.scope === undefined);
    const candidates =
      opts.only !== undefined
        ? this.channels.filter((c) => c.channel_id === opts.only && c.state === 'given')
        : this.channels.filter((c) => (c.state === 'closed-remote' || (c.state === 'open' && due(c))) && (!keyServer || c.keyServer === keyServer) && c.keyServer !== opts.except && inScope(c));
    /**
     * Proofs the mint has just made for us (a sweep, a refund): add them as
     * they are. Never ask the mint about them (NUT-07): that would show it
     * their Ys, and it would recognise them when we spend them, linking this
     * channel to whatever they pay for next (test/linkability.test.ts).
     */
    const fresh = async (proofs: Proof[]) => {
      const before = w.balance;
      await w.add(proofs);
      return w.balance - before;
    };
    /** Proofs restored from the mint after a crash (perhaps taken, even spent, already): swapped for fresh ones. */
    const restored = async (proofs: Proof[]) => (proofs.length ? w.adopt(proofs) : 0);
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
        /** The receiver's close notice was taken: `proofs` are all our outputs (perhaps none). */
        let noticed = false;
        let refund: Proof[] | undefined;
        /** The refund came straight from our own refund swap (not restored from the mint). */
        let refundFresh = false;
        if (s.status === 'open' && opts.only === undefined) {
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
            if (reply.sender_signatures.length === mine) {
              proofs = await sender.acceptCloseNotice(w.wallet, reply as CloseNotice);
              noticed = true;
            }
          }
        }
        if (s.status === 'open') {
          // 2. The receiver is gone, silent, or recovered its close from the mint: ask the mint.
          const r = await sender.recover(w.wallet).catch(() => undefined);
          if (r?.status === 'closed') proofs = r.proofs;
          if (r?.status === 'refunded') refund = r.proofs;
        }
        // 3. Never closed and past expiry: take everything back with the refund key.
        if (s.status === 'open' && expired) {
          refund = await sender.reclaim(w.wallet).catch(() => undefined);
          refundFresh = !!refund;
        }
        if (s.status === 'open') {
          // Spent by a close that left us nothing: nothing to wait for. Otherwise still open at the receiver: try later.
          // (A given channel's check asks before expiry too: the funding was just asked about, by the same check.)
          if ((!expired && opts.only === undefined) || (await sender.fundingState(w.wallet).catch(() => 'unknown')) !== 'spent') continue;
        }
        if (s.status === 'refunded') {
          // The refund proofs: from the swap, or again from the mint if a crash lost them.
          returned += refund && refundFresh ? await fresh(refund) : await restored(refund ?? (await sender.refundProofs(w.wallet)));
        }
        if (s.status === 'closed') {
          // Our change, still locked to our per-proof keys: sweep it into the wallet (or, after a
          // crash, fetch what an earlier sweep gave), unless the fee would eat all of it.
          const swept = await sender.sweptProofs(w.wallet);
          if (swept) returned += await restored(swept);
          else {
            // (Not after a notice that left us nothing: asking the mint would only cost requests.)
            if (!proofs.length && !noticed) proofs = (await sender.recover(w.wallet).then((r) => (r.status === 'closed' ? r.proofs : []))) ?? [];
            if (proofs.length && sum(proofs) - w.wallet.getFeesForProofs(proofs).toNumber() > 0) returned += await fresh(await sender.sweep(w.wallet, proofs));
          }
        }
        s.state = 'closed';
        closed++;
        peers.push(s.keyServer);
        await this.save();
      } catch {
        // The mint or the receiver failed mid-way: the channel is still ours; try again later.
      }
    }
    return { closed, returned, peers };
  }
}
