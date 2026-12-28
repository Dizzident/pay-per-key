/**
 * Charlie, the receiver: verifies a new channel and every payment offline
 * ("Charlie's verification"), keeps the replay-protection state the draft
 * requires, closes, and sweeps.
 *
 * Checking a channel or a payment is synchronous, and so is the `persist`
 * hook: a service can write the changed record to durable storage before it
 * hands out what was paid for, with no await in between.
 *
 * The draft's ordinary mode has one weakness this module can only detect,
 * not prevent: every commitment output is deterministic, and a mint signs a
 * blinded message only once, so Alice can have the mint sign one of the
 * outputs of a commitment (one of her own, with her own money, and sweep it
 * back) before Charlie closes. The mint then refuses Charlie's close
 * ("outputs already signed") and Alice takes the whole funding back after
 * expiry. With `policy.outputCheck`, Charlie asks the mint (NUT-09 restore,
 * read-only) whether any output of a commitment is already signed: before
 * the first payment, whenever the balance accepted since the last check
 * would pass `maxUnverifiedIncrease`, on demand (checkCommitment), and
 * before closing. A channel found blocked is marked `blocked` and takes no
 * more payments. See docs/CHANNELS.md for what this does and does not bound.
 *
 * The draft's rerandomized mode (NUT-03 PR #463 mints) removes the weakness:
 * the close swap is `rerandomize: true`, so the mint signs `B + t(R)G` for a
 * fresh `R` and an output signed in advance no longer stops it. Rerandomized
 * channels are accepted only on keysets whose mint advertises it
 * (`TrustedKeyset.rerandomize`); `policy.requireRerandomized` refuses
 * ordinary ones; the output check applies to ordinary channels only.
 */
import { keysetRefused } from '../keysets.ts';
import { Keyset, OutputData, type Proof, type Wallet } from '@cashu/cashu-ts';
import { AmountRules, DEFAULT_MAX_PROOFS, keysetAmounts } from './amounts.ts';
import { SpilmanChannel, blindSigToJSON, checkFundingSpend, checkFundingState, expectSignatures, proofFromJSON, proofToJSON, proofY, type ProofJSON } from './channel.ts';
import { pubkeyOf } from './derive.ts';
import { SpilmanError, deriveChannelSecret, normalizeMint, parseChannelParams, type ChannelParams } from './params.ts';
import { parseRandomness } from './rerandomize.ts';
import type { ChannelOpen, CloseNotice, PaymentUpdate } from './sender.ts';
import { discoverOutputs, restoreOwnOutputs, signedOutputPoints, swapSaved, sweepCommitmentProofs, sweepOutputsFor, type TrustedKeyset } from './settle.ts';

export interface ReceiverPolicy {
  /** Mint keysets Charlie trusts (public keys included): the only ones a channel may be funded from. */
  keysets: TrustedKeyset[];
  /** A new channel's expiry must be at least this far in the future. */
  minLifetimeSec: number;
  /** ... and at most this far (optional). */
  maxLifetimeSec?: number;
  /** Payments are refused within this many seconds of expiry: Charlie must close before Alice can refund. */
  closeMarginSec: number;
  maxCapacity?: number;
  /**
   * Most proofs any swap of the channel may need: its funding inputs, the
   * commitment outputs at any balance, a sweep's inputs. Default
   * DEFAULT_MAX_PROOFS; set it below the mint's `max_array_length`.
   */
  maxProofs?: number;
  /**
   * The one `maximum_amount_for_one_output` taken: what the offer says. Unset, the sender chooses it, and with a small
   * one a channel of a few hundred sat is as many proofs, each of them milliseconds of work here, before any is real.
   */
  maximumAmountForOneOutput?: number;
  /** `funding_token_amount` may be at most this many times the minimum for the capacity (default 2). */
  maxFundingFactor?: number;
  /**
   * Refuse ordinary channels (`mode_required`): accept only rerandomized ones,
   * whose close the sender cannot block. Default false (both modes; a
   * rerandomized channel still needs a mint that advertises it).
   */
  requireRerandomized?: boolean;
  /** Is there time to close one more channel that ends then? (Asked for new ones only; not said: always.) */
  hasRoom?: (expiry: number) => boolean;
  /**
   * Detect a sender blocking the close of an ORDINARY channel (see the module
   * comment). Without it, everything is checked offline, as in the draft.
   * Rerandomized channels are never checked: an output signed in advance
   * cannot block their close, and the points the close will use are unknown
   * until the mint picks R.
   */
  outputCheck?: {
    /** Balance that may be accepted beyond the last clean check before a payment needs a new one (default: unlimited). */
    maxUnverifiedIncrease?: number;
    /**
     * Do not require a check before a channel's first payment: count from 0
     * instead (so only `maxUnverifiedIncrease` can require one). The caller
     * checks the channel right after accepting it (checkCommitments), so a
     * channel blocked from the start loses about one payment's worth.
     */
    deferFirst?: boolean;
  };
}

/** No room for another channel. `cancel`: our signature on its closing at 0, with which its payer has the funding back at once. */
export class ChannelsFull extends SpilmanError {
  constructor(message: string, readonly cancel: string) {
    super('full', message);
  }
}

