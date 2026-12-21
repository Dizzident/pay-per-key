/**
 * Alice, the sender: defines the channel, funds it, signs balance updates,
 * and gets her money back by close notice, NUT-09 recovery, or refund after
 * expiry.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  OutputData,
  SigAll,
  type Proof,
  type ProofLike,
  type SerializedBlindedMessage,
  type SerializedBlindedSignature,
  type SerializedOutputData,
  type Wallet,
} from '@cashu/cashu-ts';
import { AmountRules, keysetAmounts } from './amounts.ts';
import {
  SpilmanChannel,
  checkFundingState,
  proofFromJSON,
  proofToJSON,
  type BlindSignatureJSON,
  type FundingState,
  type KeysetInfo,
  type ProofJSON,
} from './channel.ts';
import { pubkeyOf } from './derive.ts';
import { SpilmanError, deriveChannelSecret, isValidPubkey, normalizeMint, parseChannelParams, type ChannelParams } from './params.ts';
import { discoverOutputs, outputKeysetId, restoreOutputs, sweepCommitmentProofs } from './settle.ts';

// ---------------------------------------------------------------- messages (transport is out of the draft's scope)

/** Alice → Charlie, with or before the first payment: everything Charlie verifies offline. */
export interface ChannelOpen {
  params: ChannelParams;
  /** The funding proofs with their NUT-12 DLEQ proofs. */
  funding: ProofJSON[];
}

/** Alice → Charlie, each payment: the draft's three pieces of data. */
export interface PaymentUpdate {
  channel_id: string;
  /** Charlie's new balance (cumulative, not an increment). */
  balance: number;
  /** Alice's BIP-340 SIG_ALL signature on the commitment swap at this balance, hex. */
  signature: string;
}

/** Charlie → Alice after closing: the mint's signatures on Alice's commitment outputs, in swap order. */
export interface CloseNotice {
  channel_id: string;
  balance: number;
  sender_signatures: BlindSignatureJSON[];
}

// ---------------------------------------------------------------- state

/**
 * Everything Alice must persist for one channel. `sender_secret_key` is the
 * key the channel was opened with (may be ephemeral, for this channel only):
 * losing it loses the funds, leaking it lets anyone sign away her side.
 */
export interface SenderState {
  params: ChannelParams;
  sender_secret_key: string;
  channel_id: string;
  /** Funding proofs in canonical order (empty until funded). */
  funding: ProofJSON[];
  /** Latest balance signed over to Charlie, and that signature. */
  balance: number;
  signature: string | null;
  status: 'unfunded' | 'open' | 'closed' | 'refunded';
  /** Refund outputs prepared before the refund swap: kept so that a lost mint response can be restored. */
  refund_outputs?: SerializedOutputData[];
}

export interface SenderOptions {
  /** Called (and awaited) after every state change, and before any mint call that depends on new private data. */
  persist?: (state: SenderState) => void | Promise<void>;
}

export interface CreateChannelOptions {
  /** Charlie's public key and the mint/unit/keyset he accepts. */
  receiverPubkey: string;
  mint: string;
  unit: string;
  keyset: KeysetInfo;
  capacity: number;
  expiry_timestamp: number;
  setup_timestamp?: number;
  maximum_amount_for_one_output?: number;
  /** Defaults to the minimum for `capacity`. */
  funding_token_amount?: number;
  /** Alice's channel key; a fresh ephemeral key by default. */
  senderSecretKey?: string;
}

export type RecoverResult =
  | { status: 'unfunded' | 'open' }
  | { status: 'unresolved'; reason: string }
  /** Alice's own refund went through (outputs restored). */
  | { status: 'refunded'; proofs: Proof[] }
  /** Charlie closed; `proofs` are Alice's commitment proofs (still locked to her per-proof keys: sweep them). */
  | { status: 'closed'; proofs: Proof[] };

export class SpilmanSender {
  readonly channel: SpilmanChannel;

  private constructor(
    private readonly s: SenderState,
    keyset: KeysetInfo,
    private readonly opts: SenderOptions,
  ) {
    this.channel = new SpilmanChannel(s.params, deriveChannelSecret(s.sender_secret_key, s.params.receiver_pubkey), keyset);
    if (this.channel.channelId !== s.channel_id) throw new SpilmanError('bad_state', 'state channel_id does not match its parameters');
  }

