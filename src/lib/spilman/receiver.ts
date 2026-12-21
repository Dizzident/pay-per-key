/**
 * Charlie, the receiver: verifies a new channel and every payment offline
 * ("Charlie's verification"), keeps the replay-protection state the draft
 * requires, closes, and sweeps.
 *
 * Checking a channel or a payment is synchronous, and so is the `persist`
 * hook: a service can write the changed record to durable storage before it
 * hands out what was paid for, with no await in between.
 */
import { Keyset, type OutputData, type Proof, type Wallet } from '@cashu/cashu-ts';
import { SpilmanChannel, blindSigToJSON, proofFromJSON, proofToJSON, type ProofJSON } from './channel.ts';
import { pubkeyOf } from './derive.ts';
import { SpilmanError, deriveChannelSecret, normalizeMint, parseChannelParams, type ChannelParams } from './params.ts';
import type { ChannelOpen, CloseNotice, PaymentUpdate } from './sender.ts';
import { restoreOutputs, sweepCommitmentProofs, type TrustedKeyset } from './settle.ts';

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
   * `closed`: settled, or given up without a mint call (see abandon()).
   */
  status: 'open' | 'closing' | 'closed';
  /** The close swap, recorded before it is sent: its balance, Alice's signature for it, and the output keyset. */
  close?: { balance: number; signature: string; keyset_id: string };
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
      Object.assign(rec, before);
      if (!('close' in before)) delete rec.close;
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
   * Verify a new channel offline and start tracking it (balance 0). Checks,
   * in the draft's order: acceptable parameters (expiry, trusted mint and
   * active keyset for the unit, our key, capacity covered by the funding),
   * the channel_id, then the funding token: exactly the deterministic
   * outputs (amounts, secrets with the right blinded keys, locktime and
   * refund) in the channel keyset, each with a valid DLEQ. A channel_id
   * already closed is refused (replay); one already open is returned as is
   * if the funding is the same.
   */
  openChannel(open: ChannelOpen, now = Math.floor(Date.now() / 1000)): ReceiverChannelRecord {
    const p = parseChannelParams(open.params);
    if (p.receiver_pubkey !== this.pubkey) throw new SpilmanError('not_for_us', 'channel is for another receiver');
    const keyset = this.trustedKeyset(p);
    const pol = this.policy;
    if (p.expiry_timestamp < now + pol.minLifetimeSec) throw new SpilmanError('bad_expiry', 'expiry too soon');
    if (pol.maxLifetimeSec !== undefined && p.expiry_timestamp > now + pol.maxLifetimeSec) throw new SpilmanError('bad_expiry', 'expiry too far away');
    if (p.setup_timestamp >= p.expiry_timestamp) throw new SpilmanError('bad_expiry', 'setup_timestamp is not before expiry_timestamp');
    if (p.capacity < 1 || (pol.maxCapacity !== undefined && p.capacity > pol.maxCapacity)) throw new SpilmanError('bad_capacity', 'capacity out of range');
    const ch = new SpilmanChannel(p, deriveChannelSecret(this.secretKey, p.sender_pubkey), keyset);
    if (!ch.rules.fundingCovers(p.funding_token_amount, p.capacity))
      throw new SpilmanError('bad_params', 'funding_token_amount does not cover the capacity after both swaps');

    const existing = this.s.channels[ch.channelId];
    if (existing && existing.status !== 'open') throw new SpilmanError('replay', 'channel already closed');

    if (ch.stage1.refund === ch.stage1.sender) throw new SpilmanError('bad_funding', 'refund key equals data key');
    if (!Array.isArray(open.funding)) throw new SpilmanError('bad_funding', 'funding must be a list of proofs');
    const funding = ch.verifyFunding(open.funding, keyset).map(proofToJSON);

    if (existing) {
      const same = existing.funding.length === funding.length && existing.funding.every((f, i) => f.secret === funding[i]!.secret && f.C === funding[i]!.C);
      if (!same) throw new SpilmanError('replay', 'channel already open with other funding');
      return existing;
    }
    const rec: ReceiverChannelRecord = { channel_id: ch.channelId, params: p, funding, balance: 0, signature: null, status: 'open' };
    this.opts.persist?.(rec);
    this.s.channels[ch.channelId] = rec;
    this.channels.set(ch.channelId, ch);
    return rec;
  }

  /**
   * Check a payment without recording it: known open channel, not too close
   * to expiry, a balance in 1..capacity no lower than the last one, and
   * Alice's SIG_ALL signature on the deterministic commitment at that balance.
   */
  checkPayment(u: PaymentUpdate, now = Math.floor(Date.now() / 1000)): ReceiverChannelRecord {
    const rec = this.record(u.channel_id);
    if (rec.status !== 'open') throw new SpilmanError('channel_closed', 'channel closed');
    if (now >= rec.params.expiry_timestamp - this.policy.closeMarginSec) throw new SpilmanError('channel_expiring', 'channel too close to expiry');
    if (!Number.isSafeInteger(u.balance) || u.balance < 1 || u.balance > rec.params.capacity)
      throw new SpilmanError('bad_balance', `balance must be 1..${rec.params.capacity}`);
    if (u.balance < rec.balance) throw new SpilmanError('balance_decreased', `balance ${u.balance} is below ${rec.balance}`);
    if (typeof u.signature !== 'string' || !this.channelFor(rec.channel_id).verifySenderSignature(rec.funding, u.balance, u.signature))
      throw new SpilmanError('bad_signature', 'signature does not verify');
    return rec;
  }

  /** Check a payment (see checkPayment) and record it. */
  receivePayment(u: PaymentUpdate, now = Math.floor(Date.now() / 1000)): PaymentAccepted {
    const rec = this.checkPayment(u, now);
    const increase = u.balance - rec.balance;
    if (increase > 0 || !rec.signature)
      this.update(rec, () => {
        rec.balance = u.balance;
        rec.signature = u.signature;
      });
    return { channel_id: rec.channel_id, balance: rec.balance, increase };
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
      .filter((r) => r.status !== 'closed' && r.signature && now >= r.params.expiry_timestamp - marginSec)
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

  /**
   * Close: add our stage-1 signature to Alice's and swap the funding token
   * into the commitment outputs. By default at the latest balance; with
   * `cooperative`, at the (lower) balance Alice signed for it. Returns our
   * commitment proofs (locked to our per-proof keys; sweep them) and the
   * notice to send Alice. Our outputs use the channel keyset unless
   * `keysetId` names another (V1/V2 allow it; fees in stage 2 may then
   * differ from the plan). A close left in `closing` (mint call failed or
   * lost) can be retried with the same balance, or recovered (recoverClose).
   */
  async close(
    channelId: string,
    wallet: Wallet,
    opts: { keysetId?: string; cooperative?: PaymentUpdate } = {},
  ): Promise<{ proofs: Proof[]; notice: CloseNotice }> {
    const rec = this.record(channelId);
    if (rec.status === 'closed') throw new SpilmanError('channel_closed', 'channel already closed');
    if (normalizeMint(wallet.mint.mintUrl) !== normalizeMint(rec.params.mint)) throw new SpilmanError('wrong_mint', 'wallet is for another mint');
    let plan = rec.close;
    if (!plan) {
      const coop = opts.cooperative;
      if (coop && (coop.channel_id !== channelId || !this.checkCooperative(coop))) throw new SpilmanError('bad_signature', 'cooperative close not signed by the sender');
      const balance = coop ? coop.balance : rec.balance;
      const signature = coop ? coop.signature : rec.signature;
      if (!signature) throw new SpilmanError('nothing_to_close', 'no payment received on this channel');
      plan = { balance, signature, keyset_id: opts.keysetId ?? rec.params.keyset_id };
    }
    const ch = this.channelFor(channelId);
    const funding = rec.funding.map(proofFromJSON);
    const mine = ch.signDigest(ch.commitmentDigest(funding, plan.balance), ch.stage1SecretKey('receiver', this.secretKey));
    const p = plan;
    this.update(rec, () => {
      rec.status = 'closing';
      rec.close = p;
    });
    const outs = ch.commitmentOutputs(p.balance);
    const inputs = funding.map((f, i) => ({ ...f, witness: i === 0 ? JSON.stringify({ signatures: [p.signature, mine] }) : undefined }));
    const { signatures } = await wallet.mint.swap({ inputs, outputs: outs.map((o) => ch.blindedMessage(o, p.keyset_id)) });
    const proofs: Proof[] = [];
    const sender_signatures: CloseNotice['sender_signatures'] = [];
    outs.forEach((o, i) => {
      const sig = signatures[i]!;
      if (o.context === 'receiver') proofs.push(ch.unblind(o, sig, wallet.getKeyset(sig.id)));
      else sender_signatures.push(blindSigToJSON(sig));
    });
    this.update(rec, () => (rec.status = 'closed'));
    return { proofs, notice: { channel_id: channelId, balance: p.balance, sender_signatures } };
  }

  /**
   * Stop tracking a channel as open without any mint call (nothing to claim:
   * no payment, or not worth a swap). The record stays, closed, against replay;
   * Alice takes her funding back after expiry.
   */
  abandon(channelId: string) {
    const rec = this.record(channelId);
    if (rec.status !== 'open') throw new SpilmanError('channel_closed', 'channel not open');
    this.update(rec, () => (rec.status = 'closed'));
  }

  /**
   * After a close whose result was lost: restore our commitment proofs
   * (NUT-09) at the recorded close balance, or, if no close was recorded (a
   * crash before the record reached the disk), at the latest balance: the
   * only one we would have closed at.
   */
  async recoverClose(channelId: string, wallet: Wallet): Promise<{ proofs: Proof[]; balance: number }> {
    const rec = this.record(channelId);
    const balance = rec.close?.balance ?? rec.balance;
    const ch = this.channelFor(channelId);
    const mine = ch.commitmentOutputs(balance).filter((o) => o.context === 'receiver');
    const got = await restoreOutputs(wallet, ch, mine);
    if (got.some((p) => !p)) throw new SpilmanError('bad_restore', `the mint has not signed our outputs at balance ${balance}`);
    if (rec.status !== 'closed') this.update(rec, () => (rec.status = 'closed'));
    return { proofs: got as Proof[], balance };
  }

  /** Stage 2: swap our commitment proofs into fresh wallet proofs. */
  sweep(channelId: string, wallet: Wallet, proofs: Proof[], outputs?: OutputData[]): Promise<Proof[]> {
    return sweepCommitmentProofs(wallet, this.channelFor(channelId), 'receiver', this.secretKey, proofs, outputs);
  }

  /**
   * Drop closed (and never-paid) records whose expiry has passed: openChannel
   * refuses expired channels, so they can no longer be replayed. Records with
   * an unclosed payment are kept: after expiry Charlie can still close until
   * Alice takes her refund. Returns the ids dropped (delete them from storage).
   */
  prune(now = Math.floor(Date.now() / 1000)): string[] {
    const gone = Object.values(this.s.channels)
      .filter((r) => r.params.expiry_timestamp <= now && (r.status === 'closed' || !r.signature))
      .map((r) => r.channel_id);
    for (const id of gone) {
      delete this.s.channels[id];
      this.channels.delete(id);
    }
    return gone;
  }
}
