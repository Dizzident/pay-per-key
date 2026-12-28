import { keepFor, limitsUs, mayAskMint, restMs, takesMore } from './mint-manners.ts';
import { newKeysets } from './keysets.ts';
import { jsonAtMost, said } from './read-limit.ts';
import type { IncomingMessage } from 'node:http';
import type { FromDisk } from './from-disk.ts';
import { MintOperationError, deserializeProofs, serializeProofs, type Proof, type Wallet } from '@cashu/cashu-ts';
import {
  ChannelsFull,
  SpilmanError,
  SpilmanReceiver,
  keysetInfoFromWallet,
  mintSupportsRerandomize,
  normalizeMint,
  type ChannelOpen,
  type PaymentUpdate,
  type ReceiverChannelRecord,
  type TrustedKeyset,
} from './spilman/index.ts';
import {
  parsePaymentHeader,
  requestCode,
  verifyCloseRequest,
  type ChannelOffer,
  type ChannelStatus,
  type CloseReply,
  type CloseRequest,
  type OpeningPayment,
} from './channel-wire.ts';
import { SpilmanSender } from './spilman/sender.ts';
import type { StateDb } from './state-db.ts';
import { signTowerUpload, towerAccount } from '../tube/watchtower.ts';
import { useLibsecp256k1 } from './native-secp.ts';
import { InFlight } from './in-flight.ts';

/** Did the mint itself say no (with this code)? */
const refusedAs = (e: unknown, code?: number) => e instanceof MintOperationError && (code === undefined ? !!e.code : e.code === code);

/** How long an exact retry of a channel payment (the latest one, repeated) is served the same item free. */
const RETRY_MS = 120_000;
/** First-payment checks of channels opened within this window go to the mint in one request. */
const FIRST_CHECK_GATHER_MS = 10;
/**
 * Every answer to a close request is padded to this many bytes (or a multiple of it): a finished viewing's answer
 * carries the payer's change signatures and a give-away's none, and through OHTTP the relay sees each answer's size
 * (review 2026-12-23, item 7; audit S5). 8 KiB holds about 34 signatures: change of up to 2^34 in one
 * power-of-two keyset. Spaces are appended: JSON allows them after the value.
 */
const CLOSE_ANSWER_BYTES = 8192;
const padCloseAnswer = (body: string) => {
  const n = Buffer.byteLength(body);
  return body + ' '.repeat(Math.max(1, Math.ceil(n / CLOSE_ANSWER_BYTES)) * CLOSE_ANSWER_BYTES - n);
};
/** A sweep is done at least this long before its proofs' keyset expires (NUT-02 final_expiry), whatever its delay. */
const SWEEP_BEFORE_KEYSET_EXPIRY_SEC = 86_400;

/** A uniform random integer in [min, max] (crypto: the delay must not be guessable from the close). */
function uniform(min: number, max: number): number {
  if (max <= min) return min;
  const span = max - min + 1;
  return min + (crypto.getRandomValues(new Uint32Array(1))[0]! % span);
}

export async function readBody(req: IncomingMessage, limit = 1 << 20): Promise<string> {
  return (await readBytes(req, limit)).toString('utf8');
}

export function readBytes(req: IncomingMessage, limit = 1 << 20): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        chunks.length = 0; // (the rest is read and dropped, so that the refusal can be sent)
        if (size > 2 * limit + (1 << 20)) req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export interface ChannelStats {
  channelsOpened: number;
  channelPayments: number;
  channelSignatures: number;
  channelsClosed: number;
  /** Channels found blocked: the mint had already signed an output of their close (see docs/CHANNELS.md). */
  channelsBlocked: number;
  mintRedemptions: number;
  rejected: number;
}

export interface ChannelReceiverOptions {
  wallet: Wallet;
  mintUrl: string;
  unit: string;
  /** The receiver's key: channels are locked to it, closes are signed with it. */
  privkey: string;
  /**
   * What starting this costs at this segment (lib/min-buy.ts): 0 without a minimum, undefined if it is not sold here.
   * A channel opened for it comes with a first payment that covers it.
   */
  startCost?: (content: string, index: number) => Promise<number | undefined>;
  /** Does everything sold here have a minimum? Then no channel is opened without that first payment. */
  startRequired?: () => Promise<boolean>;
  minLifetime?: number;
  maxLifetime?: number;
  /** At a mint that limits us, no channel is offered while all the times for closing one of this lifetime are taken (seconds, default 3600: what viewers ask for). */
  fullWithinSec?: number;
  maxCapacity?: number;
  /** Close a channel this long before its expiry (after that the payer could take it all back). */
  closeMarginSec?: number;
  checkMs?: number;
  /** Counters, shared with the service using the receiver. */
  stats: ChannelStats;
  /** Take in our outputs after a close (still locked to `privkey`, NUT-28 blinded per proof); returns what was added. */
  collect: (proofs: Proof[], privkey: string) => Promise<number>;
  /**
   * Take in our outputs of a close later, not at the close: each channel's at
   * its own random moment, uniform in `[min, max]` seconds after its close,
   * one at a time and each in its own swap, never several channels' together
   * (that would show the mint they are one receiver's). The close shows the
   * mint the sum of both parts, split into outputs; a sweep right after it
   * would show our part exactly, and so how many items the payer bought
   * (docs/CHANNELS.md, "amounts (a)"; the draft's privacy section). Our
   * outputs carry no locktime and no refund path (P2PK to our blinded key,
   * no tags), so waiting puts nothing at risk; each sweep is still done a day
   * before its keyset expires. Pending sweeps are kept in `db` and survive a
   * restart: one found overdue then gets a fresh delay of its own, over the
   * whole `[min, max]` (not bunched just after the restart).
   * Closes made to raise cash (`closeIdle`) or to close everything
   * (`closeAll`) sweep at once. Default `[0, 0]`: at once.
   */
  sweepDelaySec?: [min: number, max: number];
  /** What is sold, for log lines ("keys", "segments"). */
  items?: string;
  /**
   * After a close: the balance it closed at, and the value of the items sold
   * on the channel. More than sold: credit signed ahead and kept, or the rest
   * of a channel the payer gave away (docs/CHANNELS.md, "Leftover channels").
   * `byPayer`: the payer asked for this close (its signed close request: a
   * give-away, or its settle), rather than this service choosing it (the
   * expiry margin, `closeIdle`, `closeAbove`, a close found at the mint).
   * Only the payer's own close gives what it keeps beyond the items sold
   * (audit S6).
   */
  onClosed?: (channelId: string, closed: { balance: number; consumed: number; byPayer: boolean }) => void;
  /**
   * Where channels are kept. Every payment is written here before it is
   * accepted, so a restart loses neither money (the latest signed balance)
   * nor track of what was already sold against it. Without it, channels
   * live in memory only.
   */
  db?: StateDb;
  log: (msg: string) => void;
  /**
   * Detecting a payer who blocks the close of an ordinary channel
   * (docs/CHANNELS.md, "A payer can block the close"): the commitment is
   * checked at the mint (read-only NUT-09 restore) right after a channel's
   * first payment (its item goes out first; later payments wait for the
   * result), before closing, every `checkOutputsMs` (default 60 s) for
   * channels paid since their last check, and before accepting a payment
   * that takes the balance more than `maxUnverifiedIncrease` beyond the last
   * check (default: unlimited; 0 checks every new balance first, the first
   * included). Checks of many channels share requests: up to `maxProofs`
   * outputs per restore. Rerandomized channels are never checked.
   */
  maxUnverifiedIncrease?: number;
  checkOutputsMs?: number;
  /**
   * Close a channel once its balance reaches this (the payer goes on in a
   * new one): caps what a blocked close can cost. Ordinary channels only,
   * unless `capRerandomized` (a rerandomized close cannot be blocked).
   */
  closeAbove?: number;
  capRerandomized?: boolean;
  /**
   * Accept only rerandomized channels (NUT-03 PR #463), whose close a payer
   * cannot block; refuse ordinary ones. Default false: rerandomized when the
   * mint advertises it (the payer picks it), ordinary otherwise. With a mint
   * that does not advertise it, no channel can be opened.
   */
  requireRerandomized?: boolean;
  /** Most proofs in any swap of a channel (default: the mint's max_array_length, at most 1000, less 10). */
  maxProofs?: number;
  /**
   * A watchtower (src/tube/watchtower.ts) that closes our channels if we
   * cannot: it is sent the close at the latest balance (a complete swap
   * request, both signatures) whenever the balance went up, to submit at
   * expiry − `leadSec` (default 120 s, after our own close at
   * `closeMarginSec`). `payFee` pays the tower's fee for a new channel
   * (an encoded token), or returns undefined to skip that channel.
   * `takeBack` takes such a token back into our wallet, resolving once it is
   * back or found spent (the tower took it), and throwing if the mint cannot
   * tell: for a token made for an upload that got no answer, kept (in the
   * channel's row) for the next round, and taken back if that round's fee
   * differs or the channel has closed meanwhile. A take-back that fails is
   * tried again after 1 minute, then 2, 4, ... up to an hour between tries;
   * after `takeBackGiveUpSec` (default 7 days) of failures the token is
   * given up for lost, and logged (review round 4).
   */
  /**
   * A watchtower that closes our channels if this service dies (src/tube/watchtower.ts).
   * It sees what it is given, so it is given little: a channel's close only
   * once the channel has been idle for `idleSec` (default 60: a per-viewing
   * channel's final balance, if the viewer left without closing it), or once
   * its deadline is within `nearSec` (default 600). A full channel goes at
   * half its life, whenever it filled: its payer may still be watching, on
   * its next channel, and when it filled would show the pace. It never sees a channel's
   * balance grow payment by payment (the viewer's pace). Channels closed while
   * active (the usual case) never reach it.
   */
  watchtower?: { url: string; accountSk: string; everyMs?: number; leadSec?: number; idleSec?: number; nearSec?: number; payFee?: (amount: number) => Promise<string | undefined>; /** The most to pay it for a channel (default 50, in the channel's unit): it names its fee itself. */ maxFee?: number; /** Resolves to 'spent' if the tower had taken it. */ takeBack?: (token: string) => Promise<void | 'spent'>; takeBackGiveUpSec?: number };
}

