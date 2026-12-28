import { jsonAtMost, said } from './read-limit.ts';
import { OutputData, deserializeProofs, serializeProofs, type Proof } from '@cashu/cashu-ts';
import { sha256Hex } from './iso.ts';
import {
  AmountRules,
  SpilmanError,
  SpilmanSender,
  keysetAmounts,
  keysetInfoFromWallet,
  normalizeMint,
  restoreOwnOutputs,
  sweepOutputsFor,
  sweepWithKeys,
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
  type OpeningPayment,
} from './channel-wire.ts';
import type { ChannelStart } from './min-buy.ts';
import { moveOnce, writeMerged, type Entries, type Merged, type ProofStore, type ViewerWallet } from './viewer-wallet.ts';
import { holdLock, ifFree, lateWrites, liveViewings } from './viewing-lock.ts';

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
  /** Of the balance, what does not come back whatever was bought: the minimum of what was started on it (lib/min-buy.ts). */
  floor?: number;
  /** What was started on it that has a minimum. */
  started?: string[];
  /** Opened with its first payment, for `started[0]` from this segment on: told again the same way. */
  startIndex?: number;
  /** That first payment, until `buy` has told its caller of it. */
  untold?: number;
  /**
   * The receiver's clock minus this device's when the channel opened (seconds). The expiry is in the receiver's
   * time, so it is judged in that time: a device clock up to an hour off must not make a channel look expired
   * from its start (review R2). Absent: 0 (channels opened before 2026-12-23).
   */
  skew?: number;
  /**
   * closed-remote: the receiver closed it; our change is still to be collected.
   * given: given away at pagehide and kept for the viewer's opt-in check
   * (`checkGiven`, from `checkAfter`); never paid from, settled or left over.
   * change: closed, and our change (`change`) waits to be swept into the
   * wallet at its own moment (`sweepAfter`; ChannelPayerOptions.changeDelaySec).
   * Such a record is not the channel any more (see bareChange): it keeps only
   * what the sweep needs (`change`, `changeKeys`, `sweepAfter`,
   * `sweep_outputs`), under an id of its own; none of the other fields.
   */
  state: 'open' | 'closed-remote' | 'closed' | 'given' | 'change';
  /** Our outputs of the close (state 'change'), as the receiver's close notice gave them: swept later without asking the mint about them first. */
  change?: ReturnType<typeof serializeProofs>;
  /** The key that spends each of `change`'s proofs (state 'change'), worked out at the close: the sweep needs nothing of the channel. */
  changeKeys?: string[];
  /** When `change` is swept (unix seconds), not before. */
  sweepAfter?: number;
  /** A given channel's check: not before this (unix seconds), after the channel's lifetime. */
  checkAfter?: number;
  /**
   * The last payment's request got no answer (a network error): the receiver
   * may not have it. Its value counts as left (valueLeft), so a give-away
   * still pays it: a full channel is given away rather than forgotten
   * (audit RS4).
   */
  unconfirmed?: number;
  /**
   * Closed, but the wallet could not store what came back (storage full,
   * audit Q2), since this moment (unix seconds): kept, with what it takes
   * to fetch that money from the mint again, until the wallet has stored it
   * (see retire). Every other closed channel is forgotten (audit Q1).
   */
  unstored?: number;
  /** The receiver had no room for it (state 'closed-remote'): its signature on giving everything back, for the next settle. */
  cancel?: string;
}

/** The Web Lock a tab holds on a channel it keeps for its wallet (unstored), so another tab leaves it alone (lib/viewing-lock.ts). */
const UNSTORED_LOCK = 'ppk-unstored:';
/** The Web Lock a tab holds while it sweeps a record's change, so no other tab sweeps the same one meanwhile (round 4). */
const SWEEP_LOCK = 'ppk-sweep:';
/** Without Web Locks, a channel kept for a wallet is taken for its page's only after this long (seconds). */
const UNSTORED_ORPHAN_AFTER = 86_400;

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
  /**
   * What the scope (a viewing) may spend at this receiver in all (its rest
   * and its budget allowing): its first channel opens only if the wallet can
   * fund every channel that takes, so a viewing never switches from a
   * channel to per-key tokens part-way, which would show the receiver a
   * balance threshold (review R9). Default: one channel.
   */
  total?: number;
  /** What is bought here has a minimum to start (lib/min-buy.ts): the first payment for it on a channel covers that, for good. */
  start?: ChannelStart;
  /** Pay nothing (and open nothing) if this purchase would cost more than this: what does not come back, the minimum included. */
  most?: number;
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
  /**
   * The shortest channel lifetime accepted (seconds, default 900): an offer
   * whose `max_lifetime` is shorter (and shorter than asked for) is refused,
   * and the viewing pays per key. A key server offering short lifetimes
   * would otherwise get a channel per key, each given away at a closed tab
   * (review R2, C2). Tests of expiry set it lower.
   */
  minLifetime?: number;
  /**
   * How long to wait for a key server's answer (ms, default 30 s) on what the
   * payer's queue waits for: a channel's offer, its open, its status, its
   * close. No answer counts as none (as a network error): a close then asks
   * the mint, and what is left is for a later settle. So a key server that
   * never answers cannot hold a viewing's settle, and its lock, for the
   * page's life (audit FS6).
   */
  timeoutMs?: number;
  /**
   * When the change of a closed channel is swept into the wallet (seconds after the close, uniform in
   * [min, max], from crypto.getRandomValues; default [600, 43_200], as the key server sweeps its part: a sweep's
   * moment then says nothing of whose it is). The mint sees the close's outputs, and the sweep's inputs are some
   * of them: a sweep right after the close shows the mint how the close splits, so the balance, which the key
   * server's later sweep is there to hide (review 2026-12-23, item 6). [0, 0]: at the close, as until then.
   * Each is done at least a day before its proofs' keyset expires (NUT-02 final_expiry). Our commitment outputs
   * are P2PK to our own blinded keys, with no locktime and no refund path: waiting puts nothing at risk but that
   * expiry. Only change the receiver's close notice gave is kept for later; change fetched from the mint (NUT-09)
   * has shown the mint the split already, and is swept at once. Default [0, 0] when CHANGE_LATER is false, and for
   * a payer with no store: kept in memory only, waiting change would be lost when the process ends.
   */
  changeDelaySec?: [number, number];
  /**
   * Who sweeps change that is due: this payer, on a timer, each at its moment (`timer`, default), or the
   * caller (`caller`: `changeDue`, `sweepChange`), as the app's scheduler does, which keeps each sweep alone and
   * away from viewings (web/give-away.ts, scheduleChecks).
   */
  sweepsBy?: 'timer' | 'caller';
}

/**
 * The one setting for the viewer's later change sweep (review 2026-12-23, item 6). true: change the receiver's close
 * notice gave is swept 10 min to 12 h after the close (changeDelaySec's default; in the app, by its scheduler, which
 * reads this too). false: at the close, as until then, everywhere. The owner has not yet decided (2026-12-24)
 * whether it stays the default or becomes a labelled opt-in: either is a change here, or, for an opt-in, the app
 * reading the viewer's setting where it reads this (web/tube/resilience.ts).
 */
export const CHANGE_LATER = true;
/** ChannelPayerOptions.changeDelaySec's default (with CHANGE_LATER). */
const CHANGE_DELAY_SEC: [number, number] = [600, 43_200];
/** Change is swept at least this long before its keyset expires (NUT-02 final_expiry), whatever its delay. */
const SWEEP_BEFORE_KEYSET_EXPIRY = 86_400;
/**
 * Change waiting whose keyset expires (NUT-02 final_expiry) within this is offered to the viewer too: listed with the
 * date, counted as left over, and swept by "Close all" (review 2026-12-23 round 3). Its own moment still comes, a day
 * before the expiry at the latest; but in the app a sweep waits for a quiet moment (no viewing busy, nor one in the
 * last 10 minutes, nor the load's own settle), and a viewer whose visits are all shorter than that never has one. For
 * them nothing else brings it back without linking it to the visit, so the viewer decides.
 */
const URGENT_BEFORE_KEYSET_EXPIRY = 7 * 86_400;
/** A sweep that failed is tried again no sooner than this (seconds). */
const SWEEP_RETRY_MIN = 60;

/** ChannelPayerOptions.timeoutMs's default. */
const KEY_SERVER_TIMEOUT_MS = 30_000;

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
/** How long a key waits for the change of the channel its purchase found closed (review R6, C5). */
const COLLECT_WAIT_MS = 1000;

/**
 * A channel the payer will not open, for its viewer's privacy (an offer in
 * another keyset, no receiver time). Nothing was spent: pay per key instead.
 */
export class ChannelRefused extends Error {}

// (A record of change kept for its later sweep, in any state: waiting ('change'), or swept and kept until the wallet
// has stored its money ('closed', unstored). Round 3 of the review, finding 3: only 'change' was read, so change swept
// while storage was full was never found again.)
const isCurrent = (x: unknown): x is Stored =>
  typeof x === 'object' && x !== null && 'channel_id' in x && ('sender_secret_key' in x || 'changeKeys' in x || (x as { state?: unknown }).state === 'change');