/**
 * Charlie's record of one channel. Keep every record until its
 * `params.expiry_timestamp` has passed, closed ones included: they are what
 * stops Alice from reusing a closed channel or decreasing a balance.
 */
export interface ReceiverChannelRecord {
  channel_id: string;
  params: ChannelParams;
  /** Funding proofs in canonical (swap input) order. */
  funding: ProofJSON[];
  /** Highest balance Alice has signed, and her signature on it (null before the first payment). */
  balance: number;
  signature: string | null;
  /**
   * `closing`: the close swap was (or may have been) sent to the mint.
   * `closed`: settled (by us, a watchtower, or recovered), or given up without a mint call (see abandon()).
   * `blocked`: some output of the commitment was already signed: the mint would refuse the close.
   */
  status: 'open' | 'closing' | 'closed' | 'blocked';
  /**
   * The close swap, recorded before it is sent: its balance, Alice's
   * signature for it, and the output keyset; for a rerandomized channel, the
   * mint's `rerandomization_r` once known.
   */
  close?: { balance: number; signature?: string; keyset_id: string; randomness?: string };
  /** Highest balance whose commitment outputs the mint had not signed when last checked. */
  checked?: number;
  blocked?: { at: number; balance: number; signed: number };
  /** Sweep outputs (serialized OutputData, as JSON), persisted before the sweep swap. */
  sweep_outputs?: string[];
  /** Our commitment proofs are in our wallet (or there were none): the record may go once expired. */
  swept?: boolean;
  /** There was no room for it when it came (ChannelsFull): closed from the start, and its payer has our signature to take everything back. */
  turnedAway?: true;
}

/** Everything Charlie must persist (plain JSON). */
export interface ReceiverState {
  channels: Record<string, ReceiverChannelRecord>;
}

export interface ReceiverOptions {
  /**
   * Called synchronously with each record that changed, before the call that
   * changed it returns (and before a close swap is sent). If it throws, the
   * change is rolled back and the error propagates.
   */
  persist?: (record: ReceiverChannelRecord) => void;
}

export interface PaymentAccepted {
  channel_id: string;
  balance: number;
  /** How much this update added (0 for a re-sent update). */
  increase: number;
}

/** A complete /v1/swap request (JSON); `rerandomize` for the close of a rerandomized channel (NUT-03 PR #463). */
export interface SwapRequestJSON {
  inputs: (ProofJSON & { witness?: string })[];
  outputs: { amount: number; id: string; B_: string }[];
  rerandomize?: true;
}

/** What a check of a commitment's outputs found. */
export type CommitmentCheck = 'clean' | 'blocked' | 'spent';

export class SpilmanReceiver {
  readonly pubkey: string;
  private readonly channels = new Map<string, SpilmanChannel>();

  constructor(
    private readonly secretKey: string,
    readonly policy: ReceiverPolicy,
    private readonly s: ReceiverState = { channels: {} },
    private readonly opts: ReceiverOptions = {},
  ) {
    this.pubkey = pubkeyOf(secretKey);
    for (const k of policy.keysets) this.checkKeyset(k);
  }

  private checkKeyset(k: TrustedKeyset) {
    const ok = Keyset.verifyKeysetId({ id: k.id, unit: k.unit, keys: k.keys, input_fee_ppk: k.input_fee_ppk, final_expiry: k.final_expiry });
    if (!ok) throw new SpilmanError('bad_keyset', `trusted keyset ${k.id}: keys do not match the id`);
  }

  /** Trust one more keyset (e.g. after the mint rotates). Channels already open keep theirs. */
  trustKeyset(k: TrustedKeyset) {
    this.checkKeyset(k);
    if (!this.policy.keysets.some((x) => x.id === k.id && normalizeMint(x.mint) === normalizeMint(k.mint))) this.policy.keysets.push(k);
  }

  /** The live state object (plain JSON). */
  get state(): ReceiverState {
    return this.s;
  }

  /** Apply `change` to a record and persist it; undo the change if persisting fails. */
  private update(rec: ReceiverChannelRecord, change: () => void) {
    const before = structuredClone(rec);
    change();
    try {
      this.opts.persist?.(rec);
    } catch (e) {
      for (const k of Object.keys(rec)) if (!(k in before)) delete (rec as unknown as Record<string, unknown>)[k];
      Object.assign(rec, before);
      throw e;
    }
  }

  private findKeyset(p: ChannelParams): TrustedKeyset | undefined {
    return this.policy.keysets.find((k) => normalizeMint(k.mint) === normalizeMint(p.mint) && k.id === p.keyset_id);
  }

  /** The keyset of a new channel: trusted, for its unit, active, with the fee the parameters state. */
  private trustedKeyset(p: ChannelParams): TrustedKeyset {
    const k = this.findKeyset(p);
    if (!k) throw new SpilmanError('untrusted_keyset', 'mint or keyset not trusted');
    if (k.unit !== p.unit) throw new SpilmanError('untrusted_keyset', 'keyset is for another unit');
    if (k.active === false) throw new SpilmanError('untrusted_keyset', 'keyset is not active');
    if (k.input_fee_ppk !== p.input_fee_ppk) throw new SpilmanError('bad_params', 'input_fee_ppk is not the keyset fee');
    return k;
  }