  /** Define a new channel (no mint call yet). */
  static async create(o: CreateChannelOptions, opts: SenderOptions = {}): Promise<SpilmanSender> {
    const sk = o.senderSecretKey ?? bytesToHex(secp256k1.utils.randomSecretKey());
    if (!isValidPubkey(o.receiverPubkey)) throw new SpilmanError('bad_params', 'bad receiver key');
    if (o.keyset.unit !== o.unit) throw new SpilmanError('bad_params', 'keyset is for another unit');
    const max = o.maximum_amount_for_one_output ?? 0;
    const rules = new AmountRules(keysetAmounts(o.keyset.keys), max, o.keyset.input_fee_ppk);
    const params = parseChannelParams({
      sender_pubkey: pubkeyOf(sk),
      receiver_pubkey: o.receiverPubkey,
      mint: normalizeMint(o.mint),
      unit: o.unit,
      capacity: o.capacity,
      funding_token_amount: o.funding_token_amount ?? rules.minimumFundingAmount(o.capacity),
      keyset_id: o.keyset.id,
      input_fee_ppk: o.keyset.input_fee_ppk,
      maximum_amount_for_one_output: max,
      setup_timestamp: o.setup_timestamp ?? Math.floor(Date.now() / 1000),
      expiry_timestamp: o.expiry_timestamp,
    });
    if (!rules.fundingCovers(params.funding_token_amount, params.capacity))
      throw new SpilmanError('bad_params', 'funding_token_amount does not cover the capacity after both swaps');
    const channel = SpilmanChannel.fromSecretKey(params, sk, o.keyset, 'sender');
    const s = new SpilmanSender(
      { params, sender_secret_key: sk, channel_id: channel.channelId, funding: [], balance: 0, signature: null, status: 'unfunded' },
      o.keyset,
      opts,
    );
    await s.save();
    return s;
  }

  /** Resume from persisted state. */
  static load(state: SenderState, keyset: KeysetInfo, opts: SenderOptions = {}): SpilmanSender {
    return new SpilmanSender(state, keyset, opts);
  }

  /** The live state object; persist it (it is plain JSON). */
  get state(): SenderState {
    return this.s;
  }

  get channelId() {
    return this.s.channel_id;
  }

  private async save() {
    await this.opts.persist?.(this.s);
  }

  private funding(): Proof[] {
    if (!this.s.funding.length) throw new SpilmanError('unfunded', 'channel not funded yet');
    return this.s.funding.map(proofFromJSON);
  }

  // ------------------------------------------------------------ funding

  /** The funding BlindedMessages, for a caller that mints or swaps them itself (then call setFundingSignatures). */
  fundingBlindedMessages(): SerializedBlindedMessage[] {
    return this.channel.fundingOutputs().map((o) => this.channel.blindedMessage(o));
  }

  /** Store the funding token from the mint's signatures on fundingBlindedMessages() (in that order). */
  async setFundingSignatures(sigs: SerializedBlindedSignature[]): Promise<Proof[]> {
    const proofs = this.channel.fundingProofsFromSignatures(sigs);
    return this.setFunding(proofs);
  }

  /** The funding outputs as cashu-ts OutputData, for a wallet that swaps into custom outputs (then call acceptFunding). */
  fundingOutputData(): OutputData[] {
    return this.channel.fundingOutputs().map((o) => this.channel.outputData(o));
  }

  /** Store the funding token (proofs the mint signed on the funding outputs), after checking it as Charlie will. */
  acceptFunding(proofs: ProofLike[]): Promise<Proof[]> {
    if (this.s.status !== 'unfunded') throw new SpilmanError('already_funded', 'channel already funded');
    return this.setFunding(proofs);
  }

  private async setFunding(proofs: ProofLike[]): Promise<Proof[]> {
    const ordered = this.channel.verifyFunding(proofs);
    this.s.funding = ordered.map(proofToJSON);
    this.s.status = 'open';
    await this.save();
    return ordered;
  }