/** A failed take-back of a kept fee token is tried again after this (seconds), doubling up to TAKE_BACK_RETRY_MAX. */
const TAKE_BACK_RETRY_FIRST = 60;
const TAKE_BACK_RETRY_MAX = 3600;
/** A kept fee token whose take-back has failed this long is given up for lost (seconds). */
const TAKE_BACK_GIVE_UP = 7 * 86_400;

/** A kept fee token (Usage.towerToken): `failedAt`, the first failed take-back; `tries` since; `nextAt`, the next try (unix seconds). */
type TowerToken = { fee: number; token: string; failedAt?: number; tries?: number; nextAt?: number };

export type Send = (status: number, body: string | Uint8Array | FromDisk, headers?: Record<string, string>) => void;

/**
 * What came of a channel payment: refused (`error`), a sale, or an exact
 * retry of the latest sale (`retry`): the same item served again because its
 * answer was lost. A retry is not a sale: the caller counts nothing, credits
 * no one and records nothing for it (docs/CHANNELS.md, "Retries are safe").
 */
export type PayResult = { error: string; retry?: undefined } | { error?: undefined; retry: boolean };

/** What this service tracks around each NUT-XX channel record. */
interface Usage {
  /** Value of the items already released against the channel. */
  consumed: number;
  /** Items sold on it, and when (an exact retry within RETRY_MS is served free). */
  bought: Map<string, number>;
  sales: number;
  lastPaid: number;
  /**
   * A retry at the latest balance must carry its request code: the payment
   * that signed that balance carried a valid one, or the balance was signed
   * ahead (its later sales were paid from credit, each with its code). Only
   * the payer and we can compute a code; anyone who has seen the signature
   * (a watchtower is given it with the close) cannot. Undefined (a row
   * from before this field): required.
   */
  coded?: boolean;
  /** Of the balance, what does not come back whatever was bought: the minimum of what was started on it (lib/min-buy.ts). Absent: nothing. */
  floor?: number;
  /** What was started on it that has a minimum: paid once for each. */
  started?: string[];
  /** The close, once done (or given up): what the payer is told. */
  closed?: CloseReply;
  /** Balance of the close last handed to the watchtower. */
  towerBalance?: number;
  /** Our outputs of the close, not swept yet, and when they will be (ms; see sweepDelaySec). */
  pending?: { proofs: Proof[]; due: number };
  /**
   * The payer asked for the close (a signed close request: its give-away or its settle). Kept, so a close we make
   * later (the first failed: the mint was down, say) is still the payer's, for onClosed (review item 9, audit S6).
   */
  payerAsked?: boolean;
  /** The balance it asked for (less than it had signed: what it bought), signed by it: that close counts, also when we make it later. */
  final?: PaymentUpdate;
  /**
   * A token made for the watchtower's fee whose upload got no answer (the tower went down between the quote and
   * the paid upload): the tower may have it or not. Used for the next round's upload if the fee is the same, else
   * taken back (watchtower.takeBack), and so at the channel's close.
   */
  towerToken?: TowerToken;
  /** The change of a close that its payer gave away too late (CloseRequest.key): the channel's key, and when it is taken in (ms). `done`: it is. */
  left?: { key?: string; due: number; done?: true };
}

/** One row per channel in the StateDb: the NUT-XX record and our usage of it, written together. */
interface Row {
  record: ReceiverChannelRecord;
  consumed: number;
  sales: number;
  lastPaid: number;
  bought: [string, number][];
  closed?: CloseReply;
  towerBalance?: number;
  coded?: boolean;
  /** Usage.pending, its proofs serialized. */
  pending?: { proofs: ReturnType<typeof serializeProofs>; due: number };
  payerAsked?: boolean;
  final?: PaymentUpdate;
  towerToken?: TowerToken;
  left?: Usage['left'];
  floor?: number;
  started?: string[];
}

/**
 * The receiving side of payment channels (docs/CHANNELS.md), for any service
 * that sells items per request: a creator's key server, a seeder selling
 * encrypted segments, a watchtower. Channels are NUT-XX Spilman channels
 * (src/lib/spilman), checked offline by SpilmanReceiver. This answers
 * /channel/info, /channel/open, /channel/<id> and /channel/<id>/close,
 * checks X-PPK-Channel payments (src/lib/channel-wire.ts), and closes
 * channels before they expire.
 */