  /** The deterministic view of a channel we track (its keyset need no longer be active). */
  channelFor(channelId: string): SpilmanChannel {
    const rec = this.record(channelId);
    let ch = this.channels.get(channelId);
    if (!ch) {
      const k = this.findKeyset(rec.params);
      if (!k) throw new SpilmanError('untrusted_keyset', `keyset ${rec.params.keyset_id} of channel ${channelId} is not known`);
      ch = new SpilmanChannel(rec.params, deriveChannelSecret(this.secretKey, rec.params.sender_pubkey), k);
      this.channels.set(channelId, ch);
    }
    return ch;
  }

  private record(channelId: string): ReceiverChannelRecord {
    const rec = this.s.channels[channelId];
    if (!rec) throw new SpilmanError('unknown_channel', 'unknown channel');
    return rec;
  }

  /**
   * Verify a new channel offline and start tracking it (balance 0). The
   * cheap checks come first, before any elliptic-curve work or anything sized
   * by the sender's numbers: acceptable parameters (our key, a trusted and
   * active keyset for the unit that outlives the channel, expiry, capacity),
   * proof counts every swap of the channel can fit in a mint request, a
   * funding amount within `maxFundingFactor` of the minimum that covers the
   * capacity, and the number of funding proofs. Then, in the draft's order,
   * the channel_id and the funding token: exactly the deterministic outputs
   * (amounts, secrets with the right blinded keys, locktime and refund) in
   * the channel keyset, each with a canonical C and a valid DLEQ. A
   * channel_id already closed is refused (replay); one already open is
   * returned as is if the funding is the same. `first`: a first payment that
   * comes with it, recorded in the same write; one that is no good refuses
   * the channel.
   */
  openChannel(open: ChannelOpen, now = Math.floor(Date.now() / 1000), first?: PaymentUpdate): ReceiverChannelRecord {
    if (typeof open !== 'object' || open === null) throw new SpilmanError('bad_params', 'malformed channel open');
    const p = parseChannelParams(open.params);
    if (p.receiver_pubkey !== this.pubkey) throw new SpilmanError('not_for_us', 'channel is for another receiver');
    const keyset = this.trustedKeyset(p);
    const pol = this.policy;
    if (pol.maximumAmountForOneOutput !== undefined && p.maximum_amount_for_one_output !== pol.maximumAmountForOneOutput)
      throw new SpilmanError('bad_params', `maximum_amount_for_one_output must be ${pol.maximumAmountForOneOutput}, as offered`);
    if (p.commitment_mode === 'rerandomized' && !keyset.rerandomize)
      throw new SpilmanError('unsupported_mode', 'rerandomized channel on a mint that does not advertise rerandomized swaps (NUT-03 nuts["3"].rerandomize)');
    if (p.commitment_mode !== 'rerandomized' && pol.requireRerandomized) throw new SpilmanError('mode_required', 'only rerandomized channels are accepted');
    if (p.expiry_timestamp < now + pol.minLifetimeSec) throw new SpilmanError('bad_expiry', 'expiry too soon');
    if (pol.maxLifetimeSec !== undefined && p.expiry_timestamp > now + pol.maxLifetimeSec) throw new SpilmanError('bad_expiry', 'expiry too far away');
    if (p.setup_timestamp >= p.expiry_timestamp) throw new SpilmanError('bad_expiry', 'setup_timestamp is not before expiry_timestamp');
    if (keyset.final_expiry !== undefined && keyset.final_expiry <= p.expiry_timestamp) throw new SpilmanError('bad_expiry', 'the keyset expires before the channel');
    if (p.capacity < 1 || (pol.maxCapacity !== undefined && p.capacity > pol.maxCapacity)) throw new SpilmanError('bad_capacity', 'capacity out of range');
    if (!Array.isArray(open.funding)) throw new SpilmanError('bad_funding', 'funding must be a list of proofs');

    // ---- sizes, by arithmetic only
    const most = pol.maxProofs ?? DEFAULT_MAX_PROOFS;
    const F = p.funding_token_amount;
    if (p.maximum_amount_for_one_output !== 0 && F / p.maximum_amount_for_one_output > most)
      throw new SpilmanError('too_many_proofs', `maximum_amount_for_one_output ${p.maximum_amount_for_one_output} is too small: the funding alone would take more than ${most} proofs`);
    const rules = new AmountRules(keysetAmounts(keyset.keys), p.maximum_amount_for_one_output, p.input_fee_ppk);
    const nFunding = rules.countFor(F);
    if (nFunding === undefined) throw new SpilmanError('bad_params', 'funding_token_amount cannot be made from the keyset');
    if (nFunding > most) throw new SpilmanError('too_many_proofs', `the funding would take ${nFunding} proofs (at most ${most})`);
    const worst = rules.countBound(F - rules.feeForInputs(nFunding)) + rules.countBound(0);
    if (worst > most) throw new SpilmanError('too_many_proofs', `a commitment could take up to ${worst} outputs (at most ${most})`);
    if (!rules.fundingCovers(F, p.capacity)) throw new SpilmanError('bad_params', 'funding_token_amount does not cover the capacity after both swaps');
    const minimum = rules.minimumFundingAmount(p.capacity);
    if (F > minimum * (pol.maxFundingFactor ?? 2)) throw new SpilmanError('bad_params', `funding_token_amount ${F} is far above the ${minimum} the capacity needs`);
    if (open.funding.length !== nFunding) throw new SpilmanError('bad_funding', `expected ${nFunding} funding proofs, got ${open.funding.length}`);

    // ---- the channel itself
    const ch = new SpilmanChannel(p, deriveChannelSecret(this.secretKey, p.sender_pubkey), keyset);
    const existing = this.s.channels[ch.channelId];
    // No room for it, though its funding is locked by now: our signature on giving all of it back. The channel is on record
    // as closed before that signature goes out, for as long as it lasts: whoever has it can pay us nothing on this channel.
    const allBack = (funding: ProofJSON[]) => {
      const cancel = ch.signDigest(ch.commitmentDigest(funding.map(proofFromJSON), 0), ch.stage1SecretKey('receiver', this.secretKey));
      return new ChannelsFull('no time to close another channel before it ends: pay one by one', cancel);
    };
    if (first && first.channel_id !== ch.channelId) throw new SpilmanError('bad_params', 'the first payment is for another channel');
    if (existing?.turnedAway) throw allBack(existing.funding);
    if (existing && existing.status !== 'open') throw new SpilmanError('replay', 'channel already closed');
    if (existing) {
      // Asked again (the answer was lost, say): its funding was checked when it was opened, and is only compared.
      const given = new Map(open.funding.map((f) => [f?.secret, f?.C]));
      if (existing.funding.some((f) => given.get(f.secret) !== f.C)) throw new SpilmanError('replay', 'channel already open with other funding');
      return existing;
    }
    if (ch.stage1.refund === ch.stage1.sender) throw new SpilmanError('bad_funding', 'refund key equals data key');
    const funding = ch.verifyFunding(open.funding, keyset).map(proofToJSON);

    if (first) {
      if (!Number.isSafeInteger(first.balance) || first.balance < 1 || first.balance > p.capacity) throw new SpilmanError('bad_balance', `balance must be 1..${p.capacity}`);
      if (typeof first.signature !== 'string' || !ch.verifySenderSignature(funding, first.balance, first.signature)) throw new SpilmanError('bad_signature', 'signature does not verify');
    }

    const full = !!pol.hasRoom && !pol.hasRoom(p.expiry_timestamp);
    const rec: ReceiverChannelRecord = { channel_id: ch.channelId, params: p, funding, balance: full ? 0 : (first?.balance ?? 0), signature: full ? null : (first?.signature ?? null), status: 'open', ...(full && { status: 'closed', swept: true, turnedAway: true }) };
    this.opts.persist?.(rec);
    this.s.channels[ch.channelId] = rec;
    this.channels.set(ch.channelId, ch);
    if (full) throw allBack(funding);
    return rec;
  }