/** Kept for its change's later sweep, with nothing of its channel (bareChange): no params, keys, funding or key server. */
const bare = (c: Stored) => (c as Partial<Stored>).params === undefined;
/** Closed, and its money stored in the wallet: nothing about it is needed again (audit Q1). */
const settled = (c: Stored) => c.state === 'closed' && c.unstored === undefined;

/**
 * The wallet cannot fund a whole channel (ChannelWant.capacity). Found
 * before any request to the receiver, so it learns nothing: the viewing pays
 * per key, as an online viewer does. A smaller channel ("halving", until
 * 2026-12-22) would show the receiver and the mint a low balance.
 */
export class ShortOfFunds extends ChannelRefused {}

/** The purchase would cost more than was allowed (ChannelWant.most): nothing was paid or opened. */
export class CostsMore extends Error {}

/**
 * The receiver has the first payment of a channel that we opened just now (`amount`, a minimum to start), and serves
 * nothing for it. It may keep that, so it counts as spent, and no other channel is opened in its place: that would pay
 * the minimum again on one yes of the viewer.
 */
export class StartLost extends Error {
  constructor(readonly amount: number, why: string) {
    super(`the key server got the first payment of ${amount} and gave nothing for it: ${why}`);
  }
}

/** Of a purchase that failed: the minimum to start that has gone all the same, with the opening of a channel for it. It is spent. */
const gone = new WeakMap<object, number>();
export const startGone = (e: unknown): number => (typeof e === 'object' && e !== null && gone.get(e)) || 0;

/** The scope (a viewing) has been settled: nothing more is bought for it, and no channel opens for it (review R7, R8). */
export class ViewingEnded extends Error {
  constructor() {
    super('the viewing has ended');
  }
}