export function startChannelReceiver(o: ChannelReceiverOptions) {
  // Check payment signatures with libsecp256k1 once it has loaded (pure JS until then).
  void useLibsecp256k1();
  /** The receiver's own background work (timers' jobs), so stop() can wait for it (see InFlight). */
  const work = new InFlight(o.log);
  const usage = new Map<string, Usage>();
  const newUsage = (): Usage => ({ consumed: 0, bought: new Map(), sales: 0, lastPaid: Date.now() });
  /** The least a close may leave us: what was bought, or the minimum if that is more. */
  const kept = (u: Usage) => Math.max(u.consumed, u.floor ?? 0);
  const closeMargin = o.closeMarginSec ?? 300;
  const leftWaits = (u?: Usage) => !!u?.left && !u.left.done;
  const keysets: TrustedKeyset[] = [keysetInfoFromWallet(o.wallet)];

  // ---- durable state: one row per channel, overwritten on every change
  const table = o.db?.table<Row>('spilman-channels');
  /** SpilmanReceiver's persist hook, and ours: the record and its usage, in one synchronous write. */
  function writeRow(rec: ReceiverChannelRecord) {
    const u = usage.get(rec.channel_id) ?? newUsage();
    usage.set(rec.channel_id, u);
    if (!table) return;
    const now = Date.now();
    for (const [item, at] of u.bought) if (now - at >= RETRY_MS) u.bought.delete(item);
    const row: Row = { record: rec, consumed: u.consumed, sales: u.sales, lastPaid: u.lastPaid, bought: [...u.bought], closed: u.closed, towerBalance: u.towerBalance, coded: u.coded, ...(u.payerAsked && { payerAsked: true }), ...(u.final && { final: u.final }), ...(u.pending && { pending: { proofs: serializeProofs(u.pending.proofs), due: u.pending.due } }), ...(u.towerToken && { towerToken: u.towerToken }), ...(u.left && { left: u.left }), ...(u.floor && { floor: u.floor, started: u.started }) };
    // Kept a day past expiry (until then the channel must not be reopened),
    // and for as long as a close's proofs are not in our wallet yet, or a tower's fee token not taken back.
    const unswept = (rec.status === 'closed' || rec.status === 'closing') && !rec.swept;
    table.put(rec.channel_id, row, unswept || u.towerToken || leftWaits(u) ? undefined : rec.params.expiry_timestamp + 86_400);
  }
  const restored: Record<string, ReceiverChannelRecord> = {};
  if (table) {
    o.db!.prune();
    for (const [id, r] of table.all()) {
      restored[id] = r.record;
      usage.set(id, { consumed: r.consumed, bought: new Map(r.bought), sales: r.sales, lastPaid: r.lastPaid, closed: r.closed ?? undefined, towerBalance: r.towerBalance, coded: r.coded ?? true, ...(r.payerAsked && { payerAsked: true }), ...(r.final && { final: r.final }), ...(r.pending && { pending: { proofs: deserializeProofs(r.pending.proofs), due: r.pending.due } }), ...(r.towerToken && { towerToken: r.towerToken }), ...(r.left && { left: r.left }), ...(r.floor && { floor: r.floor, started: r.started }) });
      if (!keysets.some((k) => k.id === r.record.params.keyset_id)) {
        try {
          keysets.push(keysetInfoFromWallet(o.wallet, r.record.params.keyset_id));
        } catch {
          o.log(`error: channel ${id.slice(0, 8)}: keyset ${r.record.params.keyset_id} unknown to the mint`);
        }
      }
    }
    const legacy = o.db!.table<unknown>('channels').size();
    if (legacy) o.log(`note: ${legacy} channels in the pre-NUT-XX format are ignored`);
  }
  const rcv = new SpilmanReceiver(
    o.privkey,
    {
      keysets,
      minLifetimeSec: o.minLifetime ?? 600,
      // A little slack: the payer's clock and the request's travel time.
      maxLifetimeSec: (o.maxLifetime ?? 7 * 86400) + 300,
      // No payment is taken this close to expiry (or within the close margin, if shorter).
      closeMarginSec: Math.min(closeMargin, 30),
      maxCapacity: o.maxCapacity ?? 1_000_000,
      maximumAmountForOneOutput: 0, // as offered below
      maxProofs: o.maxProofs ?? Math.min(o.wallet.getMintInfo().maxArrayLength, 1000) - 10,
      // The first payment is checked after its item goes out (see pay()).
      outputCheck: { maxUnverifiedIncrease: o.maxUnverifiedIncrease, deferFirst: true },
      requireRerandomized: o.requireRerandomized,
      hasRoom: (expiry) => roomFor(expiry - Date.now() / 1000) > 0,
    },
    { channels: restored },
    { persist: writeRow },
  );
  if (table) {
    const recs = Object.values(restored);
    const open = recs.filter((r) => r.status === 'open');
    if (recs.length) o.log(`restored ${recs.length} channels from ${o.db!.path} (${open.length} open, ${open.reduce((t, c) => t + c.balance, 0)} ${o.unit} signed in them)`);
  }

  if (o.requireRerandomized && !mintSupportsRerandomize(o.wallet))
    o.log(`warning: rerandomized channels are required but ${o.mintUrl} does not advertise them (NUT-03 nuts["3"].rerandomize): no channel can be opened`);
  const offer = (): ChannelOffer => {
    const ks = o.wallet.getKeyset();
    // Every active keyset of our unit is accepted: a payer funds in its own wallet's
    // keyset, never one we pick (a rare one would mark its change; GAPS V2).
    const accepted = [ks.id];
    for (const k of o.wallet.keyChain.getKeysets()) if (k.unit === o.unit && k.isActive && k.hasHexId && k.hasKeys && k.id !== ks.id) accepted.push(k.id);
    for (const id of accepted)
      if (!keysets.some((k) => k.id === id))
        try {
          rcv.trustKeyset(keysetInfoFromWallet(o.wallet, id));
        } catch {
          accepted.splice(accepted.indexOf(id), 1);
        }
    const rr = mintSupportsRerandomize(o.wallet);
    return {
      receiver_pubkey: rcv.pubkey,
      mint: normalizeMint(o.mintUrl),
      unit: o.unit,
      keyset_id: ks.id,
      keyset_ids: accepted,
      now: Math.floor(Date.now() / 1000),
      input_fee_ppk: ks.fee,
      maximum_amount_for_one_output: 0,
      min_lifetime: o.minLifetime ?? 600,
      // (0: no channel for now. Payers go by it before they put money in one, and pay one by one.)
      max_lifetime: isFull() ? 0 : longest,
      ...(full && longToo && { long_lifetimes: [LONG, longest] as [number, number] }),
      max_capacity: o.maxCapacity ?? 1_000_000,
      commitment_modes: o.requireRerandomized ? (rr ? ['rerandomized'] : []) : rr ? ['rerandomized', 'ordinary'] : ['ordinary'],
    };
  };

  const record = (id: string) => rcv.state.channels[id];
  const persist = (id: string) => {
    const rec = record(id);
    if (rec) writeRow(rec);
  };

  /**
   * Execute the close at the mint. If the funding is already spent (we closed
   * and crashed before saving, a watchtower closed it for us, or the payer
   * refunded after expiry), ask the mint which of our outputs it signed
   * (NUT-09) instead.
   */
  async function execute(id: string, cooperative?: PaymentUpdate, checked?: boolean, spent = false): Promise<{ proofs: Proof[]; reply: CloseReply }> {
    try {
      if (spent) throw new SpilmanError('funding_spent', 'the funding is spent, says the mint');
      // `latest`: a give-away that comes while the close's pre-check runs is carried out instead (review C1).
      const { proofs, notice } = await rcv.close(id, o.wallet, { cooperative, checked, latest: true });
      return { proofs, reply: { ...notice, executed: true } };
    } catch (e) {
      // (bad_randomness: a rerandomized close answered without its R; NUT-07 has it.)
      if (e instanceof SpilmanError && !['channel_closed', 'funding_spent', 'bad_randomness'].includes(e.code)) throw e;
      const rec = record(id)!;
      const states = await o.wallet.checkProofsStates(rec.funding).catch(() => []);
      if (!states.length || !states.every((st) => st.state === 'SPENT')) {
        // (An output of it is signed: since the check, that is.)
        if (refusedAs(e, 11003) && (await rcv.checkCommitment(id, o.wallet, rec.close?.balance).catch(() => undefined)) === 'blocked') throw new SpilmanError('channel_blocked', 'channel blocked: the mint already signed an output of its close');
        throw e;
      }
      const tower = usage.get(id)?.towerBalance;
      const { proofs: all, balance } = await rcv.recoverClose(id, o.wallet, tower === undefined ? [] : [tower]);
      // Our outputs, unless we already swept them into our wallet before the
      // crash (then the money is there, restored by the wallet itself).
      const st = all.length ? await o.wallet.checkProofsStates(all) : [];
      const proofs = all.filter((_, i) => st[i]?.state === 'UNSPENT');
      o.log(`channel ${id.slice(0, 8)}: funding already spent; recovered ${proofs.reduce((t, p) => t + p.amount.toNumber(), 0)} ${o.unit} of our outputs from the mint (closed at ${balance})${all.length > proofs.length ? ' (the rest already swept into our wallet)' : ''}`);
      // The payer restores its own outputs from the mint (NUT-09).
      return { proofs, reply: { channel_id: id, balance, sender_signatures: [], executed: true } };
    }
  }

  /** One close at a time per channel (the expiry timer and a payer's request can coincide). */
  const closing = new Map<string, Promise<CloseReply | undefined>>();
  /** The balance a close in progress executes at (fixed as it begins): what it already pays for (review C4). */
  const closeAt = new Map<string, number>();
  /**
   * `checked`: the commitment was just checked at the mint (checkCommitments), so the close skips its own pre-check.
   * `byPayer`: the payer's signed close request (see onClosed). `sweepNow`: our outputs are swept at once, whatever
   * `sweepDelaySec` (cash needed now). A close already running is returned as it is.
   */
  function closeChannel(id: string, why: string, final?: PaymentUpdate, checked?: boolean, byPayer = false, sweepNow = false, spent = false) {
    const running = closing.get(id);
    if (running) return running;
    const p = doClose(id, why, final, checked, byPayer, sweepNow, spent).finally(() => (closing.delete(id), closeAt.delete(id)));
    closing.set(id, p);
    return p;
  }

  function noteBlocked(id: string) {
    const rec = record(id)!;
    o.stats.channelsBlocked++;
    o.log(
      `ALERT: channel ${id.slice(0, 8)} is BLOCKED: the mint already signed ${rec.blocked?.signed ?? '?'} output(s) of its close at balance ${rec.blocked?.balance ?? rec.balance}, so it cannot be closed; the payer can take back the ${rec.balance} ${o.unit} it signed after expiry. No more payments are taken on it.`,
    );
  }

  /** Execute the latest commitment at the mint (one swap) and sweep our outputs (one more: at once, or later, see sweepDelaySec). */
  async function doClose(id: string, why: string, final?: PaymentUpdate, checked?: boolean, byPayer = false, sweepNow = false, spent = false): Promise<CloseReply | undefined> {
    const rec = record(id);
    const u = usage.get(id);
    if (!rec || !u || u.closed) return u?.closed;
    if (rec.status === 'blocked') throw new Error('channel blocked: it cannot be closed');
    byPayer ||= !!u.payerAsked; // the payer asked earlier, and that close failed (review item 9)
    final ??= u.final;
    // The payer may settle for less than it signed (credit it prepaid but did
    // not use), never for less than the items it actually bought, nor than the minimum of what it started.
    let cooperative: PaymentUpdate | undefined;
    if (final && rec.status === 'open' && final.channel_id === id && final.balance >= kept(u) && final.balance < rec.balance && rcv.checkCooperative(final)) {
      o.log(`channel ${id.slice(0, 8)}: closing at ${final.balance} ${o.unit} used instead of ${rec.balance} signed (unused credit back to the payer)`);
      cooperative = final;
    }
    closeAt.set(id, cooperative ? cooperative.balance : rec.balance);
    let unused: Awaited<ReturnType<typeof execute>> | undefined;
    if (!rec.signature && rec.status === 'open') {
      if (final?.channel_id === id && final.balance === 0 && u.consumed === 0 && rcv.checkCooperative(final)) {
        // Never used: co-sign the all-to-the-payer commitment, so its money is
        // not stuck until expiry. Costs us one mint call and nothing else.
        mayAskMint(o.mintUrl, byPayer);
        unused = await execute(id, final);
        // (Unless a give-away came while its pre-check ran, and was carried out instead: ours, collected below. Round 5.)
        if (!unused.proofs.length) {
          o.stats.mintRedemptions++;
          u.closed = unused.reply;
          rcv.markSwept(id); // nothing of ours in it; persists the row, with u.closed
          o.stats.channelsClosed++;
          o.log(`closed unused channel ${id.slice(0, 8)} (${why}): everything back to the payer`);
          return u.closed;
        }
      }
      if (!unused) {
        // Nothing to claim: the payer refunds after expiry.
        u.closed = { channel_id: id, balance: 0, sender_signatures: [], executed: false };
        rcv.abandon(id); // persists the row, with u.closed
        return u.closed;
      }
    }
    if (!unused) mayAskMint(o.mintUrl, byPayer, why === 'expiring');
    o.stats.mintRedemptions++;
    let out: Awaited<ReturnType<typeof execute>>;
    try {
      out = unused ?? (await execute(id, cooperative, checked && !cooperative, spent));
    } catch (e) {
      if (e instanceof SpilmanError && e.code === 'channel_blocked') noteBlocked(id);
      if (e instanceof SpilmanError && e.code === 'refunded' && rec.params.expiry_timestamp <= Date.now() / 1000) {
        u.closed = { channel_id: id, balance: 0, sender_signatures: [], executed: false };
        rcv.lost(id); // persists the row, with u.closed
        persist(id);
        o.log(`ALERT: channel ${id.slice(0, 8)} ran out before it was closed, and its payer has taken the money back: ${rec.balance} ${o.unit} lost`);
        return u.closed;
      }
      throw e;
    }
    // Our outputs are still locked to our (blinded) keys: collecting them is a
    // second swap. If we crash in between, closing again recovers them (execute
    // above), and the record is kept until then.
    // (While the mint limits us, not at once in any case: the swaps that it takes are for the closes.)
    const delayMs = sweepNow || !out.proofs.length ? 0 : sweepDelay(out.proofs, limitsUs(o.mintUrl) ? [Math.max(sweepMin, 600), Math.max(sweepMax, 1200)] : undefined);
    if (delayMs > 0) {
      // Later, at its own moment (sweepDelaySec): kept, with our outputs, until swept.
      u.closed = out.reply;
      u.pending = { proofs: out.proofs, due: Date.now() + delayMs };
      persist(id);
      scheduleSweep(id);
      o.stats.channelsClosed++;
      o.log(`closed channel ${id.slice(0, 8)} (${why}): ${out.reply.balance} ${o.unit} over ${u.sales} ${o.items ?? 'sales'}; our ${sumOf(out.proofs)} ${o.unit} swept in about ${Math.round(delayMs / 60_000)} min, on its own`);
      o.onClosed?.(id, { balance: out.reply.balance, consumed: u.consumed, byPayer });
      return u.closed;
    }
    const net = out.proofs.length ? await o.collect(out.proofs, o.privkey) : 0;
    u.closed = out.reply;
    rcv.markSwept(id); // persists the row, with u.closed
    persist(id);
    o.stats.channelsClosed++;
    o.log(`closed channel ${id.slice(0, 8)} (${why}): ${out.reply.balance} ${o.unit} over ${u.sales} ${o.items ?? 'sales'}, +${net} ${o.unit} after fees, two mint swaps in all`);
    o.onClosed?.(id, { balance: out.reply.balance, consumed: u.consumed, byPayer });
    return u.closed;
  }

  // ---- sweeping later (sweepDelaySec): each channel's outputs alone, at its own random moment
  const sumOf = (proofs: Proof[]) => proofs.reduce((t, p) => t + p.amount.toNumber(), 0);
  const [sweepMin, sweepMax] = o.sweepDelaySec ?? [0, 0];
  /** A sweep's delay (ms), at most until a day before its proofs' keyset expires. */
  function sweepDelay(proofs: Proof[], [min, max]: [number, number] = [sweepMin, sweepMax]): number {
    let ms = uniform(Math.max(0, min) * 1000, Math.max(0, max) * 1000);
    for (const id of new Set(proofs.map((p) => p.id))) {
      let expiry: number | undefined;
      try {
        expiry = o.wallet.getKeyset(id).expiry;
      } catch {
        // A keyset the wallet does not know: no cap from it.
      }
      if (expiry) ms = Math.min(ms, Math.max(0, (expiry - SWEEP_BEFORE_KEYSET_EXPIRY_SEC) * 1000 - Date.now()));
    }
    return ms;
  }
  const sweepTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Sweeps one at a time: two never go to the mint together. */
  let sweeping: Promise<void> = Promise.resolve();
  function scheduleSweep(id: string) {
    const u = usage.get(id);
    if (!u?.pending || work.stopping) return;
    clearTimeout(sweepTimers.get(id));
    const t = setTimeout(() => (sweepTimers.delete(id), work.job(`sweeping channel ${id.slice(0, 8)}`, () => sweepPending(id))()), Math.max(0, u.pending.due - Date.now()));
    t.unref();
    sweepTimers.set(id, t);
  }
  /**
   * Take in a closed channel's outputs kept for later (one swap, this channel's alone). If that fails, they are
   * looked up at the mint: spent already (swept before a crash, or its answer lost: the wallet restores what it
   * made), the channel is done; otherwise it is tried again after a fresh delay.
   */
  function sweepPending(id: string): Promise<number> {
    const run = sweeping.then(async () => {
      const u = usage.get(id);
      if (!u?.pending || !record(id)) return 0;
      const { proofs } = u.pending;
      let net = 0;
      try {
        mayAskMint(o.mintUrl, true); // (closes that cannot wait come first)
        net = await o.collect(proofs, o.privkey);
      } catch (e) {
        const st = await o.wallet.checkProofsStates(proofs).catch(() => []);
        const unspent = proofs.filter((_, i) => st[i]?.state !== 'SPENT');
        if (st.length !== proofs.length || unspent.length) {
          // Never sooner than a minute (a mint that is down is not asked in a loop).
          u.pending = { proofs: unspent.length && st.length === proofs.length ? unspent : proofs, due: Date.now() + Math.max(restMs(o.mintUrl) + 1000, 60_000, sweepDelay(proofs)) };
          persist(id);
          scheduleSweep(id);
          o.log(`error: sweeping channel ${id.slice(0, 8)}: ${(e as Error).message}; tried again in about ${Math.round((u.pending.due - Date.now()) / 60_000)} min`);
          return 0;
        }
        o.log(`channel ${id.slice(0, 8)}: its outputs are spent already (swept before a restart; the wallet restores its own outputs)`);
      }
      delete u.pending;
      rcv.markSwept(id); // persists the row, without pending
      o.log(`swept channel ${id.slice(0, 8)}: +${net} ${o.unit} after fees`);
      return net;
    });
    sweeping = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  /**
   * A give-away that came after the close (the tab went while its channel was being closed at what was used): the change
   * is locked to the channel's key, which came with it, and the payer has forgotten the channel. Taken in like our own
   * part, later and in its own swap; the key is kept until then.
   */
  function takeLeft(id: string, key: unknown) {
    const [rec, u] = [record(id), usage.get(id)];
    if (!rec || !u?.closed?.executed || u.left || u.closed.balance >= rec.params.capacity) return;
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) return;
    try {
      senderOf(rec, u.closed, key); // (throws unless it is this channel's)
    } catch {
      return;
    }
    u.left = { key, due: Date.now() + uniform(Math.max(0, sweepMin) * 1000, Math.max(0, sweepMax) * 1000) };
    persist(id);
    o.log(`channel ${id.slice(0, 8)}: the payer gave the rest after it was closed at ${u.closed.balance} ${o.unit}: taken in later`);
    scheduleLeft(id);
  }
  const senderOf = (rec: ReceiverChannelRecord, closed: CloseReply, key: string) =>
    SpilmanSender.load({ params: rec.params, sender_secret_key: key, channel_id: rec.channel_id, funding: rec.funding, balance: closed.balance, signature: null, status: 'open' }, keysetInfoFromWallet(o.wallet, rec.params.keyset_id));
  const leftTimers = new Map<string, ReturnType<typeof setTimeout>>();
  function scheduleLeft(id: string) {
    const u = usage.get(id);
    if (!leftWaits(u) || work.stopping) return;
    clearTimeout(leftTimers.get(id));
    const t = setTimeout(() => (leftTimers.delete(id), work.job(`taking in what was given of channel ${id.slice(0, 8)}`, () => sweepLeft(id))()), Math.max(0, u!.left!.due - Date.now()));
    t.unref();
    leftTimers.set(id, t);
  }
  function sweepLeft(id: string): Promise<void> {
    const run = sweeping.then(async () => {
      const [rec, u] = [record(id), usage.get(id)];
      if (!rec || !u?.closed || !u.left?.key || u.left.done) return;
      const done = (what: string) => ((u.left = { due: 0, done: true }), persist(id), o.log(`channel ${id.slice(0, 8)}: ${what}`));
      let proofs: Proof[] = [];
      try {
        mayAskMint(o.mintUrl, true); // (closes that cannot wait come first)
        const sender = senderOf(rec, u.closed, u.left.key);
        proofs = await sender.acceptCloseNotice(o.wallet, u.closed).catch(() => sender.restoreAt(o.wallet, u.closed!.balance));
        if (sumOf(proofs) <= o.wallet.getFeesForProofs(proofs).toNumber()) return done('what the payer gave is worth no more than its fee');
        const net = await o.collect(proofs, u.left.key);
        done(`took in what the payer gave after the close: +${net} ${o.unit} after fees`);
      } catch (e) {
        const st = proofs.length ? await o.wallet.checkProofsStates(proofs).catch(() => []) : [];
        if (st.length && st.every((x) => x.state === 'SPENT')) return done('what the payer gave is spent already');
        // (Not for ever: a mint may be gone for good.)
        if (Date.now() / 1000 > rec.params.expiry_timestamp + 30 * 86_400) return done(`what the payer gave could not be taken in for a month: ${(e as Error).message}`);
        o.log(`error: channel ${id.slice(0, 8)}: what the payer gave could not be taken in yet: ${(e as Error).message}`);
        u.left.due = Date.now() + Math.max(restMs(o.mintUrl) + 1000, uniform(60_000, 3_600_000));
        persist(id);
        scheduleLeft(id);
      }
    });
    sweeping = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  for (const [id, u] of usage)
    if (leftWaits(u)) {
      if (u.left!.due <= Date.now()) u.left!.due = Date.now() + uniform(Math.max(0, sweepMin) * 1000, Math.max(0, sweepMax) * 1000);
      scheduleLeft(id);
    }
  // Restored: each pending sweep at its time; one found overdue (the service was down) gets a fresh delay of its own.
  for (const [id, u] of usage)
    if (u.pending) {
      if (u.pending.due <= Date.now()) u.pending.due = Date.now() + sweepDelay(u.pending.proofs);
      scheduleSweep(id);
    }
  {
    const pending = [...usage.values()].filter((u) => u.pending);
    if (pending.length) o.log(`${pending.length} closed channel(s) to sweep later (${pending.reduce((t, u) => t + sumOf(u.pending!.proofs), 0)} ${o.unit})`);
  }

  const unclosed = () => Object.values(rcv.state.channels).filter((r) => r.status !== 'blocked' && !usage.get(r.channel_id)?.closed);

  /** What was bought on it: what is lost if it is not closed. (A payer can sign for more, and take that back as it is closed.) */
  const used = (rec: ReceiverChannelRecord, u = usage.get(rec.channel_id)) => (u ? kept(u) : 0);
  const byWorth = (a: ReceiverChannelRecord, b: ReceiverChannelRecord) => used(b) - used(a) || b.balance - a.balance;
  /** Closes that failed. `refused`: how often the mint said no to it; the others, of channels past their end: these are asked for ever more rarely, an hour apart at most. */
  const closeAgain = new Map<string, { refused: number; times: number; next: number }>();
  const refused = (rec: ReceiverChannelRecord) => closeAgain.get(rec.channel_id)?.refused ?? 0;
  function closeFailed(rec: ReceiverChannelRecord, e: Error, why = '') {
    o.log(`error: closing ${rec.channel_id.slice(0, 8)}${why}: ${e.message}`);
    const was = closeAgain.get(rec.channel_id) ?? { refused: 0, times: 0, next: 0 };
    const times = was.times + Number(rec.params.expiry_timestamp <= Date.now() / 1000);
    closeAgain.set(rec.channel_id, { refused: was.refused + Number(refusedAs(e)), times, next: times < 3 ? 0 : Date.now() + Math.min(3_600_000, 15_000 * 2 ** times) });
  }

  /** The last of the places for closing (`dueNow`) of a channel that ends in so many seconds. */
  const lastPlace = (left: number) => 4 + Math.max(0, Math.floor((left - closeMargin) / 30));
  /** Places for closing. `take`: the latest one that is still free up to this one, or -1. */
  function closingPlaces() {
    /** Of each place that is taken: which one to look at next. (Quick also with ten thousand channels.) */
    const next = new Map<number, number>();
    const take = (last: number): number => {
      let place = last;
      while (next.has(place)) place = next.get(place)!;
      for (let p = last; p !== place; ) {
        const to = next.get(p)!;
        next.set(p, place);
        p = to;
      }
      if (place >= 0) next.set(place, place - 1);
      return place;
    };
    return { take, taken: (place: number) => next.has(place) };
  }
  /**
   * How many more channels of this lifetime could be closed in time, if the mint limits us. All that are open count,
   * also those that nothing was bought on yet: something may be at any time. One that could not be closed is taken
   * back by its payer, who then has had its keys for nothing. (A mint that has not limited us is not known to: the
   * first rush of closings shows it.)
   */
  function roomFor(lifetime: number): number {
    if (!limitsUs(o.mintUrl)) return Infinity;
    const [now, { take, taken }] = [Date.now() / 1000, closingPlaces()];
    for (const rec of unclosed()) if (rec.params.expiry_timestamp > now) take(lastPlace(rec.params.expiry_timestamp - now));
    let free = 0;
    for (let p = lastPlace(lifetime); p >= 0; p--) free += Number(!taken(p));
    return free;
  }
  /** For the offer, which anyone may ask for as often as they like: worked out once in two seconds. Full a little before it is, for those who were told that there is room. */
  let [full, longToo, fullAt, fullOf] = [false, false, -Infinity, -1];
  const longest = o.maxLifetime ?? 7 * 86400;
  const LONG = 86_400;
  function isFull(): boolean {
    if (performance.now() - fullAt < 2000 && fullOf === usage.size) return full;
    const none = (within: number) => roomFor(within) <= Math.ceil(lastPlace(within) / 20);
    const was = full;
    full = none(Math.min(o.fullWithinSec ?? 3600, longest));
    longToo = full && longest >= LONG && !none(LONG);
    [fullAt, fullOf] = [performance.now(), usage.size];
    if (full !== was) o.log(full ? `no more channels are offered for now: ${o.mintUrl} takes too few swaps a minute to close them all in time (payers pay one by one)` : 'channels are offered again');
    return full;
  }

  /**
   * Those of these channels that are to be closed now, the most valuable first: if there is no time for all, the
   * others are lost (their payers take all of it back), and a payer may let cheap ones end just before its dear one.
   * One that the mint has refused comes after them: its payer can see to it that it is refused again and again (with an
   * output of it held by a Lightning payment that does not end), and each try is one of the few swaps that it takes.
   * Nutshell takes 20 swaps a minute from an address unless told otherwise, and an address may have several programs.
   * So two closes a minute are counted on, and five in the last minutes: each channel gets the latest of these places
   * before its end that is still free, those in use and the most valuable first, and is due when that place comes, or
   * now if there is none. Not at a mint that takes more; as long as we do not know, the first time that anything is
   * due so early 21 are closed at once, which shows it.
   */
  function dueNow(live: ReceiverChannelRecord[], left: (rec: ReceiverChannelRecord) => number): ReceiverChannelRecord[] {
    const due = new Set(live.filter((rec) => left(rec) <= closeMargin));
    if (!takesMore(o.mintUrl)) {
      const done = (rec: ReceiverChannelRecord, u = usage.get(rec.channel_id)) => Number(!!u?.payerAsked || (u?.consumed ?? 0) >= rec.params.capacity);
      const places = new Map<number, ReceiverChannelRecord>();
      const { take } = closingPlaces();
      let early = false;
      for (const rec of live.filter((r) => r.signature).sort((a, b) => done(a) - done(b) || byWorth(a, b))) {
        const place = take(lastPlace(left(rec)));
        if (place < 0) due.add(rec);
        else places.set(place, rec);
        early ||= place <= 0;
      }
      for (const [place, rec] of places) if (place === 0 || (early && !limitsUs(o.mintUrl) && place < 21)) due.add(rec);
    }
    // (One closed already, whose outputs we have not taken in yet, can wait.)
    return [...due].sort((a, b) => Number(a.status === 'closed') - Number(b.status === 'closed') || refused(a) - refused(b) || byWorth(a, b));
  }

  let afterRest: ReturnType<typeof setTimeout> | undefined;
  async function closeExpiring() {
    const now = Math.floor(Date.now() / 1000);
    // While the mint limits how often it is asked, it is not: each try would keep the limit up, until all have expired.
    const left = (rec: ReceiverChannelRecord) => rec.params.expiry_timestamp - now;
    const open = unclosed().sort((a, b) => left(a) - left(b));
    const live = open.filter((rec) => left(rec) > 0);
    const due = dueNow(live, left);
    const rest = restMs(o.mintUrl);
    if (rest) {
      // (Those that cannot wait come first then: nobody's single token uses up what the mint allows.)
      if (due.some((rec) => left(rec) <= closeMargin)) keepFor(o.mintUrl, 60_000);
      if (due.length && !afterRest) {
        afterRest = setTimeout(() => ((afterRest = undefined), work.job('closing expiring channels', closeExpiring)()), rest + 20);
        afterRest.unref();
      }
      return;
    }
    // After those, the ones past their end: some can be closed still, if their payers have not taken the money back. The
    // mint says which, without a swap; the others are looked into one at a time (that takes several questions).
    const past = open.filter((rec) => left(rec) <= 0 && rec.signature && (closeAgain.get(rec.channel_id)?.next ?? 0) <= Date.now()).slice(0, 100);
    const states = past.length ? await o.wallet.checkProofsStates(past.flatMap((rec) => rec.funding)).catch(() => []) : [];
    let at = 0;
    const gone = new Set<string>();
    for (const rec of past) if (states.length && states.slice(at, (at += rec.funding.length)).every((s) => s.state === 'SPENT')) gone.add(rec.channel_id);
    due.push(...past.filter((rec) => !gone.has(rec.channel_id)), ...past.filter((rec) => gone.has(rec.channel_id)).slice(0, 1), ...open.filter((rec) => left(rec) <= 0 && !rec.signature));
    // The pre-close checks of all due channels in one go (instead of one mint request per close).
    const checked = new Set<string>();
    const check = async (recs: ReceiverChannelRecord[]) => {
      const toCheck = recs.filter((r) => !gone.has(r.channel_id) && r.status === 'open' && r.signature && !isRerandomized(r)).map((r) => r.channel_id);
      if (!toCheck.length) return;
      const res = await rcv.checkCommitments(o.wallet, toCheck.map((channelId) => ({ channelId }))).catch((e: Error) => {
        o.log(`error: checking ${toCheck.length} expiring channels at the mint: ${e.message}`);
        return new Map<string, string>();
      });
      for (const [id, r] of res) {
        if (r === 'blocked') noteBlocked(id);
        else checked.add(id); // clean, or spent (the close then recovers)
      }
    };
    await check(due);
    for (const [i, rec] of due.entries()) {
      if (rec.status === 'blocked') continue;
      if (restMs(o.mintUrl)) return;
      if ((closeAgain.get(rec.channel_id)?.next ?? 0) > Date.now()) continue;
      await closeChannel(rec.channel_id, 'expiring', undefined, checked.has(rec.channel_id), false, false, gone.has(rec.channel_id)).then(
        () => closeAgain.delete(rec.channel_id),
        async (e: Error) => {
          closeFailed(rec, e);
          // Its payer blocked it since the check: all of its other channels at the same time, perhaps.
          if (record(rec.channel_id)?.status === 'blocked') await check(due.slice(i + 1));
        },
      );
    }
    // And what payers asked to have closed when the mint did not take it: some at each look, until one fails again.
    const asked = live.filter((rec) => usage.get(rec.channel_id)?.payerAsked && !due.includes(rec));
    const from = uniform(0, Math.max(0, asked.length - 1));
    for (const rec of [...asked.slice(from), ...asked.slice(0, from)].sort((a, b) => refused(a) - refused(b)).slice(0, 5)) {
      if (restMs(o.mintUrl)) break;
      const e = await closeChannel(rec.channel_id, 'asked by the payer', undefined, undefined, true).then(() => void closeAgain.delete(rec.channel_id), (err: Error) => err);
      if (!e) continue;
      closeFailed(rec, e, ', as its payer asked');
      break;
    }
    // A watchtower fee token kept on a channel goes back before the channel's row does; one the mint could not take
    // back yet keeps its row (review round 3, finding 8: the row went with the token in it, unspent, held by nobody).
    await takeBackClosedTokens();
    for (const id of rcv.prune(undefined, (id) => !!usage.get(id)?.towerToken || leftWaits(usage.get(id)))) {
      usage.delete(id);
      table?.delete(id);
      closeAgain.delete(id);
    }
  }
  const timer = setInterval(work.job('closing expiring channels', closeExpiring), o.checkMs ?? 30_000);
  timer.unref();

  const isRerandomized = (r: ReceiverChannelRecord) => r.params.commitment_mode === 'rerandomized';

  /**
   * Check these ordinary channels' latest commitments at the mint, all in as
   * few requests as possible (checkCommitments: up to `maxProofs` outputs per
   * NUT-09 request), and act on the results: a blocked channel is flagged and
   * takes no more payments; one the mint has closed already (a watchtower) is
   * recovered. Never throws.
   */
  async function runChecks(ids: string[], what: string) {
    const due = ids.filter((id) => record(id)?.status === 'open');
    if (!due.length) return;
    let res: Map<string, string>;
    try {
      res = await rcv.checkCommitments(o.wallet, due.map((channelId) => ({ channelId })));
    } catch (e) {
      o.log(`error: ${what} of ${due.length} channel(s) at the mint: ${(e as Error).message} (retried by the periodic check)`);
      return;
    }
    for (const [id, r] of res) {
      if (r === 'blocked') noteBlocked(id);
      if (r === 'spent') await closeChannel(id, 'closed at the mint already').catch((e) => o.log(`error: closing ${id.slice(0, 8)}: ${(e as Error).message}`));
    }
  }

  /**
   * Check, at the mint, the commitment of every open ordinary channel paid
   * since its last check: a payer may have blocked its close since (see
   * docs/CHANNELS.md). All of them in as few restore requests as the mint
   * allows. Rerandomized channels need no check: their close cannot be
   * blocked this way.
   */
  async function checkOutputs() {
    const due = Object.values(rcv.state.channels).filter((r) => r.status === 'open' && r.signature && !isRerandomized(r) && (r.checked ?? -1) < r.balance);
    await runChecks(
      due.map((r) => r.channel_id),
      'checking',
    );
  }

  // ---- the first-payment check, run after the first item goes out (batched across channels)
  const firstPending = new Map<string, Promise<void>>();
  let firstBatch: { ids: string[]; done: Promise<void> } | undefined;
  function scheduleFirstCheck(id: string) {
    if (firstPending.has(id)) return;
    if (!firstBatch) {
      const batch: { ids: string[]; done: Promise<void> } = { ids: [], done: Promise.resolve() };
      batch.done = new Promise<void>((r) => setTimeout(r, FIRST_CHECK_GATHER_MS))
        .then(() => {
          firstBatch = undefined;
          return runChecks(batch.ids, 'first check');
        })
        // Never a rejection (stop() and a payment wait on it); a payment that finds its channel still unchecked checks it itself.
        .catch((e: Error) => o.log(`error: first check: ${e.message}`))
        .finally(() => {
          for (const i of batch.ids) firstPending.delete(i);
        });
      firstBatch = batch;
    }
    firstBatch.ids.push(id);
    firstPending.set(id, firstBatch.done);
  }
  const checkTimer = setInterval(work.job('checking channels at the mint', checkOutputs), o.checkOutputsMs ?? 60_000);
  checkTimer.unref();

  // ---- watchtower: hand it the close of each idle channel whose balance went up (or near its deadline)
  const tower = o.watchtower;
  const towerAcct = tower && towerAccount(tower.accountSk);
  const towerSkipped = new Set<string>();
  /**
   * Channels the tower would watch for a fee we had no float to pay: tried again at each later round. A service
   * whose income is channels has float only once their closes are swept, which is later (sweepDelaySec): a refusal
   * is not for good. Each round asks the tower first, without a token, and pays the fee it quotes then (it may have
   * changed); the record goes only once the tower has taken the channel (review item 12).
   */
  const towerUnpaid = new Set<string>();
  /**
   * Take back a fee token kept for channel `id` (Usage.towerToken) that will not be used: true once it is back or
   * the tower has it, false if the mint could not tell (kept for the next round). A tower without `takeBack` drops
   * it, as before there was one; with no tower configured now (a restart without one), it is kept, with its row.
   */
  async function takeBackTowerToken(id: string, u: Usage): Promise<boolean> {
    const t = u.towerToken;
    if (!t) return true;
    if (!tower) return false;
    if (tower.takeBack) {
      const now = Math.floor(Date.now() / 1000);
      const overdue = t.failedAt !== undefined && now - t.failedAt >= (tower.takeBackGiveUpSec ?? TAKE_BACK_GIVE_UP);
      if (t.nextAt !== undefined && now < t.nextAt && !overdue) return false; // (overdue: the last try, now)
      try {
        if ((await tower.takeBack(t.token)) === 'spent') towerTook(id);
      } catch (e) {
        const tries = (t.tries ?? 0) + 1;
        // Failing for long (the mint refuses it for good, say): given up, rather than asked about every round for ever.
        // Only on a try that failed: a process off for longer than that tries once more first (round 5).
        if (overdue) {
          o.log(`error: a watchtower fee of ${t.fee} ${o.unit} kept for channel ${id.slice(0, 8)} could not be taken back for ${Math.round((now - t.failedAt!) / 3600)} h (${tries} tries, the last now: ${(e as Error).message}): given up for lost`);
          delete u.towerToken;
          persist(id);
          return true;
        }
        const wait = Math.min(TAKE_BACK_RETRY_FIRST * 2 ** (tries - 1), TAKE_BACK_RETRY_MAX);
        Object.assign(t, { failedAt: t.failedAt ?? now, tries, nextAt: now + wait });
        persist(id);
        o.log(`error: taking back a watchtower fee of ${t.fee} ${o.unit} (channel ${id.slice(0, 8)}): ${(e as Error).message}; tried again in ${wait} s`);
        return false;
      }
    }
    delete u.towerToken;
    persist(id);
    return true;
  }
  /** Take back the fee tokens kept on channels that have closed: each tower round does it first, and the prune. */
  async function takeBackClosedTokens() {
    for (const rec of Object.values(rcv.state.channels)) {
      const u = usage.get(rec.channel_id);
      if (u?.towerToken && (rec.status !== 'open' || u.closed)) await takeBackTowerToken(rec.channel_id, u);
    }
  }
  /**
   * It took a fee and did not take the channel: no second fee for that channel, and none for another for an hour
   * (review 55, H2: it could else be paid again every round).
   */
  const towerPaid = new Set<string>();
  let towerHold = 0;
  function towerTook(id: string) {
    towerPaid.add(id);
    towerHold = Date.now() + 3_600_000;
    o.log(`error: the watchtower took its fee for channel ${id.slice(0, 8)} and not the channel: no fee is paid to it for an hour`);
  }
  /**
   * Does the tower watch channels at our mint, and is it to be told which that is? (One that lists no `mints` is of
   * before there could be several.) Asked once an hour.
   */
  let towerAt: { at: number; here: boolean; named: boolean } | undefined;
  async function towerTakes(): Promise<NonNullable<typeof towerAt>> {
    if (towerAt && Date.now() - towerAt.at < 3_600_000) return towerAt;
    const info = await jsonAtMost<{ mint?: unknown; mints?: unknown }>(await fetch(`${tower!.url.replace(/\/$/, '')}/tower/info`, { signal: AbortSignal.timeout(10_000) }));
    const ours = normalizeMint(o.mintUrl);
    const its = (Array.isArray(info.mints) ? info.mints : [info.mint]).filter((x): x is string => typeof x === 'string').map(normalizeMint);
    const here = !its.length || its.includes(ours);
    if (!here && towerAt?.here !== false) o.log(`watchtower: it does not watch channels at ${ours} (it works at ${its.join(', ')}): those there are closed by this program alone`);
    return (towerAt = { at: Date.now(), here, named: Array.isArray(info.mints) });
  }
  async function uploadToTower() {
    if (!tower) return;
    const now = Math.floor(Date.now() / 1000);
    const leadSec = tower.leadSec ?? 120;
    // First, at the mint: a round that ends at an unreachable tower must not leave them for ever (round 3, finding 8).
    await takeBackClosedTokens();
    for (const rec of Object.values(rcv.state.channels)) {
      const id = rec.channel_id;
      const u = usage.get(id);
      if (rec.status !== 'open' || !u || u.closed) towerUnpaid.delete(id);
      if (rec.status !== 'open' || !rec.signature || !u || u.closed || towerSkipped.has(id)) continue;
      if ((u.towerBalance ?? 0) >= rec.balance) continue;
      const closeBy = rec.params.expiry_timestamp - leadSec;
      if (closeBy <= now) continue;
      // Not while it is being paid (that would show the tower the viewer's pace), unless its deadline is near.
      // A full channel is not idle either: its payer has gone on to its next channel, perhaps in a viewing still
      // going on, so it too waits for its deadline (review R10). We hold a signature for its whole capacity, and
      // the payer settles it at the viewing's end: the tower adds nothing for it before then.
      // Uploaded at half its life instead, whenever it filled: the tower learns only "full by then", not the pace,
      // and the creator's 16 keys' worth is covered for the rest of it if this service dies (review C3).
      const full = rec.balance >= rec.params.capacity;
      const halfLife = rec.params.setup_timestamp + (rec.params.expiry_timestamp - rec.params.setup_timestamp) / 2;
      const idle = full ? now >= halfLife : Date.now() - u.lastPaid >= (tower.idleSec ?? 60) * 1000;
      if (!idle && closeBy - now > (tower.nearSec ?? 600)) continue;
      try {
        const { balance, swap } = rcv.closeSwapRequest(id);
        const at = await towerTakes();
        if (!at.here) return;
        const body = JSON.stringify(signTowerUpload(tower.accountSk, id, { balance, closeBy, swap, ...(at.named && { mint: normalizeMint(o.mintUrl) }) }));
        const post = (headers: Record<string, string> = {}) =>
          fetch(`${tower.url.replace(/\/$/, '')}/tower/${towerAcct}/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body, signal: AbortSignal.timeout(10_000) });
        let res = await post();
        if (res.status === 402) {
          const { fee } = await jsonAtMost<{ fee: number }>(res);
          // A token kept from a round whose upload got no answer: used if the fee is the same, else taken back first.
          if (u.towerToken && u.towerToken.fee !== fee && !(await takeBackTowerToken(id, u))) continue;
          const most = tower.maxFee ?? 50;
          if (!(Number.isSafeInteger(fee) && fee > 0 && fee <= most) || towerPaid.has(id) || Date.now() < towerHold) {
            if (!towerUnpaid.has(id)) o.log(`watchtower: its fee of ${fee} ${o.unit} is not paid (${fee > most ? `more than ${most}` : 'it took one and gave nothing'}); channel ${id.slice(0, 8)} is not watched`);
            towerUnpaid.add(id);
            continue;
          }
          const token = u.towerToken?.token ?? (await tower.payFee?.(fee).catch(() => undefined));
          if (!token) {
            if (!towerUnpaid.has(id)) o.log(`watchtower: no float to pay its ${fee} ${o.unit} fee; channel ${id.slice(0, 8)} is not watched until there is`);
            towerUnpaid.add(id);
            continue;
          }
          // Kept (in the channel's row) before it goes: if no answer comes, it is ours to use or take back later.
          u.towerToken = { fee, token };
          persist(id);
          res = await post({ 'X-Cashu': token });
          // Answered: taken, or refused. A refusal may have left it unspent (the tower could not receive it): taken back.
          if (res.ok) {
            delete u.towerToken;
            persist(id);
          } else await takeBackTowerToken(id, u);
        }
        if (!res.ok) {
          o.log(`error: watchtower refused channel ${id.slice(0, 8)}: ${res.status} ${(await said(res)).slice(0, 200)}`);
          if (res.status === 409) towerSkipped.add(id);
          continue;
        }
        towerUnpaid.delete(id);
        towerHold = 0;
        u.towerBalance = balance;
        persist(id);
      } catch (e) {
        o.log(`error: watchtower unreachable: ${(e as Error).message}`);
        return;
      }
    }
  }
  const towerTimer = tower ? setInterval(work.job('uploading to the watchtower', uploadToTower), tower.everyMs ?? 30_000) : undefined;
  towerTimer?.unref();

  const errorText = (e: unknown) => (e instanceof SpilmanError ? `${e.message} (${e.code})` : (e as Error).message);

  /** What comes with an opening, checked against the minimum; the payment's signature is checked with the channel. */
  async function firstPayment(start: OpeningPayment | undefined): Promise<{ content: string; need: number; payment: PaymentUpdate } | undefined> {
    if (!o.startCost) return undefined;
    if (start === undefined || start === null) {
      if (await o.startRequired?.()) throw new SpilmanError('bad_params', 'everything sold here has a minimum to start: a channel is opened with its first payment');
      return undefined;
    }
    const { content, index, payment } = start;
    const need = typeof content === 'string' && Number.isSafeInteger(index) ? await o.startCost(content, index) : undefined;
    if (need === undefined || typeof payment !== 'object' || payment === null || !/^[0-9a-f]{64}$/.test(String(payment.channel_id))) throw new SpilmanError('bad_params', 'malformed first payment, or of nothing that is sold here');
    if (!(payment.balance >= need)) throw new SpilmanError('bad_balance', `the first payment must be ${need} ${o.unit} at least`);
    return { content, need, payment: { channel_id: payment.channel_id, balance: payment.balance, signature: payment.signature } };
  }

  async function route(req: IncomingMessage, path: string, send: (s: number, b: string, h?: Record<string, string>) => void | Promise<void>): Promise<boolean> {
    const json = { 'Content-Type': 'application/json' };
    if (path === '/channel/info' && req.method === 'GET') {
      void newKeysets(o.wallet, 600_000); // (a mint changes its keysets now and then)
      // (Never cached: its `now` is the payer's setup time.)
      return await send(200, JSON.stringify(offer()), { ...json, 'Cache-Control': 'no-store' }), true;
    }
    if (path === '/channel/open' && req.method === 'POST') {
      let body: ChannelOpen & { start?: OpeningPayment };
      try {
        body = JSON.parse(await readBody(req)) as typeof body;
      } catch {
        return await send(400, JSON.stringify({ error: 'malformed request' }), json), true;
      }
      try {
        const first = await firstPayment(body?.start);
        const before = usage.size;
        // (Its usage first: the row of the channel is written once, with its minimum in it.)
        const mine = first && !usage.has(first.payment.channel_id) ? first.payment.channel_id : undefined;
        if (first && mine !== undefined) usage.set(mine, { ...newUsage(), coded: true, ...(first.need && { floor: first.need, started: [first.content] }) });
        let rec: ReceiverChannelRecord;
        try {
          rec = rcv.openChannel(body, undefined, first?.payment);
        } catch (e) {
          if (mine !== undefined && !record(mine)) usage.delete(mine);
          throw e;
        }
        // (With an opt-in limit on what is not checked at the mint: checked before the payer hears that it is open.)
        if (rec.signature && rcv.needsCheck(rec.channel_id, rec.balance) && (await rcv.checkCommitment(rec.channel_id, o.wallet)) === 'blocked') {
          noteBlocked(rec.channel_id);
          throw new SpilmanError('channel_blocked', BLOCKED);
        }
        // (New, not asked for again: its row has just been written.)
        if (usage.size > before) {
          o.stats.channelsOpened++;
          o.log(`opened channel ${rec.channel_id.slice(0, 8)}: up to ${rec.params.capacity} ${o.unit} until ${new Date(rec.params.expiry_timestamp * 1000).toISOString().slice(11, 19)}, checked offline`);
        }
        return await send(200, JSON.stringify({ channel_id: rec.channel_id }), json), true;
      } catch (e) {
        o.stats.rejected++;
        const status = e instanceof SpilmanError && e.code !== 'full' ? (e.code === 'replay' ? 409 : 400) : 503;
        return await send(status, JSON.stringify({ error: errorText(e), ...(e instanceof ChannelsFull && { full: true, cancel: e.cancel }) }), json), true;
      }
    }
    const m = /^\/channel\/([0-9a-f]{64})(\/close)?$/.exec(path);
    if (!m) return false;
    const id = m[1]!;
    const rec = record(id);
    const u = usage.get(id);
    const isClose = !!m[2] && req.method === 'POST';
    /** A close request's answer, whatever it says, padded to one size (CLOSE_ANSWER_BYTES). */
    const answerClose = (status: number, body: unknown) => send(status, padCloseAnswer(JSON.stringify(body)), json);
    if (!rec || !u) return await (isClose ? answerClose(404, { error: 'unknown channel' }) : send(404, JSON.stringify({ error: 'unknown channel' }), json)), true;
    if (!m[2] && req.method === 'GET') {
      const status: ChannelStatus = { balance: rec.balance, consumed: u.consumed, capacity: rec.params.capacity, expiry: rec.params.expiry_timestamp, closed: u.closed ?? null };
      return await send(200, JSON.stringify(status), json), true;
    }
    if (m[2] && req.method === 'POST') {
      // Only the payer may ask for an early close (it gets its change back now).
      let body: Partial<CloseRequest> = {};
      try {
        body = JSON.parse(await readBody(req)) as CloseRequest;
      } catch {
        /* fall through */
      }
      if (typeof body.sig !== 'string' || !verifyCloseRequest(id, body.sig, rec.params.sender_pubkey))
        return await answerClose(401, { error: 'close must be signed by the payer' }), true;
      if (!u.closed) {
        // Kept: the mint may not take the close now (it limits us, say), and this asks for less than was signed.
        const f = body.final;
        u.payerAsked = true;
        u.final = f?.channel_id === id && rec.status === 'open' && rcv.checkCooperative(f) ? { channel_id: id, balance: f.balance, signature: f.signature } : undefined;
        persist(id);
      }
      // A final balance above the latest one: the payer gives us the rest of the channel
      // (a viewing cut short, docs/CHANNELS.md "Leftover channels"). Taken as a payment, then closed at it.
      const f = body.final;
      if (f && f.channel_id === id && rec.status === 'open' && !u.closed && Number.isSafeInteger(f.balance) && f.balance > rec.balance && f.balance <= rec.params.capacity) {
        try {
          await rcv.receivePaymentChecked(f, o.wallet);
          o.stats.channelSignatures++;
          o.log(`channel ${id.slice(0, 8)}: the payer gave the rest (${f.balance} ${o.unit} in all, ${u.consumed} used)`);
        } catch (e) {
          o.stats.rejected++;
          return await answerClose(400, { error: errorText(e) }), true;
        }
      }
      try {
        const closed = await closeChannel(id, 'asked by the payer', body.final, undefined, true);
        if (f?.channel_id === id && f.balance === rec.params.capacity) takeLeft(id, body.key);
        return await answerClose(200, closed), true;
      } catch (e) {
        return await answerClose(503, { error: `cannot close yet: ${(e as Error).message}` }), true;
      }
    }
    return false;
  }

  const BLOCKED = 'channel blocked: the mint already signed an output of its close';

  /**
   * Pay for one item (a key, a segment) from a channel. Resolves to an error
   * message, a sale (paid and recorded), or an exact retry of the latest
   * sale (served again, not sold again: see PayResult). Offline, except when a
   * payment would take the balance past `maxUnverifiedIncrease` beyond the
   * last check (opt-in): then one read-only restore call first.
   *
   * An ordinary channel's first payment is checked at the mint AFTER its item
   * goes out, batched with other new channels' (no mint round trip on a
   * viewer's first frame). Until that check is back, further payments on the
   * channel wait for it, so a channel blocked from the start gets one item.
   *
   * `start`: what the item belongs to, if starting that has a minimum: until it
   * is started on this channel, the payment must cover `need`, which stays ours.
   */
  async function pay(header: string, path: string, item: string, price: number, start?: { content: string; need: number }): Promise<PayResult> {
    const p = parsePaymentHeader(header);
    const pending = p && firstPending.get(p.channel_id);
    if (pending) await pending;
    const rec = p && record(p.channel_id);
    if (p && rec?.status === 'open' && p.balance > rec.balance && rcv.needsCheck(p.channel_id, p.balance)) {
      let signed = false;
      try {
        rcv.checkPayment(p); // only a payment the payer signed may cost us a mint call
        signed = true;
      } catch {
        /* payNow says why */
      }
      if (signed) {
        const r = await rcv.checkCommitment(p.channel_id, o.wallet, p.balance).catch((e: Error) => e);
        if (r instanceof Error) {
          o.log(`error: cannot check channel ${p.channel_id.slice(0, 8)} at the mint: ${r.message}`);
          return { error: 'cannot check this channel at the mint right now' };
        }
        if (r === 'blocked') {
          noteBlocked(p.channel_id);
          o.stats.rejected++;
          return { error: BLOCKED };
        }
        if (r === 'spent') {
          void closeChannel(p.channel_id, 'closed at the mint already').catch(() => undefined);
          return { error: 'channel closed' };
        }
      }
    }
    const out = payNow(header, path, item, price, start);
    if (out.error !== undefined || out.retry) return out;
    const paid = p && record(p.channel_id);
    if (paid && paid.status === 'open' && paid.checked === undefined && !isRerandomized(paid)) scheduleFirstCheck(paid.channel_id);
    if (p && paid && o.closeAbove !== undefined && paid.balance >= o.closeAbove && usage.get(p.channel_id)!.consumed >= Math.min(paid.balance, usage.get(p.channel_id)!.floor ?? 0) && (o.capRerandomized || paid.params.commitment_mode !== 'rerandomized'))
      void closeChannel(p.channel_id, `balance reached ${o.closeAbove} ${o.unit}`).catch((e) => o.log(`error: closing ${p.channel_id.slice(0, 8)}: ${(e as Error).message}`));
    return out;
  }

  /** The code only the payer and we can compute, binding a request (its path) to the balance it is paid from. */
  const codeFor = (channelId: string, path: string, balance: number) => requestCode(rcv.channelFor(channelId).channelSecret, channelId, path, balance);

  function payNow(header: string, path: string, item: string, price: number, start?: { content: string; need: number }): PayResult {
    const p = parsePaymentHeader(header);
    if (!p) return { error: 'malformed X-PPK-Channel header' };
    const rec = record(p.channel_id);
    const u = usage.get(p.channel_id);
    if (!rec || !u) return { error: 'unknown channel (open it first)' };
    if (rec.status === 'blocked') return { error: BLOCKED };
    if (rec.status !== 'open' || u.closed) return { error: 'channel closed' };
    // A lost response, retried: the latest payment repeated exactly (its
    // balance and signature, and its request code when it had one or paid
    // from credit) gets the same item again, free, and is reported as a
    // retry, not a sale. Anything else that does not cover a new purchase is
    // refused below: a header nobody signed, an older balance, or the latest
    // signature without the code it needs (a watchtower is given that
    // signature with the close; it cannot compute the code). Any payment
    // that covers a new purchase is charged, even for an item sold before,
    // so a site cannot pay once for many viewers this way.
    const sold = u.bought.get(item);
    if (sold && Date.now() - sold < RETRY_MS && p.balance < u.consumed + price && p.balance === rec.balance && p.signature === rec.signature) {
      const codeOk = p.code !== undefined && p.code === codeFor(p.channel_id, path, p.balance);
      if (codeOk || (u.coded === false && p.code === undefined)) return { retry: true };
    }
    // A close of this channel has begun (its balance is fixed, then checked at the mint): nothing is sold on it that
    // the close does not pay for, or the key would go out unpaid (review R1). What it pays for still goes out: an
    // item paid from credit the close counts (a prepaying viewer's last key, as it leaves: review C4). A payment
    // repeated after a lost answer still gets its item, above.
    if (closing.has(p.channel_id)) {
      const at = closeAt.get(p.channel_id);
      if (at === undefined || p.balance > rec.balance || u.consumed + price > at) return { error: 'channel closed' };
    }
    if (p.balance > rec.params.capacity) return { error: 'balance above capacity' };
    const starts = !!start?.need && !u.started?.includes(start.content);
    const cover = u.consumed + (starts ? Math.max(price, start.need) : price);
    if (p.balance < cover) return { error: `balance must cover ${cover} ${o.unit}` };
    const newBalance = p.balance > rec.balance;
    if (!newBalance) {
      // Paid from credit the payer signed earlier ("signing ahead"): the
      // request must carry the code only the payer and we can compute.
      if (p.balance !== rec.balance || p.signature !== rec.signature) return { error: 'stale balance' };
      if (!p.code || p.code !== codeFor(p.channel_id, path, p.balance)) return { error: 'missing or wrong request code' };
    }
    const before = { consumed: u.consumed, sales: u.sales, lastPaid: u.lastPaid, coded: u.coded, floor: u.floor, started: u.started };
    if (starts) (u.floor = Math.max(u.floor ?? 0, cover)), (u.started = [...(u.started ?? []), start.content]);
    u.consumed += price;
    u.bought.set(item, Date.now());
    u.sales++;
    u.lastPaid = Date.now();
    // What a retry at this balance must carry (see Usage.coded).
    if (newBalance) u.coded = (p.code !== undefined && p.code === codeFor(p.channel_id, path, p.balance)) || p.balance > u.consumed;
    else u.coded = true;
    try {
      // On disk (balance, signature and what was sold, in one row) before the item goes out.
      if (newBalance) rcv.receivePayment(p);
      else persist(p.channel_id);
    } catch (e) {
      Object.assign(u, before);
      if (sold === undefined) u.bought.delete(item);
      else u.bought.set(item, sold);
      if (e instanceof SpilmanError) {
        o.stats.rejected++;
        return { error: e.code === 'bad_signature' ? 'bad channel signature' : errorText(e) };
      }
      o.log(`error: could not store a payment, refusing it: ${(e as Error).message}`);
      return { error: 'cannot record payments right now' };
    }
    if (newBalance) o.stats.channelSignatures++;
    o.stats.channelPayments++;
    return { retry: false };
  }

  /**
   * Close idle channels, largest first, until `enough()` (to raise cash, e.g. for a commission payout). Only full
   * ones: every item of their capacity sold, so the close takes nothing of the payer's and leaves it no change
   * (audit S6, review R6). One holding credit signed ahead and not used, or simply not full, waits for its payer's
   * close, a give-away, or the expiry margin: closing it under a paused viewer would keep that credit, or strand
   * its change until the viewing's end.
   */
  async function closeIdle(enough: () => boolean, idleMs: number) {
    const idle = unclosed()
      .filter((r) => {
        const u = usage.get(r.channel_id);
        return r.status === 'open' && r.balance > 0 && !!u && u.consumed >= r.params.capacity && Date.now() - u.lastPaid >= idleMs;
      })
      .sort((a, b) => b.balance - a.balance);
    for (const r of idle) {
      if (enough()) break;
      // Swept at once: the cash is wanted now. A full channel's close shows the mint nothing its funding did not
      // (all of it is ours), so its sweep tells it nothing more either.
      await closeChannel(r.channel_id, 'idle, to raise cash', undefined, undefined, false, true).catch((e) => o.log(`error: closing ${r.channel_id.slice(0, 8)}: ${(e as Error).message}`));
    }
  }

  return {
    offer,
    route,
    pay,
    closeExpiring,
    closeIdle,
    /**
     * Close every open channel now, and sweep at once: these closes, and those whose sweep was waiting (e.g. when
     * shutting down a service for good). Still one sweep at a time, each in its own swap.
     */
    closeAll: async () => {
      for (const r of unclosed()) await closeChannel(r.channel_id, 'closing everything', undefined, undefined, false, true).catch(() => undefined);
      for (const [id, u] of [...usage]) {
        if (leftWaits(u)) {
          clearTimeout(leftTimers.get(id));
          leftTimers.delete(id);
          await sweepLeft(id).catch(() => undefined);
        }
        if (!u.pending) continue;
        clearTimeout(sweepTimers.get(id));
        sweepTimers.delete(id);
        await sweepPending(id).catch(() => 0);
      }
    },
    /** Closed channels whose outputs wait to be swept (sweepDelaySec): when, and how much. */
    pendingSweeps: () =>
      [...usage].filter(([, u]) => u.pending).map(([channelId, u]) => ({ channelId, due: u.pending!.due, amount: sumOf(u.pending!.proofs) })),
    /** Check every open channel paid since its last check at the mint now (also run every `checkOutputsMs`). */
    checkOutputs,
    /** Hand the watchtower the latest closes now (also run every `watchtower.everyMs`). */
    uploadToTower,
    /**
     * Stop the timers, and wait for what is in flight: closes (a payer's,
     * one the expiry timer or a check started), first-payment checks, and
     * the timers' jobs. The service then closes its db.
     */
    stop: async () => {
      work.stop();
      clearInterval(timer);
      clearInterval(checkTimer);
      if (towerTimer) clearInterval(towerTimer);
      for (const t of sweepTimers.values()) clearTimeout(t); // kept in the db: swept after the restart
      sweepTimers.clear();
      for (const t of leftTimers.values()) clearTimeout(t);
      leftTimers.clear();
      for (;;) {
        await work.drain();
        await sweeping;
        const waiting = [...closing.values(), ...firstPending.values(), ...(firstBatch ? [firstBatch.done] : [])];
        if (!waiting.length) break;
        await Promise.allSettled(waiting);
      }
    },
  };
}