  /**
   * Check a payment without recording it: known open channel, not too close
   * to expiry, a balance in 1..capacity no lower than the last one, and
   * Alice's SIG_ALL signature on the deterministic commitment at that balance.
   */
  checkPayment(u: PaymentUpdate, now = Math.floor(Date.now() / 1000)): ReceiverChannelRecord {
    const rec = this.record(u.channel_id);
    if (rec.status === 'blocked') throw new SpilmanError('channel_blocked', 'channel blocked: the mint already signed an output of its close, so it cannot be closed');
    if (rec.status !== 'open') throw new SpilmanError('channel_closed', 'channel closed');
    if (now >= rec.params.expiry_timestamp - this.policy.closeMarginSec) throw new SpilmanError('channel_expiring', 'channel too close to expiry');
    if (!Number.isSafeInteger(u.balance) || u.balance < 1 || u.balance > rec.params.capacity)
      throw new SpilmanError('bad_balance', `balance must be 1..${rec.params.capacity}`);
    if (u.balance < rec.balance) throw new SpilmanError('balance_decreased', `balance ${u.balance} is below ${rec.balance}`);
    if (typeof u.signature !== 'string' || !this.channelFor(rec.channel_id).verifySenderSignature(rec.funding, u.balance, u.signature))
      throw new SpilmanError('bad_signature', 'signature does not verify');
    return rec;
  }

  /**
   * Must the commitment at `balance` be checked at the mint (checkCommitment)
   * before a payment to it is accepted? Only with `policy.outputCheck`, and
   * only for an ordinary channel: for the first payment, and when the
   * increase since the last clean check would pass `maxUnverifiedIncrease`.
   */
  needsCheck(channelId: string, balance: number): boolean {
    const oc = this.policy.outputCheck;
    if (!oc) return false;
    const rec = this.record(channelId);
    if (rec.params.commitment_mode === 'rerandomized') return false;
    const base = rec.checked ?? (oc.deferFirst ? 0 : undefined);
    if (base === undefined) return true;
    if (base >= balance) return false;
    return balance - base > (oc.maxUnverifiedIncrease ?? Infinity);
  }