/** Errors of `buy` thrown after the payment had gone out: the receiver may have it. */
export const unanswered = new WeakSet<Error>();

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
  /**
   * Scopes settled here (`settle` with a scope: the end of a viewing). A
   * purchase for one is refused from that call on, so nothing asked for as
   * the viewer leaves, or retried after the close, opens a channel the
   * viewing would leave behind (review R7, R8).
   */
  private readonly ended = new Set<string>();
  /** Set by forgetGiven until written: every channel kept for a check is dropped from the store, whichever tab kept it. */
  private dropGiven = false;
  /** Channels this payer keeps until its wallet has stored their money (unstored), with their locks' release. */
  private readonly awaiting = new Map<string, (() => void) | undefined>();
  private readonly writes = { last: Promise.resolve() as Promise<unknown> };
  /** Timers of change sweeps this payer runs itself (sweepsBy 'timer'), by channel. */
  private readonly sweepTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private constructor(
    readonly wallet: ViewerWallet,
    private readonly channels: Stored[],
    private readonly store?: ProofStore,
    private readonly opts: ChannelPayerOptions = {},
  ) {
    for (const c of channels) this.base.set(c.channel_id, JSON.stringify(c));
    // The wallet has stored everything again: the channels kept for it go (retire).
    // (Tests that model only the store pass no wallet.)
    wallet?.onStorage?.((problem) => problem === undefined && this.walletStored());
  }

  /**
   * Entries in an older format are left in the store as they are (they are
   * not used). With `entries` (the browser), each channel is an entry of its
   * own; channels kept in the single entry (before entries) are moved into
   * theirs first.
   */
  static async load(wallet: ViewerWallet, store?: ProofStore, opts: ChannelPayerOptions = {}): Promise<ChannelPayer> {
    const saved = await store?.load();
    const all = saved ? (JSON.parse(saved) as unknown[]) : [];
    const e = store?.entries;
    if (!e || !store) {
      // Closed channels from before (audit Q1) go at the first write.
      const current = all.filter(isCurrent);
      const p = new ChannelPayer(wallet, current.filter((c) => !settled(c)), store, opts);
      for (const c of current.filter(settled)) p.forgotten.add(c.channel_id);
      if (current.some(settled)) await p.save().catch(() => undefined);
      await p.armSweeps();
      return p;
    }
    // Channels kept in the single entry (before entries): each into its own entry, once (moveOnce, audit FS1): a tab
    // still running the code from before cannot bring back one given away or forgotten since. A closed one is only marked.
    const older = all.filter((c) => !isCurrent(c));
    const moved = moveOnce(e, all.filter(isCurrent).map((c) => ({ id: c.channel_id, data: settled(c) ? undefined : JSON.stringify(c) })));
    if (moved && all.length > older.length) await store.save(older.length ? JSON.stringify(older) : '');
    const channels: Stored[] = [];
    for (const [id, data] of e.all()) {
      try {
        const c = JSON.parse(data) as unknown;
        if (!isCurrent(c)) continue;
        // Closed and its money back (kept by an older version, or by a page that went mid-way): nothing left to keep (audit Q1).
        if (settled(c)) e.remove(id);
        else channels.push(c);
      } catch {
        /* unreadable: left as it is */
      }
    }
    const p = new ChannelPayer(wallet, channels, store, opts);
    await p.armSweeps();
    return p;
  }

  private queue: Promise<unknown> = Promise.resolve();
  /**
   * Channel state changes run one at a time (two payments must not sign from
   * the same old balance). Each starts from the store as it is now (see sync).
   */
  private serial<T>(fn: () => Promise<T>, overtake = false): Promise<T> {
    const p = this.queue.then(async () => {
      if (!overtake) await this.collected();
      this.sync();
      return fn();
    });
    this.queue = p.catch(() => undefined);
    return p;
  }

  /**
   * Channels the receiver closed whose change is being collected beside the
   * queue: a slow mint must not hold up a payment on another, open channel,
   * which needs no mint at all. Payments overtake it; everything else waits
   * for it, so nothing else touches such a channel meanwhile.
   */
  private collecting = new Map<string, Promise<unknown>>();
  private async collected() {
    while (this.collecting.size) await Promise.all(this.collecting.values());
  }
  private async collectAside(keyServer: string, id: string) {
    await this.serial(async () => {
      if (this.collecting.has(id)) return;
      this.collecting.set(id, this.settleNow(keyServer, { collect: id }).catch(() => undefined).finally(() => this.collecting.delete(id)));
    }, true);
    await this.collecting.get(id);
  }

  /**
   * How each channel this payer knows is stored now, if the store can be read
   * at once (`entries`, or `read`): its JSON, or null if it is not stored any
   * more (another tab forgot it: given away, checked). Undefined: cannot tell.
   */
  private storedNow(): ((id: string) => string | null) | undefined {
    const e = this.store?.entries;
    if (e) return (id) => e.get(id);
    if (!this.store?.read) return undefined;
    const byId = new Map<string, string>();
    try {
      const all = JSON.parse(this.store.read() ?? '[]') as unknown;
      if (Array.isArray(all)) for (const c of all) if (isCurrent(c)) byId.set(c.channel_id, JSON.stringify(c));
    } catch {
      return undefined;
    }
    return (id) => byId.get(id) ?? null;
  }

  /**
   * Take other tabs' changes to the channels this payer knows (audit
   * 2026-12-22, R4): one another tab forgot (gave away, checked) is forgotten
   * here too, and one it changed (given away and kept for a check, closed)
   * takes that tab's version, unless this payer has changed it too. So no
   * stale copy is shown, closed again or written back. Channels other tabs
   * opened since this page loaded stay theirs.
   */
  private sync() {
    const stored = this.storedNow();
    if (!stored) return;
    for (const c of [...this.channels]) {
      const id = c.channel_id;
      const was = this.base.get(id);
      if (was === undefined || this.collecting.has(id)) continue; // not written yet, or being collected (collectAside)
      const now = stored(id);
      if (now === null) {
        this.drop(c);
        this.base.delete(id);
      } else if (now !== was && JSON.stringify(c) === was) {
        let next: unknown;
        try {
          next = JSON.parse(now);
        } catch {
          continue;
        }
        if (!isCurrent(next)) continue;
        for (const k of Object.keys(c)) delete (c as unknown as Record<string, unknown>)[k];
        Object.assign(c, next);
        this.senders.delete(id); // rebuilt from the new state when next needed
        this.base.set(id, now);
      }
    }
  }

  /** This payer's channels as stored now (see sync), without changing what it holds: for counting, outside its queue. */
  private current(): Stored[] {
    const stored = this.storedNow();
    if (!stored) return this.channels;
    return this.channels.flatMap((c) => {
      const was = this.base.get(c.channel_id);
      if (was === undefined) return [c];
      const now = stored(c.channel_id);
      if (now === null) return [];
      if (now === was) return [c];
      try {
        const s = JSON.parse(now) as unknown;
        return isCurrent(s) ? [s] : [c];
      } catch {
        return [c];
      }
    });
  }

  /** Forget a channel here (its keys too), whoever forgot it in the store. */
  private drop(c: Stored) {
    const i = this.channels.indexOf(c);
    if (i >= 0) this.channels.splice(i, 1);
    this.senders.delete(c.channel_id);
    this.forgotten.add(c.channel_id);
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
    if (!this.store) return Promise.resolve();
    if (this.store.entries) {
      try {
        this.saveEntries(this.store.entries);
        return Promise.resolve();
      } catch (e) {
        return Promise.reject(e);
      }
    }
    return writeMerged(this.store, (current) => this.merged(current), this.writes);
  }

  /**
   * With `entries`: each channel this payer changed is written to its own
   * entry, each it forgot is removed; nothing else is touched. A channel
   * another tab has forgotten since this payer last read or wrote it is not
   * written back (R4): it is forgotten here too.
   */
  private saveEntries(e: Entries) {
    const now = new Set<string>();
    for (const c of [...this.channels]) {
      const id = c.channel_id;
      const json = JSON.stringify(c);
      const was = this.base.get(id);
      now.add(id);
      if (json === was) continue;
      if (was !== undefined && e.get(id) === null) {
        this.drop(c);
        this.base.delete(id);
        now.delete(id);
        continue;
      }
      e.set(id, json);
      this.base.set(id, json);
    }
    for (const id of [...this.base.keys()])
      if (!now.has(id)) {
        e.remove(id);
        this.base.delete(id);
      }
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
      // Every record kept for a check goes, whichever tab kept it, and so does this payer's stale copy of it (audit R2).
      if (this.dropGiven && e.state === 'given') {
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
        for (const id of dropped) {
          const c = this.channels.find((x) => x.channel_id === id);
          if (c) this.drop(c);
          this.forgotten.add(id);
          now.delete(id);
        }
        this.base = now;
        if (dropping) this.dropGiven = false;
      },
    };
  }

  /** A request to a key server that the queue waits for: given up after timeoutMs (FS6). */
  private ksFetch(url: string, init: RequestInit = {}): Promise<Response> {
    return fetch(url, { ...init, signal: AbortSignal.timeout(this.opts.timeoutMs ?? KEY_SERVER_TIMEOUT_MS) });
  }

  /**
   * Ask a receiver to close a channel, the way a give-away goes (web/give-away.ts; audit S5): two copies at once,
   * each its own request (through OHTTP, its own encapsulation), with keepalive, no credentials and no referrer.
   * So the relay sees both ends of a viewing alike (it can no longer tell a finished viewing from one cut short),
   * and the close still reaches the receiver if the page goes now. The receiver closes once: the second copy finds
   * the close running or done, and gets the same answer. The first good answer is used; none (in time): undefined.
   */
  private closeRequest(url: string, body: CloseRequest): Promise<CloseReply | undefined> {
    const json = JSON.stringify(body);
    const send = () =>
      this.ksFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: json, keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' }).then((r) =>
        r.ok ? jsonAtMost<CloseReply>(r) : (void r.body?.cancel(), Promise.reject(new Error(`close refused: ${r.status}`))),
      );
    return Promise.any([send(), send()]).catch(() => undefined);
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
  /** What of a channel is gone for good: what was bought, or the minimum of what was started if that is more. */
  private kept = (c: Stored) => Math.max(this.used(c), c.floor ?? 0);

  /** What a purchase on this channel takes of it: the price, or the minimum of what it starts. */
  private takes = (c: Stored | undefined, price: number, start: ChannelStart | undefined) => (start && !c?.started?.includes(start.content) ? Math.max(price, start.need) : price);

  private find(keyServer: string, price: number, want: ChannelWant): Stored | undefined {
    const { start } = want;
    // (One that has begun may lack the room for the next bundle: that one begins a channel of its own.)
    return this.channels.find((c) => this.usable(c, keyServer, Math.max(this.takes(c, price, start), start?.room ?? 0), want.margin ?? 120, want.scope));
  }

  /** What buying this would cost now, for good: 0 while it is drawn from a minimum already paid. */
  costOf(keyServer: string, price: number, want: ChannelWant): number {
    const c = this.find(keyServer, price, want);
    const takes = this.takes(c, price, want.start);
    return c ? Math.max(this.kept(c), this.used(c) + takes) - this.kept(c) : takes;
  }

  /**
   * Channels, with what is still unspent in each. Change waiting for its sweep (state 'change') is listed with its
   * amount and moment only: its record keeps nothing else (bareChange), so its key server is '' and its numbers 0.
   */
  list() {
    return this.channels.map((s) => {
      const p = (s as Partial<Stored>).params;
      return {
        channelId: s.channel_id,
        keyServer: s.keyServer ?? '',
        state: s.state,
        capacity: p?.capacity ?? 0,
        balance: s.balance ?? 0,
        used: this.used(s) ?? 0,
        expiry: p?.expiry_timestamp ?? 0,
        unit: p?.unit ?? '',
        mode: p?.commitment_mode ?? ('ordinary' as const),
        scope: s.scope,
        checkAfter: s.checkAfter,
        ...((s.state === 'change' || bare(s)) && { change: this.changeValue(s), sweepAfter: s.sweepAfter, mustBy: this.mustBy(s) }),
      };
    });
  }

  /**
   * Value in open channels not yet used: what comes back when they close
   * (including credit signed ahead, which an honest receiver refunds on a
   * cooperative close).
   */
  get lockedRemaining() {
    return this.current().filter((s) => s.state === 'open' || s.state === 'closed-remote').reduce((t, s) => t + s.params.capacity - this.kept(s), 0);
  }

  private usable(c: Stored, server: string, price: number, margin: number, scope: string | undefined, now = Math.floor(Date.now() / 1000)) {
    return c.keyServer === server && c.scope === scope && c.state === 'open' && c.status === 'open' && c.params.capacity - this.used(c) >= price && c.params.expiry_timestamp - (now + (c.skew ?? 0)) > margin;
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
  pay(keyServer: string, price: number, want: ChannelWant, path?: string): Promise<{ header: string; channelId: string; opened?: { capacity: number }; cost: number; undo: () => Promise<void> }> {
    if (want.scope !== undefined && this.ended.has(want.scope)) return Promise.reject(new ViewingEnded());
    return this.serial(() => this.payNow(keyServer, price, want, path), true);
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
    const wanted = Math.max(want.capacity, price, want.start?.need ?? 0);
    if (!w.canSend(this.fundingFor(wanted))) throw new ShortOfFunds(`insufficient balance for a channel of ${wanted} ${w.unit}: paying per key`);
    // A receiver taking several mints answers for the one named; others ignore the query (and the mint check below catches it).
    const offer = (await this.ksFetch(`${keyServer}/channel/info?mint=${encodeURIComponent(this.wallet.mintUrl)}`).then((r) => (r.ok ? jsonAtMost(r) : undefined), () => undefined)) as ChannelOffer | undefined;
    if (!offer?.receiver_pubkey) throw new Error('this key server does not take channel payments');
    if (normalizeMint(offer.mint) !== normalizeMint(w.mintUrl) || offer.unit !== w.unit) throw new Error('the key server takes another mint or unit');
    // The keyset this wallet pays tokens in, never one the receiver picks: a channel in a
    // keyset few wallets use would mark its change wherever it is spent.
    const own = w.wallet.keysetId;
    if (offer.keyset_id !== own && !offer.keyset_ids?.includes(own)) throw new ChannelRefused(`the key server does not take channels in this wallet's keyset (${own.slice(0, 10)}…)`);
    // (A limit on one output makes many small proofs of a channel: more fees for the mint, and seconds of work here.)
    if (offer.maximum_amount_for_one_output !== 0) throw new ChannelRefused('the key server wants its channels in small proofs, which cost more: paying per key');
    const keyset = keysetInfoFromWallet(w.wallet, own);
    if (offer.keyset_id === own && keyset.input_fee_ppk !== offer.input_fee_ppk) throw new Error('the key server quotes a different fee than the mint');
    const commitmentMode = chooseCommitmentMode(this.opts.commitmentMode ?? 'auto', keyset.rerandomize === true, offer);
    // The receiver's clock, not ours: a clock off by a few seconds tags every channel it sets up.
    const local = Math.floor(Date.now() / 1000);
    if (typeof offer.now !== 'number') throw new ChannelRefused('the key server does not say its time (an older version)');
    if (Math.abs(offer.now - local) > MAX_CLOCK_GAP) throw new ChannelRefused(`the key server's clock is ${Math.round((offer.now - local) / 60)} min away from this device's`);
    const now = offer.now;
    const floor = Math.min(want.lifetime, this.opts.minLifetime ?? 900);
    const long = offer.long_lifetimes;
    const most = long && want.lifetime >= long[0] ? long[1] : offer.max_lifetime;
    if (!(most >= floor)) throw new ChannelRefused(most === 0 ? 'the key server has no channel for now: paying per key' : `the key server's channels last at most ${most} s: paying per key`);
    const create = (capacity: number) =>
      SpilmanSender.create(
        {
          receiverPubkey: offer.receiver_pubkey,
          mint: offer.mint,
          unit: offer.unit,
          keyset,
          capacity,
          expiry_timestamp: now + Math.min(Math.max(want.lifetime, offer.min_lifetime), most),
          setup_timestamp: now,
          maximum_amount_for_one_output: 0,
          commitmentMode,
        },
        { persist: () => this.save() },
      );
    // The receiver's limits are the same for every viewer: a smaller maximum may leave this wallet short after all
    // (more channels, more fees); it pays per key then.
    const sender = await create(Math.min(wanted, offer.max_capacity));
    if (sender.state.params.capacity < (want.start?.need ?? 0)) throw new ChannelRefused(`the key server's channels are too small for its minimum to start (${want.start!.need} ${w.unit})`);
    // The first channel of a viewing opens only if the wallet can fund every channel it may need (review R9).
    const first = want.scope === undefined || !this.channels.some((c) => c.scope === want.scope && c.keyServer === keyServer);
    const count = first && want.total !== undefined ? Math.max(1, Math.ceil(want.total / sender.state.params.capacity)) : 1;
    const needed = sender.state.params.funding_token_amount * count;
    if (!w.canSend(needed)) throw new ShortOfFunds(`insufficient balance for this key server's channel: paying per key`);
    // Kept (with its key) before any money moves: if the funding swap's answer
    // is lost, settle() restores the funding from the mint and refunds it.
    const s = Object.assign(sender.state, { keyServer, used: 0, state: 'open' as const, skew: now - local, ...(want.scope !== undefined && { scope: want.scope }) }) as Stored;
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
        if (restored === false && !w.unsettled(sender.fundingOutputData())) {
          // The mint signed nothing, and will not: nothing is locked; forget the channel.
          this.channels.splice(this.channels.indexOf(s), 1);
          this.senders.delete(s.channel_id);
          this.forgotten.add(s.channel_id);
        } else s.state = 'closed-remote'; // unknown: settle() finds out (and refunds after expiry)
        await this.save();
        throw e;
      }
    }
    if (want.start) {
      // The first payment goes with the opening, and is written down before it: from here on it is the receiver's.
      await sender.pay(Math.min(s.params.capacity, Math.max(want.start.need, want.ahead ?? price)));
      Object.assign(s, { floor: want.start.need, started: [want.start.content], startIndex: want.start.index, untold: want.start.need });
      await this.save();
    }
    await this.tell(s, sender);
    return s;
  }

  /**
   * Tell the receiver of a channel that is paid for. It takes the same message twice (the answer may have been lost), so a
   * broken line, or a receiver just stopping, is tried again at once; if that fails too, the channel stays ours to use, and
   * `buy` tells the receiver again when it says that it does not know it.
   */
  private async tell(s: Stored, sender: SpilmanSender): Promise<void> {
    const send = () => this.ksFetch(`${s.keyServer}/channel/open`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...sender.openMessage(), ...(s.startIndex !== undefined && s.signature && { start: { content: s.started![0]!, index: s.startIndex, payment: { channel_id: s.channel_id, balance: s.balance, signature: s.signature } } satisfies OpeningPayment }) }) });
    const later = () => new Promise((r) => setTimeout(r, 500));
    // (Not after a time-out: payments to others wait for this.)
    let res = await send().catch((e: Error) => (e?.name === 'TimeoutError' ? Promise.reject(e) : later().then(send)));
    if (!res.ok) {
      const read = async (r: Response) => {
        const why = await said(r);
        try {
          return { why, no: ((JSON.parse(why) as object | null) ?? {}) as { full?: unknown; cancel?: unknown; error?: unknown } };
        } catch {
          return { why, no: undefined }; // (not from a key server, or an older one)
        }
      };
      let { why, no } = await read(res);
      // (Not a word of the receiver's about this channel: it is stopping, or something in front of it answers.)
      if (res.status >= 500 && !no) {
        await later();
        res = await send();
        if (res.ok) return;
        ({ why, no } = await read(res));
        if (res.status >= 500 && !no) throw new Error(`the key server does not answer now (${res.status}): the channel is kept for the next try`);
      }
      // Not usable: settle() takes it back with the receiver's signature, if it gave one, or refunds it after expiry.
      s.state = 'closed-remote';
      const signed = s.startIndex !== undefined && s.signature ? s.balance : 0;
      delete s.floor; // (nothing was started)
      if (typeof no?.cancel === 'string') s.cancel = no.cancel;
      await this.save();
      // (All of it comes back only with a signature that is good.)
      if (signed && !(s.cancel && sender.canCancel(s.cancel))) throw new StartLost(signed, why.slice(0, 200));
      // (It filled up while this channel was being funded.)
      if (no?.full === true) throw new ChannelRefused(`the key server has no channel for now: paying per key${s.cancel ? '' : ' (what is locked in this one comes back after its end)'}`);
      throw new Error(`key server refused the channel: ${why} (the funding is refundable after expiry)`);
    }
  }

  private async payNow(keyServer: string, price: number, want: ChannelWant, path?: string) {
    let s = this.find(keyServer, price, want);
    const cost = this.costOf(keyServer, price, want);
    if (want.most !== undefined && cost > want.most) throw new CostsMore(`it costs ${cost} ${this.wallet.unit} to go on, more than the ${want.most} left to spend`);
    let opened: { capacity: number } | undefined;
    if (!s) {
      // This viewing's channels to this receiver too near their expiry to pay from (a short lifetime offered,
      // or a long viewing) are closed here, within the viewing, before the next one opens: what is left in them
      // comes back now, and a closed tab never gives away more than one channel to a receiver (review R2).
      // (Not one the receiver closed: its change is collected after this purchase, which does not wait on it: C5.)
      if (want.scope !== undefined) await this.settleNow(keyServer, { scope: want.scope, dueWithin: want.margin ?? 120, openOnly: true });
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
    const before = { balance: s.balance, signature: s.signature, used: this.used(s), floor: s.floor, started: s.started };
    const takes = this.takes(s, price, want.start);
    const spentAfter = before.used + price;
    // Pay from credit already signed if it covers this item; otherwise sign a
    // new balance, `ahead` beyond what this item needs (capped at capacity).
    const balance = before.used + takes <= s.balance && s.signature ? s.balance : Math.min(s.params.capacity, Math.max(before.used + takes, before.used + (want.ahead ?? price)));
    const update = await sender.pay(balance);
    s.used = spentAfter;
    if (want.start && !s.started?.includes(want.start.content)) Object.assign(s, { floor: Math.max(s.floor ?? 0, before.used + takes), started: [...(s.started ?? []), want.start.content] });
    await this.save();
    const header = encodePaymentHeader({ ...update, ...(path && { code: requestCode(sender.channel.channelSecret, s.channel_id, path, balance) }) });
    const st = s;
    const undo = () =>
      this.serial(async () => {
        // Only if nothing was signed on top of it since.
        if (st.balance === balance && st.used === spentAfter) Object.assign(st, before);
        await this.save();
      }, true);
    return { header, channelId: s.channel_id, opened, cost, undo };
  }

  /** Ask each receiver about our open channels, and note any it has closed (their change is collected by `settle`). */
  refresh(opts: { includeScoped?: boolean } = {}): Promise<number> {
    return this.serial(() => this.refreshNow(opts));
  }

  private async refreshNow(opts: { includeScoped?: boolean } = {}): Promise<number> {
    let found = 0;
    for (const s of this.channels.filter((c) => c.state === 'open' && c.status === 'open' && (opts.includeScoped !== false || c.scope === undefined))) {
      const st = await this.ksFetch(`${s.keyServer}/channel/${s.channel_id}`)
        .then((r) => (r.ok ? jsonAtMost<ChannelStatus>(r) : undefined))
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
  async buy(...a: Parameters<ChannelPayer['buyNow']>): ReturnType<ChannelPayer['buyNow']> {
    /** What went with an opening for this purchase, told once: in what it cost, or with the error. */
    const told = () => this.channels.filter((c) => c.untold && c.keyServer === a[0] && c.scope === a[3].scope).reduce((t, c) => ((t += c.untold!), delete c.untold, t), 0);
    try {
      const r = await this.buyNow(...a);
      told();
      return r;
    } catch (e) {
      const n = told();
      if (n && !(e instanceof StartLost) && typeof e === 'object' && e !== null) gone.set(e, n);
      throw e;
    }
  }
  private async buyNow(
    keyServer: string,
    keyUrl: string,
    price: number,
    want: ChannelWant,
    headers: Record<string, string> = {},
    /** Give up on the answer, its body included, after this long. */
    limitMs?: number,
  ): Promise<{ res: Response; opened?: { capacity: number }; /** What it cost for good (ChannelPayer.costOf). */ cost: number }> {
    let opened: { capacity: number } | undefined;
    /** A channel the receiver closed under us: its change is collected before this purchase returns (review R6). */
    let closedUnder: string | undefined;
    const path = new URL(keyUrl).pathname;
    let told = false;
    /** The channel opened for this purchase with a minimum to start, and that minimum: it has gone with the opening, whatever comes after. */
    let begun: { id: string; cost: number } | undefined;
    for (let attempt = 0; ; attempt++) {
      const p = await this.pay(keyServer, price, want, path);
      if (p.opened && want.start) begun = { id: p.channelId, cost: p.cost };
      const cost = begun && !p.opened ? begun.cost + p.cost : p.cost;
      opened ??= p.opened;
      let res: Response;
      try {
        res = await fetch(keyUrl, { headers: { ...headers, 'X-PPK-Channel': p.header }, ...(limitMs && { signal: AbortSignal.timeout(limitMs) }) });
      } catch (e) {
        // No answer: the receiver may or may not have this payment (RS4). Any later answer on the channel settles it.
        await this.note(p.channelId, price);
        unanswered.add(e as Error);
        throw e;
      }
      await this.note(p.channelId, undefined);
      if (res.status === 400 && attempt === 0) {
        const why = await said(res);
        if (/channel closed|channel blocked|unknown channel|too close to expiry/.test(why)) {
          // That last payment bought nothing: take it back, and stop using the channel.
          await p.undo();
          const s = this.channels.find((c) => c.channel_id === p.channelId && c.state === 'open');
          // Its opening never arrived (or the receiver has lost its records): it is paid for, so it is told again.
          if (s && !told && /unknown channel/.test(why)) {
            told = true;
            const known = await this.serial(async () => {
              if (s.state !== 'open') return false; // (its viewing ended meanwhile)
              await this.tell(s, this.sender(s));
              return true;
            }, true).catch((e: Error) => {
              // (Not taken, too near its end, say: another one, as for any that is closed under us.)
              if (s.state === 'open' || e instanceof ChannelRefused || (begun?.id === s.channel_id && e instanceof StartLost)) throw e;
              closedUnder = s.channel_id;
              return false;
            });
            if (known) attempt--;
            continue;
          }
          if (s) {
            s.state = 'closed-remote';
            closedUnder = s.channel_id;
            await this.save();
          }
          if (begun?.id === p.channelId) throw new StartLost(begun.cost, why.slice(0, 200));
          continue;
        }
        // Some other refusal: take the payment back and hand back an equivalent response (the body was read).
        await p.undo();
        return { res: new Response(why, { status: res.status, headers: res.headers }), opened, cost };
      }
      if (!res.ok) {
        // Refused (busy, not held, …): it served nothing for this payment, so
        // take it back. If the server kept the signature anyway, the next
        // payment re-signs the same balance, so nothing is ever paid twice;
        // a server that also counted it as used gains one item at most.
        await p.undo();
      }
      // Its change now, within the viewing (which links nothing new), not at the viewing's end: a tab closed
      // before then would leave it for "Close all" (review R6). The key waits for it a second at most (C5): a slow
      // mint finishes it in the background, and a tab closed meanwhile leaves it for "Close all". Not collected at
      // all: the viewing's settle tries again.
      if (closedUnder !== undefined) {
        const id = closedUnder;
        const collect = this.collectAside(keyServer, id).catch(() => undefined);
        await Promise.race([collect, new Promise((r) => setTimeout(r, COLLECT_WAIT_MS))]);
      }
      return { res, opened, cost };
    }
  }

  /**
   * Ask each receiver (or just one) to close now, at what we actually used,
   * and sweep our change back into the wallet: later, at its own moment, by
   * default (`later`; ChannelPayerOptions.changeDelaySec). If the receiver already
   * closed, or is gone, recover our outputs from the mint (NUT-09) instead.
   * Expired channels nobody closed are refunded.
   *
   * `scope`: only that scope's channels (the end of a viewing settles its own
   * channels, nothing else). `includeScoped: false`: leave every scoped
   * channel alone (see settleOnLoad). Without either ("Close all"), the
   * channels of viewings live now, in this tab or another, are left alone
   * (their Web Locks are held: lib/viewing-lock.ts), change a page could
   * not store before it went is fetched from the mint again (`unstored`),
   * and these closes' change is swept at once: the viewer asked for the
   * money back now, and closing them together links them anyway. Change
   * waiting since earlier closes is left to its own moment: sweeping it
   * here would link those viewings to this one, and to each other. Unless
   * its keyset expires soon (mustBy, URGENT_BEFORE_KEYSET_EXPIRY): the app
   * lists that change with the date, and "Close all" sweeps it.
   */
  settle(keyServer?: string, opts: { dueWithin?: number; scope?: string; includeScoped?: boolean } = {}): Promise<{ closed: number; returned: number; peers: string[]; later: number }> {
    // The end of that viewing: from this call on, nothing more is bought for it (queued ahead of this, it runs first).
    if (opts.scope !== undefined && opts.dueWithin === undefined) this.ended.add(opts.scope);
    return this.serial(async () => {
      const all = keyServer === undefined && opts.scope === undefined && opts.includeScoped !== false && opts.dueWithin === undefined;
      const fetched = all ? await this.recoverUnstored(true) : 0;
      const r = await this.settleNow(keyServer, { ...opts, ...(all && { now: true }) });
      const urgent = all ? await this.sweepUrgent() : 0;
      return { ...r, returned: r.returned + fetched + urgent };
    });
  }

  /** "Close all": change waiting whose keyset expires soon (mustBy) is swept now, at the viewer's word (round 3). */
  private async sweepUrgent(): Promise<number> {
    let returned = 0;
    for (const c of this.current().filter((x) => this.mustBy(x) !== undefined)) {
      const s = this.channels.find((x) => x.channel_id === c.channel_id && x.state === 'change');
      if (s) returned += (await this.sweepOne(s).catch(() => ({ returned: 0 }))).returned;
    }
    return returned;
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
  settleOnLoad(): Promise<{ closed: number; returned: number; later: number }> {
    return this.serial(async () => {
      await this.recoverUnstored(false);
      await this.refreshNow({ includeScoped: false });
      return this.settleNow(undefined, { includeScoped: false });
    });
  }

  /**
   * A channel is closed and its money back in the wallet (audit Q1): it is
   * forgotten, as one given away is, so nothing about the viewing stays on
   * the device. If the wallet could not store that money (storage full,
   * audit Q2), the channel is kept, closed and marked `unstored`, with the
   * outputs it takes to fetch the money from the mint again, until the
   * wallet has stored it (walletStored); if the page goes first, it is
   * fetched from the mint again later (recoverUnstored): a viewing's only
   * by "Close all", as its left-over channels are.
   *
   * `unsavedBefore`: the proofs the wallet held unsaved before this
   * channel's money came in (ViewerWallet.unsavedSecrets). Kept only if it
   * now holds others: this channel's money is among what the wallet could
   * not store, not only someone else's (a top-up held in the tab). Round 4
   * of the review, finding 4: a record kept whenever the wallet held
   * anything unsaved was fetched again by "Close all" after its money had
   * been stored and spent. By proof, not by total (round 5): a held top-up
   * stored meanwhile lowered the total, and this money's record was dropped.
   */
  private async retire(s: Stored, unsavedBefore?: Set<string>) {
    s.state = 'closed';
    if (this.wallet.allStored !== false || (unsavedBefore !== undefined && [...this.wallet.unsavedSecrets()].every((x) => unsavedBefore.has(x)))) return this.forget(s.channel_id);
    s.unstored ??= Math.floor(Date.now() / 1000);
    if (!this.awaiting.has(s.channel_id)) this.awaiting.set(s.channel_id, await holdLock(UNSTORED_LOCK + s.channel_id));
    await this.save();
  }

  /** The page goes (a browser drops its locks with it): the channels kept for the wallet are left to the next load. For Node models (as KeySession.pageGone). */
  pageGone() {
    for (const release of this.awaiting.values()) release?.();
    this.awaiting.clear();
  }

  /** The wallet has stored everything: the channels kept for it go. */
  private walletStored() {
    for (const [id, release] of this.awaiting) {
      this.forget(id);
      release?.();
    }
    this.awaiting.clear();
  }

  /**
   * Channels kept for a wallet (`unstored`) whose page went before the
   * wallet stored their money: it is fetched from the mint again (NUT-09
   * restore of the sweep's or refund's own outputs: the mint sees only
   * blinded messages it signed in that sweep), added as it is (it was never
   * spendable, so never spent), and the channel forgotten. That tells the
   * mint, and the key server with it, that the viewer of that viewing is
   * back: a viewing's (`scoped`) only by "Close all", as for its left-over
   * channels. Not one a live tab keeps (its lock is held); without Web
   * Locks, only one a day old. The mint not answering leaves it. Returns the
   * value fetched.
   */
  private async recoverUnstored(scoped: boolean): Promise<number> {
    const now = Math.floor(Date.now() / 1000);
    let fetched = 0;
    // (Swept change whose record was bare: as a viewing's, only by "Close all", since it may have been one.)
    for (const s of this.channels.filter((c) => c.state === 'closed' && c.unstored !== undefined && !this.awaiting.has(c.channel_id) && (scoped || (c.scope === undefined && !bare(c))))) {
      const fetchBack = async () => {
        // Decided under its lock, from storage as it is then (audit round 3): the tab that kept it may have
        // stored the change, forgotten the channel and spent the change while this one waited for the lock;
        // its writes may reach this tab's copy of storage later than the lock (another renderer: lateWrites).
        await lateWrites();
        const now = this.storedNow()?.(s.channel_id);
        if (now === null) {
          this.drop(s);
          this.base.delete(s.channel_id);
          return;
        }
        if (now !== undefined && now !== this.base.get(s.channel_id)) {
          const next = JSON.parse(now) as Stored;
          if (next.state !== 'closed' || next.unstored === undefined) return;
        }
        const proofs = bare(s)
          ? s.sweep_outputs && (await restoreOwnOutputs(this.wallet.wallet, s.sweep_outputs))
          : s.status === 'refunded'
            ? await this.sender(s).refundProofs(this.wallet.wallet)
            : await this.sender(s).sweptProofs(this.wallet.wallet);
        const unsavedBefore = this.wallet.unsavedSecrets();
        const before = this.wallet.balance + (this.wallet.unsavedBalance ?? 0);
        // Restored from the mint: perhaps stored since (by the tab that kept the record, or a later visit) and even
        // spent. In the wallet, stored: nothing to take in. Otherwise taken in only if unspent, swapped for fresh ones
        // (adopt: one input fee), never added as they are (round 4, finding 4: added, they were counted twice, spent).
        // Worth no more than that fee: let go, or it would stay listed for good (round 5).
        const worth = !!proofs?.length && sum(proofs) > this.wallet.wallet.getFeesForProofs(proofs).toNumber();
        if (worth && !this.wallet.holdsStored(proofs)) await this.wallet.adopt(proofs);
        fetched += Math.max(0, this.wallet.balance + (this.wallet.unsavedBalance ?? 0) - before);
        await this.retire(s, unsavedBefore);
      };
      const free = await ifFree(UNSTORED_LOCK + s.channel_id, () => fetchBack().catch(() => undefined)).catch(() => undefined);
      if (free === undefined && now - s.unstored! > UNSTORED_ORPHAN_AFTER) await fetchBack().catch(() => undefined);
    }
    return fetched;
  }

  /** Open channels of a scope (a viewing), by id, oldest first. */
  openIn(scope: string): string[] {
    return this.channels.filter((c) => c.scope === scope && c.state === 'open' && c.status === 'open').map((c) => c.channel_id);
  }

  /**
   * What is left of an open channel for items not bought yet (capacity less
   * used), plus a last payment whose request got no answer (the receiver may
   * not have it: RS4); 0 if it is full or not open.
   */
  valueLeft(channelId: string): number {
    const c = this.channels.find((x) => x.channel_id === channelId && x.state === 'open' && x.status === 'open');
    return c ? Math.max(0, c.params.capacity - this.used(c) + (c.unconfirmed ?? 0)) : 0;
  }

  /** Note (or clear) a payment on a channel whose request got no answer. */
  private note(channelId: string, unconfirmed: number | undefined): Promise<void> {
    if (unconfirmed === undefined && !this.channels.some((x) => x.channel_id === channelId && x.unconfirmed !== undefined)) return Promise.resolve();
    return this.serial(async () => {
      const c = this.channels.find((x) => x.channel_id === channelId);
      if (!c || c.unconfirmed === unconfirmed) return;
      if (unconfirmed === undefined) delete c.unconfirmed;
      else c.unconfirmed = unconfirmed;
      await this.save();
    });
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
    const body: CloseRequest = { sig: signCloseRequest(c.channel_id, c.sender_secret_key), final: this.sender(c).signBalance(c.params.capacity), key: c.sender_secret_key };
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

  /**
   * Given channels whose check is due, as stored now: not one another tab has
   * checked or forgotten since, and also one this payer knew as open that
   * another tab has since given away and kept for its check.
   */
  givenDue(now = Math.floor(Date.now() / 1000)): string[] {
    return this.current().filter((c) => c.state === 'given' && (c.checkAfter ?? 0) <= now).map((c) => c.channel_id);
  }

  /**
   * The viewer turned the opt-in check off: forget every channel kept for a
   * check, in this payer and in the store, whichever tab kept it, and this
   * payer's stale copy of one another tab kept (it may still hold it as
   * open: audit R2). Nothing about them is kept on the device. With
   * `entries` it is done before this returns; a check under way finishes.
   * Returns how many were forgotten.
   */
  async forgetGiven(): Promise<number> {
    const ids = new Set(this.channels.filter((c) => c.state === 'given').map((c) => c.channel_id));
    const e = this.store?.entries;
    if (e) {
      for (const [id, data] of e.all()) {
        try {
          const c = JSON.parse(data) as unknown;
          if (isCurrent(c) && c.state === 'given') ids.add(id);
        } catch {
          /* not a channel */
        }
      }
      for (const id of ids) e.remove(id);
    } else for (const id of this.storedGiven()) ids.add(id);
    for (const c of this.channels.filter((x) => ids.has(x.channel_id))) {
      this.drop(c);
      if (e) this.base.delete(c.channel_id);
    }
    if (e) return ids.size;
    this.dropGiven = true;
    await this.save();
    return ids.size;
  }

  /** Ids of channels kept for a check in the single entry (empty if it cannot be read at once). */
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
   * the mint did not answer), or not asked (`busy`); try again later. The
   * caller runs each check alone, at its own moment: two together would link
   * the two viewings. `busy` is asked right before the mint is, after
   * whatever this payer's queue held first (a viewing's settle, its
   * payments): a viewing busy then would be seen next to the check (audit S4).
   */
  checkGiven(channelId: string, opts: { busy?: () => boolean | Promise<boolean> } = {}): Promise<{ returned: number; done: boolean }> {
    return this.serial(async () => {
      // (sync has run:) checked by another tab, or forgotten when the viewer turned the check off: nothing to ask.
      if (!this.channels.some((c) => c.channel_id === channelId && c.state === 'given')) return { returned: 0, done: true };
      if (opts.busy && (await Promise.resolve(opts.busy()).catch(() => true))) return { returned: 0, done: false };
      const r = await this.settleNow(undefined, { only: channelId });
      // Settled: forgotten already (or kept until the wallet stores its money: see retire).
      const c = this.channels.find((x) => x.channel_id === channelId);
      return { returned: r.returned, done: !c || c.state === 'closed' };
    });
  }

  /** ChannelPayerOptions.changeDelaySec, or its default. */
  private changeDelaySec(): [number, number] {
    if (this.opts.changeDelaySec) return this.opts.changeDelaySec;
    // No store: nothing would keep waiting change past this process.
    return CHANGE_LATER && this.store ? CHANGE_DELAY_SEC : [0, 0];
  }

  /** The latest a change sweep may wait (ms; 0: none waits). */
  private changeDelayMax() {
    return Math.max(0, this.changeDelaySec()[1]) * 1000;
  }

  /** A fresh random delay for sweeping `proofs` (ms): uniform over changeDelaySec, capped a day before their keyset expires. */
  private changeDelay(proofs: Proof[]): number {
    const [min, max] = this.changeDelaySec().map((x) => Math.max(0, x) * 1000) as [number, number];
    const r = crypto.getRandomValues(new Uint32Array(2));
    let ms = min + ((r[0]! * 2 ** 32 + r[1]!) / 2 ** 64) * Math.max(0, max - min);
    const expiry = this.keysetExpiry(proofs);
    if (expiry) ms = Math.min(ms, Math.max(0, (expiry - SWEEP_BEFORE_KEYSET_EXPIRY) * 1000 - Date.now()));
    return Math.round(ms);
  }

  /** The soonest expiry (NUT-02 final_expiry, unix seconds) of the keysets of `proofs`, if any has one. */
  private keysetExpiry(proofs: Proof[]): number | undefined {
    let soonest: number | undefined;
    for (const id of new Set(proofs.map((p) => p.id))) {
      let expiry: number | undefined;
      try {
        expiry = this.wallet.wallet.getKeyset(id).expiry;
      } catch {
        // A keyset the wallet does not know: no expiry from it.
      }
      if (expiry && (soonest === undefined || expiry < soonest)) soonest = expiry;
    }
    return soonest;
  }

  /**
   * A closed channel, now only its change waiting to be swept (state 'change'): the record keeps what the sweep
   * needs and nothing else (review 2026-12-23 round 2, item 12). Not the key server (it names the creator), the
   * viewing, what was bought or signed, the channel's keys, parameters or funding, nor its id: the record gets an id
   * of its own, since a channel's id is enough to ask its key server about it (GET /channel/<id>). What stays is
   * our outputs of the close, the key that spends each (worked out now, while the channel is known), when to sweep
   * them, and the sweep's own outputs once made: none of it names the channel to someone who looks at the device,
   * and the mint knew all of it but the keys already. The channel's own record goes in the same save.
   *
   * The new id is a hash of the channel's key and id: nobody without that key (which goes now) can tell which
   * channel it was, and two tabs that make the same old-shape record bare at once (armSweeps, at load) make one
   * record of it, not two whose second sweep would be one more request for the mint to tie to that viewing
   * (round 3).
   */
  private bareChange(s: Stored, proofs: Proof[], sweepAfter: number): Stored {
    const sender = this.sender(s);
    const kept = {
      channel_id: sha256Hex(`ppk-change-record:${s.sender_secret_key}:${s.channel_id}`),
      state: 'change',
      change: serializeProofs(proofs),
      changeKeys: proofs.map((p) => sender.channel.commitmentSecretKey(p, 'sender', s.sender_secret_key)),
      sweepAfter,
      ...(s.sweep_outputs && { sweep_outputs: s.sweep_outputs }),
    } as Stored;
    const i = this.channels.indexOf(s);
    if (i >= 0) this.channels.splice(i, 1, kept);
    this.senders.delete(s.channel_id);
    this.forgotten.add(s.channel_id);
    clearTimeout(this.sweepTimers.get(s.channel_id));
    this.sweepTimers.delete(s.channel_id);
    return kept;
  }

  /**
   * At load: change waiting to be swept is put on this payer's timers (sweepsBy 'timer'). Change found overdue (the
   * process or page was not running at its moment) gets a fresh delay of its own over the whole window, so a restart
   * does not sweep it together. In the app (sweepsBy 'caller'), one of the overdue, picked at random, stays due: one
   * viewing's change per visit, not every viewing's since the last (review 2026-12-23 round 2, item 11). A record
   * from before item 12 (the whole channel kept) is made bare first.
   */
  private async armSweeps() {
    let moved = false;
    for (const c of this.channels.filter((x) => x.state === 'change' && !bare(x) && x.change && !x.changeKeys)) {
      try {
        this.bareChange(c, deserializeProofs(c.change!), c.sweepAfter ?? 0);
        moved = true;
      } catch {
        /* its keyset unknown to the wallet now: left as it is */
      }
    }
    const now = Date.now();
    const overdue = this.channels.filter((x) => x.state === 'change' && x.change && (x.sweepAfter ?? 0) * 1000 <= now);
    const keep = this.opts.sweepsBy === 'caller' && overdue.length ? overdue[crypto.getRandomValues(new Uint32Array(1))[0]! % overdue.length] : undefined;
    for (const c of overdue)
      if (c !== keep) {
        c.sweepAfter = Math.floor((now + this.changeDelay(deserializeProofs(c.change!))) / 1000);
        moved = true;
      }
    if (moved) await this.save().catch(() => undefined);
    if (this.opts.sweepsBy !== 'caller') for (const c of this.channels.filter((x) => x.state === 'change')) this.armSweep(c);
  }

  /** Sweep `s`'s change at its moment, on this payer's timer (sweepsBy 'timer'); a failed sweep is tried again later, and so is one that threw (a store that refused a write, say). */
  private armSweep(s: Stored, atMs = (s.sweepAfter ?? 0) * 1000) {
    if (this.opts.sweepsBy === 'caller') return;
    const id = s.channel_id;
    clearTimeout(this.sweepTimers.get(id));
    const again = () => {
      const c = this.channels.find((x) => x.channel_id === id && x.state === 'change');
      if (c?.change) this.armSweep(c, Date.now() + Math.max(SWEEP_RETRY_MIN * 1000, this.changeDelay(deserializeProofs(c.change))));
    };
    const t = setTimeout(() => {
      this.sweepTimers.delete(id);
      void this.sweepChange(id).then((r) => void (r.done || again()), again);
    }, Math.max(0, atMs - Date.now()));
    (t as { unref?: () => void }).unref?.();
    this.sweepTimers.set(id, t);
  }

  /**
   * Closed channels whose change is due to be swept, as stored now (not one another tab has swept since). For the
   * caller that runs the sweeps (sweepsBy 'caller'), each alone, at its own moment.
   */
  changeDue(now = Math.floor(Date.now() / 1000)): string[] {
    return this.current().filter((c) => c.state === 'change' && (c.sweepAfter ?? 0) <= now).map((c) => c.channel_id);
  }

  /**
   * Is change waiting to be swept anywhere in the store, whichever tab kept it (one this payer does not know of
   * too)? For the app's idea of busy (web/viewing-activity.ts): it keeps the time of the last payment for the
   * other tabs only while something scheduled needs it.
   */
  changeStored(): boolean {
    const e = this.store?.entries;
    if (!e) return this.channels.some((c) => c.state === 'change');
    for (const [, data] of e.all()) {
      try {
        const c = JSON.parse(data) as unknown;
        if (isCurrent(c) && c.state === 'change') return true;
      } catch {
        /* not a channel */
      }
    }
    return false;
  }

  /** Change waiting at the mint to be swept into the wallet, as stored now. */
  get changePending(): number {
    return this.current()
      .filter((c) => c.state === 'change' && c.change)
      .reduce((t, c) => t + sum(deserializeProofs(c.change!)), 0);
  }

  /**
   * Sweep the change of one closed channel into the wallet (its own swap, the only request), then forget the
   * channel (or keep it until the wallet has stored the money: retire). `busy` is asked first, inside this payer's
   * queue, as for checkGiven: a sweep next to a viewing would show the mint the two together. `done: false`: not
   * swept (busy, or the mint did not answer): try again later. A sweep whose answer was lost is found again (its
   * outputs were kept: SpilmanSender.sweep); change another tab or process holding these keys has swept since is
   * found spent, and the channel forgotten.
   */
  sweepChange(channelId: string, opts: { busy?: () => boolean | Promise<boolean> } = {}): Promise<{ returned: number; done: boolean }> {
    return this.serial(async () => {
      const s = this.channels.find((c) => c.channel_id === channelId && c.state === 'change');
      if (!s || !s.change) return { returned: 0, done: true };
      if (opts.busy && (await Promise.resolve(opts.busy()).catch(() => true))) return { returned: 0, done: false };
      return this.sweepOne(s);
    });
  }

  /**
   * sweepChange's work, in this payer's queue, holding the record's lock: the page's scheduler (one tab at a time) and
   * "Close all" (sweepUrgent, in any tab) never sweep one record together, each on outputs of its own (round 4).
   * Held by another tab: not swept here (done false; its moment comes again). Without Web Locks: swept.
   */
  private async sweepOne(s: Stored): Promise<{ returned: number; done: boolean }> {
    const r = await ifFree(SWEEP_LOCK + s.channel_id, () => this.sweepHeld(s)).catch(() => undefined);
    if (r === undefined) return this.sweepHeld(s);
    return r.ran ? r.value : { returned: 0, done: false };
  }

  private async sweepHeld(s: Stored): Promise<{ returned: number; done: boolean }> {
    // As stored now: another tab may have swept it just before this one took the lock.
    const stored = this.base.has(s.channel_id) ? this.storedNow()?.(s.channel_id) : undefined;
    if (stored === null) {
      this.drop(s);
      this.base.delete(s.channel_id);
      return { returned: 0, done: true };
    }
    if (stored !== undefined && stored !== this.base.get(s.channel_id)) {
      try {
        const next = JSON.parse(stored) as Stored;
        if (next.state !== 'change') return { returned: 0, done: true };
        if (next.sweep_outputs) s.sweep_outputs = next.sweep_outputs;
      } catch {
        /* unreadable: as this tab has it */
      }
    }
    if (!s.change) return { returned: 0, done: true };
    if (!s.changeKeys) {
      // From before item 12 (see armSweeps), its keyset unknown to the wallet then.
      if (bare(s)) return { returned: 0, done: false };
      try {
        s = this.bareChange(s, deserializeProofs(s.change), s.sweepAfter ?? 0);
        await this.save();
      } catch {
        return { returned: 0, done: false };
      }
    }
    clearTimeout(this.sweepTimers.get(s.channel_id));
    this.sweepTimers.delete(s.channel_id);
    const w = this.wallet;
    const held = () => w.balance + (w.unsavedBalance ?? 0);
    const proofs = deserializeProofs(s.change!);
    const before = held();
    const unsavedBefore = w.unsavedSecrets();
    try {
      // A sweep of ours that reached the mint, its answer or this record's removal lost (a crash, a page killed between
      // the two writes): its proofs again, from the mint, perhaps spent since. Taken in only if unspent (adopt), never
      // added as fresh (review 2026-12-23 round 2, item 4; as the settle's sweep, audit round 3, A1).
      const swept = s.sweep_outputs ? await restoreOwnOutputs(w.wallet, s.sweep_outputs) : undefined;
      if (swept) {
        if (swept.length) await w.adopt(swept);
      } else {
        for (let refreshed = false; ; ) {
          // Outputs saved for a sweep that never reached the mint are used again, unless their keyset is no longer the
          // active one (rotated since: the mint signs nothing in it now, and never signed these): new ones, saved first.
          let outs = s.sweep_outputs?.map((o) => OutputData.deserialize(o));
          if (!outs || outs.some((o) => !this.activeKeyset(o.blindedMessage.id))) {
            outs = sweepOutputsFor(w.wallet, undefined, proofs);
            s.sweep_outputs = outs.map((o) => OutputData.serialize(o));
            await this.save();
          }
          try {
            await w.add(await sweepWithKeys(w.wallet, proofs, s.changeKeys!, outs));
            break;
          } catch {
            // Spent already, and not by our sweep (its outputs unsigned): another tab or process with these keys swept it.
            const states = await w.wallet.checkProofsStates(proofs).catch(() => undefined);
            const spent = !!states?.length && states.every((x) => x.state === 'SPENT');
            if (!spent) {
              // Refused, and not carried out. The mint may have rotated its keyset since the wallet read its keysets (a
              // process or a tab open for long): read them again (GETs only), and if these outputs' keyset is no longer
              // active, try once more on new outputs, the same inputs (round 3). Otherwise its next moment does.
              if (!refreshed && (await w.refreshKeysets?.().then(() => true, () => false)) && outs.some((o) => !this.activeKeyset(o.blindedMessage.id))) {
                refreshed = true;
                continue;
              }
              return { returned: 0, done: false };
            }
            const ours = await restoreOwnOutputs(w.wallet, s.sweep_outputs!).catch(() => null);
            if (ours === null) return { returned: 0, done: false };
            if (ours?.length) await w.adopt(ours);
            break;
          }
        }
      }
    } catch (e) {
      // (Worth nothing any more, the fee having risen above it: nothing to wait for.)
      if (!(e instanceof SpilmanError && e.code === 'dust')) return { returned: 0, done: false };
    }
    await this.retire(s, unsavedBefore);
    return { returned: Math.max(0, held() - before), done: true };
  }

  /** Does the mint sign in keyset `id` now (as the wallet last loaded its keysets)? */
  private activeKeyset(id: string) {
    try {
      return this.wallet.wallet.getKeyset(id).isActive;
    } catch {
      return false;
    }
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
    clearTimeout(this.sweepTimers.get(channelId));
    this.sweepTimers.delete(channelId);
    void this.save().catch(() => undefined);
  }

  /**
   * Value waiting in scoped channels left by interrupted viewings (not
   * settled on load), as stored now: not one another tab has given away
   * since (audit R4).
   */
  get leftOver() {
    // (And a closed one whose change a page could not store before it went: "Close all" fetches it. And change waiting
    // whose keyset expires soon (mustBy): "Close all" sweeps it.)
    const unstored = (s: Stored) => s.state === 'closed' && s.unstored !== undefined && !this.awaiting.has(s.channel_id);
    return this.current()
      .filter((s) => (bare(s) ? unstored(s) || this.mustBy(s) !== undefined : (s.state === 'open' || s.state === 'closed-remote' || unstored(s)) && s.scope !== undefined))
      .reduce((t, s) => t + (bare(s) ? this.changeValue(s) : s.params.capacity - this.kept(s)), 0);
  }

  /** Waiting change whose keyset expires soon (mustBy), in sat: the app tells the viewer. */
  get changeUrgent() {
    return this.current()
      .filter((s) => this.mustBy(s) !== undefined)
      .reduce((t, s) => t + this.changeValue(s), 0);
  }

  /** What a bare record holds: its change, or once swept (closed, unstored), what its sweep gave. */
  private changeValue(s: Stored) {
    if (s.state === 'closed' && s.sweep_outputs) return s.sweep_outputs.reduce((a, o) => a + OutputData.deserialize(o).blindedMessage.amount.toNumber(), 0);
    return s.change ? sum(deserializeProofs(s.change)) : 0;
  }

  /** When waiting change's keyset expires (unix seconds), if that is within URGENT_BEFORE_KEYSET_EXPIRY. */
  private mustBy(s: Stored, now = Date.now() / 1000): number | undefined {
    if (s.state !== 'change' || !s.change) return undefined;
    const e = this.keysetExpiry(deserializeProofs(s.change));
    return e !== undefined && e - now <= URGENT_BEFORE_KEYSET_EXPIRY ? e : undefined;
  }

  /**
   * `only`: one given channel (checkGiven): the mint alone is asked, never the receiver. `later`: change kept to be
   * swept at its own moment (changeDelaySec), not in `returned`.
   */
  private async settleNow(keyServer?: string, opts: { dueWithin?: number; except?: string; scope?: string; includeScoped?: boolean; only?: string; collect?: string; openOnly?: boolean; now?: boolean } = {}): Promise<{ closed: number; returned: number; peers: string[]; later: number }> {
    if (opts.collect === undefined) await this.collected();
    let closed = 0;
    let later = 0;
    const peers: string[] = []; // whose channels were closed, for the viewer's log
    let returned = 0;
    const now = Math.floor(Date.now() / 1000);
    const w = this.wallet;
    const due = (c: Stored) => opts.dueWithin === undefined || c.params.expiry_timestamp - (now + (c.skew ?? 0)) <= opts.dueWithin;
    // "Close all": not the channels of a viewing that plays now, in any tab (its lock is held).
    const live = opts.scope === undefined && opts.includeScoped !== false && opts.only === undefined ? await liveViewings() : undefined;
    const inScope = (c: Stored) => (opts.scope !== undefined ? c.scope === opts.scope : c.scope === undefined || (opts.includeScoped !== false && !live?.has(c.scope)));
    const candidates =
      opts.only !== undefined
        ? this.channels.filter((c) => c.channel_id === opts.only && c.state === 'given')
        : opts.collect !== undefined
        ? this.channels.filter((c) => c.channel_id === opts.collect && c.state === 'closed-remote')
        : this.channels.filter((c) => ((c.state === 'closed-remote' && !opts.openOnly) || (c.state === 'open' && due(c))) && (!keyServer || c.keyServer === keyServer) && c.keyServer !== opts.except && inScope(c));
    /**
     * Proofs the mint has just made for us (a sweep, a refund): add them as
     * they are. Never ask the mint about them (NUT-07): that would show it
     * their Ys, and it would recognise them when we spend them, linking this
     * channel to whatever they pay for next (test/linkability.test.ts).
     */
    // (Counting what the wallet holds unsaved too: storage full, it is back all the same.)
    const held = () => w.balance + (w.unsavedBalance ?? 0);
    const fresh = async (proofs: Proof[]) => {
      const before = held();
      await w.add(proofs);
      return held() - before;
    };
    /**
     * Proofs restored from the mint after a crash (perhaps taken, even spent, already): swapped for fresh ones.
     * adopt() returns only once each is taken in or known spent, and throws otherwise (no room, the mint not
     * answering): the channel, the only record of these outputs, then stays for later (audit round 3, A1).
     */
    const restored = async (proofs: Proof[]) => {
      const before = held();
      if (proofs.length) await w.adopt(proofs);
      return Math.max(0, held() - before);
    };
    for (const s of candidates) {
      const unsavedBefore = w.unsavedSecrets();
      try {
        const sender = this.sender(s);
        if (s.status === 'unfunded') {
          // The funding swap's answer was lost: did the mint sign our funding outputs?
          const restored = await sender.restoreFunding(w.wallet).catch(() => undefined);
          if (restored === undefined) continue; // the mint did not answer: try again later
          if (!restored) {
            if (w.unsettled(sender.fundingOutputData())) continue; // (it may happen still: the wallet does not know yet)
            // The funding swap never happened: nothing is locked, nothing to keep.
            this.forget(s.channel_id);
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
        if (s.status === 'open' && s.cancel !== undefined && opts.only === undefined) {
          // 0. The receiver had no room for it, and has signed that everything comes back.
          const back = await sender.cancel(w.wallet, s.cancel).catch(() => undefined);
          if (back) (proofs = back), (noticed = true);
        } else if (s.status === 'open' && opts.only === undefined) {
          // 1. Ask the receiver to close now and hand back our outputs' signatures.
          // Signed ahead but not used (or never used): offer to settle for what we bought.
          const used = this.kept(s);
          const body: CloseRequest = {
            sig: signCloseRequest(s.channel_id, s.sender_secret_key),
            ...((used < s.balance || s.balance === 0) && { final: sender.signBalance(used) }),
          };
          // Twice, as a give-away goes (audit S5). No answer (or none in time, FS6): ask the mint (2.)
          const reply = await this.closeRequest(`${s.keyServer}/channel/${s.channel_id}/close`, body);
          // Given away while this close was on its way (the tab going: web/give-away.ts), and forgotten (or kept for its
          // opt-in check): the receiver carries out the give-away instead if it came in time (review C1), and the device
          // has let the channel go either way. Nothing of it is expected back, and the mint is asked nothing about it
          // (as after any give-away).
          if (s.state === 'given' || this.forgotten.has(s.channel_id)) continue;
          // Believed only for a balance we signed (above it, the receiver claims money we never gave), and, when it
          // leaves us no outputs to check, only once the mint shows the funding spent: a reply of "closed at the
          // whole capacity" with nothing in it would otherwise have us forget a channel whose change is still
          // there (review R3; the draft: "do not infer ... successful settlement from absent close signatures").
          if (reply?.executed && Number.isSafeInteger(reply.balance) && reply.balance >= 0 && reply.balance <= s.balance) {
            const mine = sender.channel.commitmentOutputs(reply.balance).filter((o) => o.context === 'sender').length;
            // (Nothing of ours left in it, used to its capacity: nothing to lose, so the mint is not asked: C1's window.)
            const nothingOurs = this.kept(s) >= s.params.capacity;
            if (reply.sender_signatures.length === mine && (mine > 0 || nothingOurs || (await sender.fundingState(w.wallet).catch(() => 'unknown')) === 'spent')) {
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
            // Given away, and the receiver has taken it in (CloseRequest.key): nothing is left to fetch.
            if (s.state === 'given' && proofs.length && (await w.wallet.checkProofsStates(proofs)).every((x) => x.state === 'SPENT')) proofs = [];
            const worth = proofs.length > 0 && sum(proofs) - w.wallet.getFeesForProofs(proofs).toNumber() > 0;
            // From the receiver's notice, the mint has not been shown which outputs are ours: swept later, at its own
            // moment, so it does not show the mint the split right after the close (review 2026-12-23, item 6).
            if (worth && noticed && opts.only === undefined && !opts.now && this.changeDelayMax() > 0) {
              const kept = this.bareChange(s, proofs, Math.floor((Date.now() + this.changeDelay(proofs)) / 1000));
              await this.save();
              this.armSweep(kept);
              later += sum(proofs);
              closed++;
              peers.push(s.keyServer);
              continue;
            }
            if (worth) returned += await fresh(await sender.sweep(w.wallet, proofs));
          }
        }
        closed++;
        peers.push(s.keyServer);
        await this.retire(s, unsavedBefore);
      } catch {
        // The mint or the receiver failed mid-way: the channel is still ours; try again later.
      }
    }
    return { closed, returned, peers, later };
  }
}
