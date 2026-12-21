/**
 * Charlie, the receiver: verifies a new channel and every payment offline
 * ("Charlie's verification"), keeps the replay-protection state the draft
 * requires, closes, and sweeps.
 */
import { Keyset, type OutputData, type Proof, type Wallet } from '@cashu/cashu-ts';
import {
  SpilmanChannel,
  blindSigToJSON,
  proofFromJSON,
  proofToJSON,
  type ProofJSON,
} from './channel.ts';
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
  /** `closing`: the close swap was (or may have been) sent to the mint. */
  status: 'open' | 'closing' | 'closed';
  /** Balance and output keyset of the close swap, once attempted. */
  close?: { balance: number; keyset_id: string };
}

/** Everything Charlie must persist (plain JSON). */
export interface ReceiverState {
  channels: Record<string, ReceiverChannelRecord>;
}

export interface ReceiverOptions {
  /** Called (and awaited) after every state change, and before the close swap is sent. */
  persist?: (state: ReceiverState) => void | Promise<void>;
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
    for (const k of policy.keysets) {
      const ok = Keyset.verifyKeysetId({ id: k.id, unit: k.unit, keys: k.keys, input_fee_ppk: k.input_fee_ppk, final_expiry: k.final_expiry });
      if (!ok) throw new SpilmanError('bad_keyset', `trusted keyset ${k.id}: keys do not match the id`);
    }
  }

  /** The live state object; persist it. */
  get state(): ReceiverState {
    return this.s;
  }

  private async save() {
    await this.opts.persist?.(this.s);
  }

  private trustedKeyset(p: ChannelParams): TrustedKeyset {
    const k = this.policy.keysets.find((k) => normalizeMint(k.mint) === normalizeMint(p.mint) && k.id === p.keyset_id);
    if (!k) throw new SpilmanError('untrusted_keyset', 'mint or keyset not trusted');
    if (k.unit !== p.unit) throw new SpilmanError('untrusted_keyset', 'keyset is for another unit');
    if (k.active === false) throw new SpilmanError('untrusted_keyset', 'keyset is not active');
    if (k.input_fee_ppk !== p.input_fee_ppk) throw new SpilmanError('bad_params', 'input_fee_ppk is not the keyset fee');
    return k;
  }

  private channel(rec: ReceiverChannelRecord): SpilmanChannel {
    let ch = this.channels.get(rec.channel_id);
    if (!ch) {
      ch = new SpilmanChannel(rec.params, deriveChannelSecret(this.secretKey, rec.params.sender_pubkey), this.trustedKeyset(rec.params));
      this.channels.set(rec.channel_id, ch);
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
  async openChannel(open: ChannelOpen, now = Math.floor(Date.now() / 1000)): Promise<ReceiverChannelRecord> {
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
    const funding = ch.verifyFunding(open.funding, keyset).map(proofToJSON);

    if (existing) {
      const same = existing.funding.length === funding.length && existing.funding.every((f, i) => f.secret === funding[i]!.secret && f.C === funding[i]!.C);
      if (!same) throw new SpilmanError('replay', 'channel already open with other funding');
      return existing;
    }
    const rec: ReceiverChannelRecord = { channel_id: ch.channelId, params: p, funding, balance: 0, signature: null, status: 'open' };
    this.s.channels[ch.channelId] = rec;
    this.channels.set(ch.channelId, ch);
    await this.save();
    return rec;
  }

  /**
   * Verify one payment offline: known open channel, not too close to expiry,
   * a balance no lower than the last one and within capacity, and Alice's
   * SIG_ALL signature on the deterministic commitment at that balance.
   */
  async receivePayment(u: PaymentUpdate, now = Math.floor(Date.now() / 1000)): Promise<PaymentAccepted> {
    const rec = this.record(u.channel_id);
    if (rec.status !== 'open') throw new SpilmanError('channel_closed', 'channel is closed');
    if (now >= rec.params.expiry_timestamp - this.policy.closeMarginSec) throw new SpilmanError('channel_expiring', 'channel too close to expiry');
    if (!Number.isSafeInteger(u.balance) || u.balance < 1 || u.balance > rec.params.capacity)
      throw new SpilmanError('bad_balance', `balance must be 1..${rec.params.capacity}`);
    if (u.balance < rec.balance) throw new SpilmanError('balance_decreased', `balance ${u.balance} is below ${rec.balance}`);
    const ch = this.channel(rec);
    if (typeof u.signature !== 'string' || !ch.verifySenderSignature(rec.funding, u.balance, u.signature))
      throw new SpilmanError('bad_signature', 'signature does not verify');
    const increase = u.balance - rec.balance;
    if (increase > 0 || !rec.signature) {
      rec.balance = u.balance;
      rec.signature = u.signature;
      await this.save();
    }
    return { channel_id: rec.channel_id, balance: rec.balance, increase };
  }

  /** A payment that may open a channel: verify the channel first if it is new. */
  async receive(msg: { open?: ChannelOpen; payment: PaymentUpdate }, now = Math.floor(Date.now() / 1000)): Promise<PaymentAccepted> {
    if (!this.s.channels[msg.payment.channel_id]) {
      if (!msg.open) throw new SpilmanError('unknown_channel', 'unknown channel: send the channel parameters and funding');
      const rec = await this.openChannel(msg.open, now);
      if (rec.channel_id !== msg.payment.channel_id) throw new SpilmanError('bad_params', 'payment is for another channel');
    }
    return this.receivePayment(msg.payment, now);
  }

  /** Open channels with payments that are within the close margin of expiry. */
  dueForClose(now = Math.floor(Date.now() / 1000)): string[] {
    return Object.values(this.s.channels)
      .filter((r) => r.status !== 'closed' && r.signature && now >= r.params.expiry_timestamp - this.policy.closeMarginSec)
      .map((r) => r.channel_id);
  }

  /**
   * Close: add our stage-1 signature to Alice's latest one and swap the
   * funding token into the commitment outputs. Returns our commitment
   * proofs (locked to our per-proof keys; sweep them) and the notice to send
   * Alice. Our outputs use the channel keyset unless `keysetId` names another
   * (V1/V2 allow it; fees in stage 2 may then differ from the plan).
   */
  async close(channelId: string, wallet: Wallet, opts: { keysetId?: string } = {}): Promise<{ proofs: Proof[]; notice: CloseNotice }> {
    const rec = this.record(channelId);
    if (rec.status === 'closed') throw new SpilmanError('channel_closed', 'channel already closed');
    if (!rec.signature) throw new SpilmanError('nothing_to_close', 'no payment received on this channel');
    if (normalizeMint(wallet.mint.mintUrl) !== normalizeMint(rec.params.mint)) throw new SpilmanError('wrong_mint', 'wallet is for another mint');
    const ch = this.channel(rec);
    const balance = rec.close?.balance ?? rec.balance;
    const keysetId = opts.keysetId ?? rec.close?.keyset_id ?? rec.params.keyset_id;
    const funding = rec.funding.map(proofFromJSON);
    // Alice's signature for the close balance (the stored one: close balance == stored balance).
    const digest = ch.commitmentDigest(funding, balance);
    const mine = ch.signDigest(digest, ch.stage1SecretKey('receiver', this.secretKey));
    rec.status = 'closing';
    rec.close = { balance, keyset_id: keysetId };
    await this.save();
    const outs = ch.commitmentOutputs(balance);
    const inputs = funding.map((p, i) => ({ ...p, witness: i === 0 ? JSON.stringify({ signatures: [rec.signature, mine] }) : undefined }));
    const { signatures } = await wallet.mint.swap({ inputs, outputs: outs.map((o) => ch.blindedMessage(o, keysetId)) });
    const proofs: Proof[] = [];
    const sender_signatures: CloseNotice['sender_signatures'] = [];
    outs.forEach((o, i) => {
      const sig = signatures[i]!;
      if (o.context === 'receiver') proofs.push(ch.unblind(o, sig, wallet.getKeyset(sig.id)));
      else sender_signatures.push(blindSigToJSON(sig));
    });
    rec.status = 'closed';
    await this.save();
    return { proofs, notice: { channel_id: channelId, balance, sender_signatures } };
  }

  /** After a close whose response was lost: restore our commitment proofs (NUT-09). */
  async recoverClose(channelId: string, wallet: Wallet): Promise<Proof[]> {
    const rec = this.record(channelId);
    if (!rec.close) throw new SpilmanError('not_closing', 'no close was attempted');
    const ch = this.channel(rec);
    const mine = ch.commitmentOutputs(rec.close.balance).filter((o) => o.context === 'receiver');
    const got = await restoreOutputs(wallet, ch, mine);
    if (got.some((p) => !p)) throw new SpilmanError('bad_restore', 'the mint has not signed our close outputs');
    rec.status = 'closed';
    await this.save();
    return got as Proof[];
  }

  /** Stage 2: swap our commitment proofs into fresh wallet proofs. */
  sweep(channelId: string, wallet: Wallet, proofs: Proof[], outputs?: OutputData[]): Promise<Proof[]> {
    return sweepCommitmentProofs(wallet, this.channel(this.record(channelId)), 'receiver', this.secretKey, proofs, outputs);
  }

  /**
   * Drop closed (and never-paid) records whose expiry has passed: openChannel
   * refuses expired channels, so they can no longer be replayed. Records with
   * an unclosed payment are kept: after expiry Charlie can still close until
   * Alice takes her refund.
   */
  async prune(now = Math.floor(Date.now() / 1000)): Promise<string[]> {
    const gone = Object.values(this.s.channels)
      .filter((r) => r.params.expiry_timestamp <= now && (r.status === 'closed' || !r.signature))
      .map((r) => r.channel_id);
    for (const id of gone) {
      delete this.s.channels[id];
      this.channels.delete(id);
    }
    if (gone.length) await this.save();
    return gone;
  }
}