  /**
   * Ask the mint (NUT-09 restore: read-only) whether it has signed any
   * output of the commitment at `balance` (default: the latest). `clean`:
   * none, recorded as checked. `spent`: some are, and the funding is spent:
   * someone closed the channel (we did and lost the answer, or a watchtower
   * did); recover with recoverClose(). `blocked`: some are and the funding is
   * not spent: nobody can close at this balance. A channel that is open, or
   * whose close was refused, is then marked blocked and takes no more
   * payments. A rerandomized channel cannot
   * be blocked this way: only the funding state is checked (`spent` or
   * `clean`).
   */
  async checkCommitment(channelId: string, wallet: Wallet, balance?: number): Promise<CommitmentCheck> {
    return (await this.checkCommitments(wallet, [{ channelId, balance }])).get(channelId)!;
  }

  /**
   * checkCommitment for many channels in as few mint requests as possible:
   * the commitment outputs of all of them in NUT-09 restore requests of at
   * most `maxPerRequest` outputs (default `policy.maxProofs`), mapped back by
   * `B_`; then NUT-07 for the funding of only those with a signed output (and
   * of rerandomized channels, which have nothing to restore), batched the
   * same way. Same result and record updates per channel as checkCommitment.
   */
  async checkCommitments(wallet: Wallet, items: { channelId: string; balance?: number }[], maxPerRequest = this.policy.maxProofs ?? DEFAULT_MAX_PROOFS): Promise<Map<string, CommitmentCheck>> {
    const todo = items.map(({ channelId, balance }) => {
      const rec = this.record(channelId);
      const ch = this.channelFor(channelId);
      const b = balance ?? rec.balance;
      return { rec, ch, b, points: ch.rerandomized ? [] : ch.commitmentOutputs(b).map((o) => ch.blindedMessage(o)) };
    });
    const signed = await signedOutputPoints(wallet, todo.flatMap((t) => t.points), Math.max(1, maxPerRequest));
    const counted = todo.map((t) => ({ ...t, signed: t.points.filter((o) => signed.has(o.B_)).length }));
    // NUT-07 on the funding, only where it decides the answer.
    const ask = counted.filter((t) => t.signed > 0 || t.ch.rerandomized);
    const Ys = ask.flatMap((t) => t.rec.funding.map((f) => proofY(f.secret)));
    const state = new Map<string, string>();
    for (let i = 0; i < Ys.length; i += Math.max(1, maxPerRequest)) {
      for (const s of (await wallet.mint.check({ Ys: Ys.slice(i, i + Math.max(1, maxPerRequest)) })).states) state.set(s.Y, s.state);
    }
    const spent = (t: (typeof counted)[number]) => t.rec.funding.every((f) => state.get(proofY(f.secret)) === 'SPENT');
    const out = new Map<string, CommitmentCheck>();
    for (const t of counted) {
      const { rec, b } = t;
      let r: CommitmentCheck;
      if (t.signed === 0 && !(t.ch.rerandomized && spent(t))) {
        if (rec.status === 'open' && (rec.checked === undefined || b > rec.checked)) this.update(rec, () => (rec.checked = b));
        r = 'clean';
      } else if (spent(t)) r = 'spent';
      // (In use: only a close of ours can do that, which takes both signatures. Not decided, so neither given up nor recorded as checked.)
      else if (rec.funding.some((f) => state.get(proofY(f.secret)) === 'PENDING')) r = 'clean';
      else {
        if (rec.status === 'open' || rec.status === 'closing')
          this.update(rec, () => {
            rec.status = 'blocked';
            rec.blocked = { at: Math.floor(Date.now() / 1000), balance: b, signed: t.signed };
          });
        r = 'blocked';
      }
      out.set(rec.channel_id, r);
    }
    return out;
  }

  /** Check a payment (see checkPayment) and record it. With `policy.outputCheck`, throws `check_required` when needsCheck(). */
  receivePayment(u: PaymentUpdate, now = Math.floor(Date.now() / 1000)): PaymentAccepted {
    const rec = this.checkPayment(u, now);
    if (u.balance > rec.balance && this.needsCheck(rec.channel_id, u.balance))
      throw new SpilmanError('check_required', `check the commitment at ${u.balance} at the mint first (checkCommitment)`);
    const increase = u.balance - rec.balance;
    if (increase > 0 || !rec.signature)
      this.update(rec, () => {
        rec.balance = u.balance;
        rec.signature = u.signature;
      });
    return { channel_id: rec.channel_id, balance: rec.balance, increase };
  }

  /**
   * receivePayment, running the mint check first when the policy requires it
   * (one NUT-09 restore call). Throws `channel_blocked` if the check finds the
   * close blocked.
   */
  async receivePaymentChecked(u: PaymentUpdate, wallet: Wallet, now = Math.floor(Date.now() / 1000)): Promise<PaymentAccepted> {
    const rec = this.checkPayment(u, now);
    if (u.balance > rec.balance && this.needsCheck(rec.channel_id, u.balance)) {
      const r = await this.checkCommitment(rec.channel_id, wallet, u.balance);
      if (r === 'blocked') throw new SpilmanError('channel_blocked', 'channel blocked: the mint already signed an output of its close');
      if (r === 'spent') throw new SpilmanError('channel_closed', 'channel already closed at the mint');
    }
    return this.receivePayment(u, now);
  }