  /**
   * Fund the channel in one swap of `proofs` (from the channel's mint):
   * `funding_token_amount` into the deterministic funding outputs, the rest
   * back as change. The swap fee is paid from `proofs`. Returns the change.
   */
  async fund(wallet: Wallet, proofs: ProofLike[]): Promise<{ keep: Proof[]; funding: Proof[] }> {
    if (this.s.status !== 'unfunded') throw new SpilmanError('already_funded', 'channel already funded');
    if (normalizeMint(wallet.mint.mintUrl) !== this.channel.mint) throw new SpilmanError('wrong_mint', 'wallet is for another mint');
    const outputs = this.fundingOutputData();
    const { keep, send } = await wallet.ops.send(this.s.params.funding_token_amount, proofs).asCustom(outputs).run();
    return { keep, funding: await this.setFunding(send) };
  }

  /**
   * If a funding swap went through but its answer was lost (crash, network):
   * restore the funding proofs from the mint (NUT-09; the outputs are
   * deterministic). Returns true if the channel is now funded.
   */
  async restoreFunding(wallet: Wallet): Promise<boolean> {
    if (this.s.status !== 'unfunded') return true;
    const got = await restoreOutputs(wallet, this.channel, this.channel.fundingOutputs());
    if (got.some((p) => !p)) return false;
    await this.setFunding(got as Proof[]);
    return true;
  }

  /** What Charlie needs, once, to verify the channel offline. */
  openMessage(): ChannelOpen {
    this.funding();
    return { params: this.s.params, funding: this.s.funding };
  }

  // ------------------------------------------------------------ payments

  /**
   * Sign Charlie's balance up to `balance` (cumulative). Balances only go up;
   * re-requesting the current balance returns the stored update.
   */
  async pay(balance: number): Promise<PaymentUpdate> {
    if (this.s.status !== 'open') throw new SpilmanError('not_open', `channel is ${this.s.status}`);
    if (balance < this.s.balance) throw new SpilmanError('balance_decreased', `balance ${balance} is below the signed ${this.s.balance}`);
    if (balance === this.s.balance && this.s.signature) return { channel_id: this.s.channel_id, balance, signature: this.s.signature };
    const ch = this.channel;
    const digest = ch.commitmentDigest(this.funding(), balance);
    const signature = ch.signDigest(digest, ch.stage1SecretKey('sender', this.s.sender_secret_key));
    this.s.balance = balance;
    this.s.signature = signature;
    await this.save();
    return { channel_id: this.s.channel_id, balance, signature };
  }

  /**
   * Alice's signature for `balance` without recording it as a payment: for a
   * cooperative close at a lower balance than signed (e.g. credit prepaid but
   * not used), or at 0 for a channel never used. Charlie decides whether to
   * accept it.
   */
  signBalance(balance: number): PaymentUpdate {
    if (this.s.status !== 'open') throw new SpilmanError('not_open', `channel is ${this.s.status}`);
    const ch = this.channel;
    const signature = ch.signDigest(ch.commitmentDigest(this.funding(), balance), ch.stage1SecretKey('sender', this.s.sender_secret_key));
    return { channel_id: this.s.channel_id, balance, signature };
  }

  // ------------------------------------------------------------ after a close

  /** Unblind the signatures Charlie forwarded after closing: Alice's commitment proofs (sweep them next). */
  async acceptCloseNotice(wallet: Wallet, notice: CloseNotice): Promise<Proof[]> {
    if (notice.channel_id !== this.s.channel_id) throw new SpilmanError('unknown_channel', 'notice is for another channel');
    const mine = this.channel.commitmentOutputs(notice.balance).filter((o) => o.context === 'sender');
    if (mine.length !== notice.sender_signatures.length) throw new SpilmanError('bad_signatures', 'wrong number of signatures for this balance');
    const proofs = mine.map((o, i) => {
      const sig = notice.sender_signatures[i]!;
      return this.channel.unblind(o, sig, wallet.getKeyset(sig.id));
    });
    this.s.status = 'closed';
    await this.save();
    return proofs;
  }

  /** NUT-07 state of the funding proofs. */
  fundingState(wallet: Wallet): Promise<FundingState> {
    return checkFundingState(wallet.mint, this.funding());
  }