  /** A payment that may open a channel: verify the channel first if it is new. */
  receive(msg: { open?: ChannelOpen; payment: PaymentUpdate }, now = Math.floor(Date.now() / 1000)): PaymentAccepted {
    if (!this.s.channels[msg.payment.channel_id]) {
      if (!msg.open) throw new SpilmanError('unknown_channel', 'unknown channel: send the channel parameters and funding');
      const rec = this.openChannel(msg.open, now);
      if (rec.channel_id !== msg.payment.channel_id) throw new SpilmanError('bad_params', 'payment is for another channel');
    }
    return this.receivePayment(msg.payment, now);
  }

  /** Open channels with payments that are within `marginSec` (default: the policy's close margin) of expiry. */
  dueForClose(now = Math.floor(Date.now() / 1000), marginSec = this.policy.closeMarginSec): string[] {
    return Object.values(this.s.channels)
      .filter((r) => (r.status === 'open' || r.status === 'closing') && r.signature && now >= r.params.expiry_timestamp - marginSec)
      .map((r) => r.channel_id);
  }

  /**
   * Is `u` a valid cooperative close request: Alice's signature on a balance
   * at most the latest one (0 allowed: give everything back)? The draft lets
   * the parties close at any balance both sign; Charlie decides whether the
   * balance is acceptable (e.g. covers what he delivered).
   */
  checkCooperative(u: PaymentUpdate): boolean {
    const rec = this.record(u.channel_id);
    if (!Number.isSafeInteger(u.balance) || u.balance < 0 || u.balance > rec.balance) return false;
    return typeof u.signature === 'string' && this.channelFor(rec.channel_id).verifySenderSignature(rec.funding, u.balance, u.signature);
  }

  /** The commitment swap at `balance` with both signatures (Alice's given), as the mint takes it. */
  private swapRequest(rec: ReceiverChannelRecord, balance: number, aliceSig: string, keysetId = rec.params.keyset_id): SwapRequestJSON {
    const ch = this.channelFor(rec.channel_id);
    const funding = rec.funding.map(proofFromJSON);
    const mine = ch.signDigest(ch.commitmentDigest(funding, balance), ch.stage1SecretKey('receiver', this.secretKey));
    return {
      inputs: rec.funding.map((f, i) => ({ ...f, ...(i === 0 && { witness: JSON.stringify({ signatures: [aliceSig, mine] }) }) })),
      outputs: ch.commitmentOutputs(balance).map((o) => ({ amount: o.amount, id: keysetId, B_: o.B_ })),
      ...(ch.rerandomized && { rerandomize: true as const }),
    };
  }

  /**
   * The close at the latest balance as a complete /v1/swap request, both
   * signatures included, without sending it: for a watchtower to submit if
   * we cannot. Anyone holding it can only make the mint pay both parties
   * their deterministic outputs (each locked to its owner).
   */
  closeSwapRequest(channelId: string): { balance: number; swap: SwapRequestJSON } {
    const rec = this.record(channelId);
    if (!rec.signature) throw new SpilmanError('nothing_to_close', 'no payment received on this channel');
    return { balance: rec.balance, swap: this.swapRequest(rec, rec.balance, rec.signature) };
  }

  /**
   * Close: add our stage-1 signature to Alice's and swap the funding token
   * into the commitment outputs. By default at the latest balance; with
   * `cooperative`, at the (lower) balance Alice signed for it. Returns our
   * commitment proofs (locked to our per-proof keys; sweep them) and the
   * notice to send Alice. Our outputs use the channel keyset unless
   * `keysetId` names another (V1/V2 allow it; fees in stage 2 may then
   * differ from the plan). With `policy.outputCheck`, the commitment is
   * checked at the mint first (ordinary channels): `channel_blocked` if
   * Alice blocked it, `funding_spent` if someone else already closed it (use
   * recoverClose). A close left in `closing` (mint call failed or lost) can be
   * retried with the same balance, or recovered (recoverClose). A
   * rerandomized channel closes with a `rerandomize: true` swap: the mint's
   * `rerandomization_r` is recorded and goes into the notice; an answer
   * without a valid one leaves the channel `closing` for recoverClose (which
   * reads it from NUT-07).
   */
  async close(
    channelId: string,
    wallet: Wallet,
    /**
     * `checked`: the caller has just checked this commitment (checkCommitments), so skip the pre-check. `latest`: a
     * payment the sender signs while the pre-check runs (the caller takes none but a give-away then: final = the whole
     * capacity) replaces the plan, checked in turn: the close carries out the sender's latest word, not the balance it
     * began with. Until the swap is sent; after, nothing changes it.
     */
    opts: { keysetId?: string; cooperative?: PaymentUpdate; checked?: boolean; latest?: boolean } = {},
  ): Promise<{ proofs: Proof[]; notice: CloseNotice }> {
    const rec = this.record(channelId);
    if (rec.status === 'closed') throw new SpilmanError('channel_closed', 'channel already closed');
    if (rec.status === 'blocked') throw new SpilmanError('channel_blocked', 'channel blocked: the mint already signed an output of its close');
    if (normalizeMint(wallet.mint.mintUrl) !== normalizeMint(rec.params.mint)) throw new SpilmanError('wrong_mint', 'wallet is for another mint');
    const signedAtStart = rec.balance;
    let plan = rec.close;
    if (!plan?.signature) {
      const coop = opts.cooperative;
      if (coop && (coop.channel_id !== channelId || !this.checkCooperative(coop))) throw new SpilmanError('bad_signature', 'cooperative close not signed by the sender');
      const balance = coop ? coop.balance : rec.balance;
      const signature = coop ? coop.signature : rec.signature;
      if (!signature) throw new SpilmanError('nothing_to_close', 'no payment received on this channel');
      plan = { balance, signature, keyset_id: opts.keysetId ?? rec.params.keyset_id };
    }
    const ch = this.channelFor(channelId);
    const preCheck = async (balance: number) => {
      const r = await this.checkCommitment(channelId, wallet, balance);
      if (r === 'blocked') throw new SpilmanError('channel_blocked', 'channel blocked: the mint already signed an output of its close');
      if (r === 'spent') throw new SpilmanError('funding_spent', 'the funding is already spent: someone closed the channel (recoverClose)');
    };
    const checks = rec.status === 'open' && this.policy.outputCheck && !ch.rerandomized && !opts.checked;
    if (checks) await preCheck(plan.balance);
    // A higher balance signed while that ran (a give-away): closed at it instead, once checked as well. Decided here,
    // with nothing awaited between this and the record's 'closing' below, so a close is sent once, at one balance.
    for (let i = 0; opts.latest && !rec.close?.signature && i < 2 && rec.status === 'open' && rec.signature && rec.balance > signedAtStart && rec.balance !== plan.balance; i++) {
      const next: NonNullable<typeof plan> = { balance: rec.balance, signature: rec.signature, keyset_id: plan.keyset_id };
      const r: CommitmentCheck = checks ? await this.checkCommitment(channelId, wallet, next.balance) : 'clean';
      if (r === 'spent') throw new SpilmanError('funding_spent', 'the funding is already spent: someone closed the channel (recoverClose)');
      if (r === 'blocked') {
        // The give-away cannot be closed (the payer had an output of it signed beforehand): the plan just found clean
        // goes, or it would cost us what was signed before (review 2026-12-24 round 5).
        this.update(rec, () => {
          rec.status = 'open';
          delete rec.blocked;
        });
        break;
      }
      plan = next;
    }
    const p = plan as { balance: number; signature: string; keyset_id: string };
    this.update(rec, () => {
      rec.status = 'closing';
      rec.close = p;
    });
    const req = this.swapRequest(rec, p.balance, p.signature, p.keyset_id);
    const outs = ch.commitmentOutputs(p.balance);
    const send = (keysetId: string) =>
      wallet.mint.swap({
        inputs: req.inputs.map(proofFromJSON),
        outputs: outs.map((o) => ch.blindedMessage(o, keysetId)),
        ...(req.rerandomize && { rerandomize: true }),
      } as Parameters<Wallet['mint']['swap']>[0]);
    const res = await send(p.keyset_id).catch(async (e) => {
      // The mint has changed its keyset since the channel was opened. The same outputs in the one it uses now: both
      // signatures are of the amounts, not of the keyset (the draft, "Keyset malleability").
      if (!keysetRefused(e)) throw e;
      await wallet.loadMint(true).catch(() => undefined);
      const now = wallet.keysetId;
      if (now === p.keyset_id) throw e;
      this.update(rec, () => (rec.close = { ...p, keyset_id: now }));
      return send(now);
    });
    const signatures = expectSignatures(res.signatures, outs.length);
    let randomness: string | undefined;
    if (ch.rerandomized) {
      const r = (res as { rerandomization_r?: unknown }).rerandomization_r;
      try {
        parseRandomness(r);
      } catch {
        throw new SpilmanError('bad_randomness', 'the mint answered the rerandomized close without a valid rerandomization_r: recover with recoverClose (NUT-07)');
      }
      randomness = r as string;
      this.update(rec, () => (rec.close = { ...rec.close!, randomness }));
    }
    const proofs: Proof[] = [];
    const sender_signatures: CloseNotice['sender_signatures'] = [];
    outs.forEach((o, i) => {
      const sig = signatures[i]!;
      if (o.context === 'receiver') proofs.push(ch.unblind(o, sig, wallet.getKeyset(sig.id), randomness));
      else sender_signatures.push(blindSigToJSON(sig));
    });
    this.update(rec, () => {
      rec.status = 'closed';
      if (!proofs.length) rec.swept = true;
    });
    return { proofs, notice: { channel_id: channelId, balance: p.balance, sender_signatures, ...(randomness && { rerandomization_r: randomness }) } };
  }

  /**
   * Stop tracking a channel as open without any mint call (nothing to claim:
   * no payment, or not worth a swap). The record stays, closed, against replay;
   * Alice takes her funding back after expiry.
   */
  abandon(channelId: string) {
    const rec = this.record(channelId);
    if (rec.status !== 'open' && rec.status !== 'blocked') throw new SpilmanError('channel_closed', 'channel not open');
    this.update(rec, () => {
      rec.status = 'closed';
      rec.swept = true;
    });
  }