  /**
   * Find out what happened to the funding without Charlie's help: NUT-07 on
   * the funding proofs, then (if spent) Alice's own prepared refund outputs,
   * then NUT-09 discovery of her deterministic commitment outputs.
   */
  async recover(wallet: Wallet): Promise<RecoverResult> {
    if (this.s.status === 'unfunded') return { status: 'unfunded' };
    const state = await this.fundingState(wallet);
    if (state === 'unspent') return { status: 'open' };
    if (state !== 'spent') return { status: 'unresolved', reason: `funding proofs are ${state}` };
    if (this.s.refund_outputs?.length) {
      const outs = this.s.refund_outputs.map((o) => OutputData.deserialize(o));
      const res = await wallet.mint.restore({ outputs: outs.map((o) => o.blindedMessage) });
      if (res.outputs.length === outs.length) {
        const byB = new Map(res.outputs.map((o, i) => [o.B_, res.signatures[i]!]));
        const proofs = outs.map((o) => {
          const sig = byB.get(o.blindedMessage.B_);
          if (!sig) throw new SpilmanError('bad_restore', 'refund restore incomplete');
          return o.toProof(sig, wallet.getKeyset(sig.id));
        });
        this.s.status = 'refunded';
        delete this.s.refund_outputs;
        await this.save();
        return { status: 'refunded', proofs };
      }
      if (res.outputs.length) return { status: 'unresolved', reason: 'only part of the refund outputs were signed' };
    }
    const proofs = await discoverOutputs(wallet, this.channel, 'sender');
    if (!proofs.length) return { status: 'unresolved', reason: 'funding spent but no outputs of ours found' };
    this.s.status = 'closed';
    await this.save();
    return { status: 'closed', proofs };
  }

  /**
   * After expiry: spend the whole funding token with the refund key alone,
   * into fresh random outputs (private to Alice, as the draft requires).
   * The prepared outputs are persisted before the swap, so recover() can
   * restore them if the mint's response is lost.
   */
  async reclaim(wallet: Wallet, now = Math.floor(Date.now() / 1000)): Promise<Proof[]> {
    if (this.s.status !== 'open') throw new SpilmanError('not_open', `channel is ${this.s.status}`);
    if (now < this.s.params.expiry_timestamp) throw new SpilmanError('not_expired', 'the refund path opens at expiry_timestamp');
    const funding = this.funding();
    const fee = wallet.getFeesForProofs(funding).toNumber();
    const keyset = wallet.getKeyset(outputKeysetId(wallet, this.channel));
    const outputs = this.s.refund_outputs?.map((o) => OutputData.deserialize(o)) ?? OutputData.createRandomData(this.s.params.funding_token_amount - fee, keyset);
    this.s.refund_outputs = outputs.map((o) => OutputData.serialize(o));
    await this.save();
    const blinded = outputs.map((o) => o.blindedMessage);
    const digest = SigAll.computeDigests(funding, blinded).v0;
    const sig = this.channel.signDigest(digest, this.channel.stage1SecretKey('refund', this.s.sender_secret_key));
    const inputs = funding.map((p, i) => ({ ...p, witness: i === 0 ? JSON.stringify({ signatures: [sig] }) : undefined }));
    const { signatures } = await wallet.mint.swap({ inputs, outputs: blinded });
    const proofs = outputs.map((o, i) => o.toProof(signatures[i]!, wallet.getKeyset(signatures[i]!.id)));
    this.s.status = 'refunded';
    delete this.s.refund_outputs;
    await this.save();
    return proofs;
  }

  /** Stage 2: swap Alice's commitment proofs into fresh wallet proofs. */
  sweep(wallet: Wallet, proofs: Proof[], outputs?: OutputData[]): Promise<Proof[]> {
    return sweepCommitmentProofs(wallet, this.channel, 'sender', this.s.sender_secret_key, proofs, outputs);
  }

  /** Restore Alice's outputs of a close at a known balance (e.g. one Charlie reported without signatures). */
  async restoreAt(wallet: Wallet, balance: number): Promise<Proof[]> {
    const mine = this.channel.commitmentOutputs(balance).filter((o) => o.context === 'sender');
    const got = await restoreOutputs(wallet, this.channel, mine);
    if (got.some((p) => !p)) throw new SpilmanError('bad_restore', `the mint has not signed our outputs at balance ${balance}`);
    return got as Proof[];
  }
}