  /**
   * After a close whose result we do not have (our answer was lost, or a
   * watchtower or another copy of us closed it): find our commitment proofs
   * at the mint (the draft's NUT-09 discovery loop, whatever the balance).
   * `balances` are the balances it may have been closed at, most likely
   * first (default: the recorded close, then the latest); the one whose
   * outputs match what the mint signed is reported. For a rerandomized
   * channel the points come from the `rerandomization_r` every funding proof
   * reports (NUT-07); a spend without it was no close (Alice's refund).
   */
  async recoverClose(channelId: string, wallet: Wallet, balances: number[] = []): Promise<{ proofs: Proof[]; balance: number }> {
    const rec = this.record(channelId);
    const ch = this.channelFor(channelId);
    let randomness: string | undefined;
    if (ch.rerandomized) {
      const spend = await checkFundingSpend(wallet.mint, rec.funding);
      if (spend.state !== 'spent') throw new SpilmanError('bad_restore', `the funding is ${spend.state}: not closed`);
      if (spend.inconsistent) throw new SpilmanError('bad_restore', 'the funding proofs report inconsistent rerandomization');
      if (!spend.randomness) throw new SpilmanError('refunded', 'the funding was spent by an ordinary swap (a refund), not a rerandomized close');
      randomness = spend.randomness;
    }
    const proofs = await discoverOutputs(wallet, ch, 'receiver', randomness);
    if (!proofs.length) throw new SpilmanError('refunded', 'the mint has signed none of our outputs');
    const found = new Set(proofs.map((p) => p.secret));
    const candidates = [...new Set([rec.close?.balance, ...balances, rec.balance].filter((b): b is number => b !== undefined))];
    const balance =
      candidates.find((b) => {
        const mine = ch.commitmentOutputs(b).filter((o) => o.context === 'receiver');
        return mine.length === found.size && mine.every((o) => found.has(o.secret));
      }) ??
      rec.close?.balance ??
      rec.balance;
    if (rec.status !== 'closed')
      this.update(rec, () => {
        rec.status = 'closed';
        rec.close ??= { balance, keyset_id: rec.params.keyset_id };
        if (randomness) rec.close.randomness = randomness;
      });
    return { proofs, balance };
  }

  /**
   * Stage 2: swap our commitment proofs into fresh wallet proofs. The outputs
   * are persisted (in the record) before the swap; calling this again after
   * a crash returns the same proofs from the mint.
   */
  async sweep(channelId: string, wallet: Wallet, proofs: Proof[]): Promise<Proof[]> {
    const rec = this.record(channelId);
    if (rec.sweep_outputs) {
      const done = await restoreOwnOutputs(wallet, rec.sweep_outputs.map((o) => JSON.parse(o)));
      if (done) {
        if (!rec.swept) this.update(rec, () => (rec.swept = true));
        return done;
      }
    }
    const ch = this.channelFor(channelId);
    const swept = await swapSaved(wallet, rec.sweep_outputs?.map((o) => JSON.parse(o)), {
      make: () => sweepOutputsFor(wallet, ch, proofs),
      save: (outputs) => this.update(rec, () => (rec.sweep_outputs = outputs.map((o) => JSON.stringify(o)))),
      swap: (outputs) => sweepCommitmentProofs(wallet, ch, 'receiver', this.secretKey, proofs, outputs),
    });
    this.update(rec, () => (rec.swept = true));
    return swept;
  }

  /** The payer took the funding back after the expiry (recoverClose: `refunded`): nothing is left to close. */
  lost(channelId: string) {
    const rec = this.record(channelId);
    this.update(rec, () => {
      rec.status = 'closed';
      rec.swept = true;
    });
  }

  /** Record that our commitment proofs are safely in our wallet (when collected some other way than sweep()). */
  markSwept(channelId: string) {
    const rec = this.record(channelId);
    if (!rec.swept) this.update(rec, () => (rec.swept = true));
  }

  /**
   * Drop records whose expiry has passed and that hold nothing more: closed
   * and swept (or nothing to sweep), never paid, or blocked. openChannel
   * refuses expired channels, so they can no longer be replayed. Records
   * with an unclosed payment are kept (Charlie can still close until Alice
   * takes her refund), and so are closed ones whose proofs are not swept yet.
   * `keep`: the caller still holds something of its own on that channel's
   * record (a watchtower fee token not taken back yet). Returns the ids
   * dropped (delete them from storage).
   */
  prune(now = Math.floor(Date.now() / 1000), keep: (channelId: string) => boolean = () => false): string[] {
    const gone = Object.values(this.s.channels)
      .filter((r) => r.params.expiry_timestamp <= now && ((r.status === 'closed' && r.swept) || (r.status === 'open' && !r.signature) || r.status === 'blocked') && !keep(r.channel_id))
      .map((r) => r.channel_id);
    for (const id of gone) {
      delete this.s.channels[id];
      this.channels.delete(id);
    }
    return gone;
  }
}
