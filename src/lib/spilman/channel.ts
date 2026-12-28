/**
 * The deterministic view of one channel that both parties share: amounts,
 * funding and commitment outputs, the SIG_ALL message, and the keys each side
 * signs with. Built from the parameters, the channel secret and the funding
 * keyset's public keys; holds no private key.
 */
import {
  Amount,
  OutputData,
  SigAll,
  blindMessage,
  hashToCurve,
  pointFromHex,
  schnorrSignDigest,
  signP2PKProof,
  verifyDLEQProof_reblind,
  type HasKeysetKeys,
  type Mint,
  type Proof,
  type ProofLike,
  type SerializedBlindedMessage,
  type SerializedBlindedSignature,
  type SerializedDLEQ,
} from '@cashu/cashu-ts';
import { hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { AmountRules, keysetAmounts } from './amounts.ts';
import { verifyDigest } from './verify.ts';
import {
  outputBlindingFactor,
  outputNonce,
  stage1Scalar,
  stage2Blind,
  stage2Ephemeral,
  stage2SecretKey,
  tweakPubkey,
  tweakedSecretKey,
  type OutputContext,
} from './derive.ts';
import { SpilmanError, computeChannelId, deriveChannelSecret, normalizeMint, type ChannelParams } from './params.ts';
import { effectiveBlinding, outputTweak, parseRandomness, rerandomizePoint, rerandomizedSigAllDigest } from './rerandomize.ts';

/** Public keyset data the parties need: the funding keyset's id, unit, fee and amount→pubkey map. */
export interface KeysetInfo {
  id: string;
  unit: string;
  input_fee_ppk: number;
  keys: Record<string, string>;
  active?: boolean;
  /** NUT-02 V2 `final_expiry`: after this the keyset's proofs can no longer be spent. */
  final_expiry?: number;
  /** The keyset's mint advertises NUT-03 PR #463 mint-rerandomized swaps (`nuts["3"].rerandomize`). */
  rerandomize?: boolean;
}

/** A proof in plain JSON form (amount as a number), as sent between the parties or persisted. */
export interface ProofJSON {
  id: string;
  amount: number;
  secret: string;
  C: string;
  dleq?: SerializedDLEQ;
  p2pk_e?: string;
  witness?: string;
}

export const proofToJSON = (p: ProofLike): ProofJSON => ({
  id: p.id,
  amount: Amount.from(p.amount).toNumber(),
  secret: p.secret,
  C: p.C,
  ...(p.dleq && { dleq: { e: p.dleq.e, s: p.dleq.s, ...(p.dleq.r && { r: p.dleq.r }) } }),
  ...(p.p2pk_e && { p2pk_e: p.p2pk_e }),
});

export const proofFromJSON = (p: ProofJSON | ProofLike): Proof => ({ ...(p as ProofLike), amount: Amount.from(p.amount) });

/** A blind signature in plain JSON form. */
export interface BlindSignatureJSON {
  id: string;
  amount: number;
  C_: string;
  dleq?: { e: string; s: string };
}

export const blindSigToJSON = (s: SerializedBlindedSignature): BlindSignatureJSON => ({
  id: s.id,
  amount: Amount.from(s.amount).toNumber(),
  C_: s.C_,
  ...(s.dleq && { dleq: { e: s.dleq.e, s: s.dleq.s } }),
});

/** One deterministic output (funding, or a commitment output for one party). */
export interface DeterministicOutput {
  context: OutputContext;
  amount: number;
  index: number;
  /** The exact secret string (the canonical NUT-XX serialization). */
  secret: string;
  nonce: string;
  blindingFactor: bigint;
  B_: string;
  /** Commitment outputs: the NUT-28 blinded recipient key in `Secret.data`, and E (`p2pk_e`). */
  pubkey?: string;
  p2pk_e?: string;
}

/** How a balance splits the funding token (all nominal values, in the channel's unit). */
export interface Allocation {
  balance: number;
  /** `c`: nominal value of Charlie's commitment outputs, `inverse_deterministic_value(balance)`. */
  receiver: number;
  /** `a`: nominal value of Alice's commitment outputs. */
  sender: number;
  /** Fee the mint takes in the closing swap (stage 1). */
  stage1Fee: number;
  /** What each party keeps after sweeping its outputs (stage 2), if the funding keyset is used throughout. */
  receiverAfterSweep: number;
  senderAfterSweep: number;
}

export type Role = 'sender' | 'receiver';

export class SpilmanChannel {
  readonly channelId: string;
  readonly rules: AmountRules;
  /** The three stage-1 blinded keys shared by every funding proof. */
  readonly stage1: { sender: string; receiver: string; refund: string };
  private readonly scalars: { sender: bigint; receiver: bigint; refund: bigint };
  private readonly cache = new Map<string, DeterministicOutput>();
  private fundingCache?: DeterministicOutput[];

  constructor(
    readonly params: ChannelParams,
    readonly channelSecret: Uint8Array,
    /** The funding keyset (`params.keyset_id`): its denominations drive amount selection. */
    readonly keyset: KeysetInfo,
  ) {
    if (keyset.id !== params.keyset_id) throw new SpilmanError('keyset_mismatch', 'keyset is not the channel keyset');
    this.channelId = computeChannelId(params, channelSecret);
    this.rules = new AmountRules(keysetAmounts(keyset.keys), params.maximum_amount_for_one_output, params.input_fee_ppk);
    const s = (ctx: 'sender_stage1' | 'receiver_stage1' | 'sender_stage1_refund') => stage1Scalar(channelSecret, this.channelId, ctx);
    this.scalars = { sender: s('sender_stage1'), receiver: s('receiver_stage1'), refund: s('sender_stage1_refund') };
    this.stage1 = {
      sender: tweakPubkey(params.sender_pubkey, this.scalars.sender),
      receiver: tweakPubkey(params.receiver_pubkey, this.scalars.receiver),
      refund: tweakPubkey(params.sender_pubkey, this.scalars.refund),
    };
  }

  /** Build from one party's own secret key (the channel secret comes from ECDH with the other party). */
  static fromSecretKey(params: ChannelParams, mySecretKeyHex: string, keyset: KeysetInfo, role: Role): SpilmanChannel {
    const other = role === 'sender' ? params.receiver_pubkey : params.sender_pubkey;
    return new SpilmanChannel(params, deriveChannelSecret(mySecretKeyHex, other), keyset);
  }

  get mint() {
    return normalizeMint(this.params.mint);
  }

  /** Rerandomized commitment mode: the close swap is a NUT-03 PR #463 `rerandomize: true` swap. */
  get rerandomized(): boolean {
    return this.params.commitment_mode === 'rerandomized';
  }

  // ------------------------------------------------------------ amounts

  allocation(balance: number): Allocation {
    const p = this.params;
    if (!Number.isSafeInteger(balance) || balance < 0 || balance > p.capacity)
      throw new SpilmanError('bad_balance', `balance ${balance} outside the channel (capacity ${p.capacity})`);
    const afterStage1 = this.rules.valueAfterFees(p.funding_token_amount);
    const receiver = this.rules.inverseValue(balance);
    const sender = afterStage1 - receiver;
    if (sender < 0) throw new SpilmanError('bad_balance', `balance ${balance} exceeds what the funding token can pay`);
    return {
      balance,
      receiver,
      sender,
      stage1Fee: p.funding_token_amount - afterStage1,
      receiverAfterSweep: this.rules.valueAfterFees(receiver),
      senderAfterSweep: this.rules.valueAfterFees(sender),
    };
  }

  // ------------------------------------------------------------ outputs

  /** The funding secret for one funding output: the exact template, only `nonce` varies. */
  fundingSecret(nonce: string): string {
    const k = this.stage1;
    return JSON.stringify([
      'P2PK',
      {
        data: k.sender,
        nonce,
        tags: [
          ['pubkeys', k.receiver],
          ['locktime', String(this.params.expiry_timestamp)],
          ['n_sigs', '2'],
          ['refund', k.refund],
          ['n_sigs_refund', '1'],
          ['sigflag', 'SIG_ALL'],
        ],
      },
    ]);
  }

  /** The deterministic output for (context, amount, index). */
  output(context: OutputContext, amount: number, index: number): DeterministicOutput {
    const key = `${context}/${amount}/${index}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const nonce = outputNonce(this.channelSecret, this.channelId, context, amount, index);
    const blindingFactor = outputBlindingFactor(this.channelSecret, this.channelId, context, amount, index);
    let secret: string;
    let pubkey: string | undefined;
    let p2pk_e: string | undefined;
    if (context === 'funding') {
      secret = this.fundingSecret(nonce);
    } else {
      const recipient = context === 'receiver' ? this.params.receiver_pubkey : this.params.sender_pubkey;
      const e = stage2Ephemeral(this.channelSecret, this.channelId, context === 'receiver' ? 'receiver_stage2' : 'sender_stage2', amount, index);
      ({ pubkey, E: p2pk_e } = stage2Blind(recipient, e));
      secret = JSON.stringify(['P2PK', { data: pubkey, nonce, tags: [] }]);
    }
    const B_ = blindMessage(utf8ToBytes(secret), blindingFactor).B_.toHex(true);
    const out: DeterministicOutput = { context, amount, index, secret, nonce, blindingFactor, B_, ...(pubkey && { pubkey, p2pk_e }) };
    this.cache.set(key, out);
    return out;
  }

  /** Outputs for `amountsLargestFirst` with per-amount indices, in ascending (amount, index) order. */
  private outputsFor(context: OutputContext, amountsLargestFirst: number[]): DeterministicOutput[] {
    const seen = new Map<number, number>();
    const outs = amountsLargestFirst.map((a) => {
      const i = seen.get(a) ?? 0;
      seen.set(a, i + 1);
      return this.output(context, a, i);
    });
    return outs.sort((x, y) => x.amount - y.amount || x.index - y.index);
  }

  /** The funding outputs, ascending by amount then index. */
  fundingOutputs(): DeterministicOutput[] {
    return (this.fundingCache ??= this.outputsFor('funding', this.rules.select(this.params.funding_token_amount)));
  }

  /** The commitment outputs at `balance`, in swap order: by amount, receiver's before sender's, then index. */
  commitmentOutputs(balance: number): DeterministicOutput[] {
    const a = this.allocation(balance);
    const all = [...this.outputsFor('receiver', this.rules.select(a.receiver)), ...this.outputsFor('sender', this.rules.select(a.sender))];
    return all.sort((x, y) => x.amount - y.amount); // stable: keeps receiver-then-sender, index order
  }

  /** As a cashu-ts BlindedMessage, for `keysetId` (the funding keyset unless Charlie picks another). */
  blindedMessage(o: DeterministicOutput, keysetId = this.params.keyset_id): SerializedBlindedMessage {
    return { amount: Amount.from(o.amount), id: keysetId, B_: o.B_ };
  }

  outputData(o: DeterministicOutput, keysetId = this.params.keyset_id): OutputData {
    return new OutputData(this.blindedMessage(o, keysetId), o.blindingFactor, utf8ToBytes(o.secret), o.p2pk_e);
  }

  // ------------------------------------------------------------ funding proofs

  /**
   * Check a set of funding proofs offline and return them in canonical
   * (input) order: exactly the deterministic funding outputs, each from the
   * channel keyset, each carrying a NUT-12 DLEQ that verifies against the
   * mint key for its amount with the deterministic blinding factor.
   */
  verifyFunding(proofs: ProofLike[], keyset: HasKeysetKeys = this.keyset): Proof[] {
    const expected = this.fundingOutputs();
    const bad = (msg: string): never => {
      throw new SpilmanError('bad_funding', msg);
    };
    if (proofs.length !== expected.length) bad(`expected ${expected.length} funding proofs, got ${proofs.length}`);
    const bySecret = new Map<string, ProofLike>();
    for (const p of proofs) {
      if (bySecret.has(p.secret)) bad('duplicate funding proof');
      bySecret.set(p.secret, p);
    }
    return expected.map((o) => {
      const p = bySecret.get(o.secret) ?? bad(`missing funding proof for amount ${o.amount} index ${o.index} (wrong secret or spending conditions)`);
      const proof = proofFromJSON(p);
      if (proof.id !== this.params.keyset_id) bad('funding proof from another keyset');
      // One encoding only: the mint compares C as given, and a C that is not
      // the canonical compressed form may verify here yet be refused there.
      if (!isCanonicalPoint(proof.C)) bad('funding proof C is not a canonical compressed point');
      if (proof.amount.toNumber() !== o.amount) bad('funding proof amount does not match its secret');
      if (!proof.dleq) bad('funding proof has no DLEQ proof');
      const A = keyset.keys[String(o.amount)] ?? bad(`keyset has no key for amount ${o.amount}`);
      let ok = false;
      try {
        ok = verifyDLEQProof_reblind(
          utf8ToBytes(o.secret),
          { e: hexToBytes(proof.dleq!.e), s: hexToBytes(proof.dleq!.s), r: o.blindingFactor },
          pointFromHex(proof.C),
          pointFromHex(A),
        );
      } catch {
        ok = false;
      }
      if (!ok) bad(`funding proof for amount ${o.amount} is not signed by the mint (DLEQ)`);
      return proof;
    });
  }

  /** Unblind the mint's signatures on the funding outputs (in fundingOutputs() order), checking DLEQs. */
  fundingProofsFromSignatures(sigs: SerializedBlindedSignature[], keyset: HasKeysetKeys = this.keyset): Proof[] {
    const outs = this.fundingOutputs();
    if (sigs.length !== outs.length) throw new SpilmanError('bad_signatures', 'wrong number of funding signatures');
    return outs.map((o, i) => this.unblind(o, sigs[i]!, keyset));
  }

  /**
   * Unblind one mint signature on a deterministic output; a DLEQ proof is
   * required and checked. A commitment output of a rerandomized channel needs
   * the close's `rerandomization_r` (from the swap response or NUT-07): the
   * mint signed `B + t(R)G`, so the DLEQ is checked against that point and
   * the proof unblinded with `r + t(R)` (its DLEQ then carries that `r`).
   */
  unblind(o: DeterministicOutput, sig: SerializedBlindedSignature | BlindSignatureJSON, keyset: HasKeysetKeys, randomness?: string): Proof {
    const s: SerializedBlindedSignature = { ...sig, amount: Amount.from(sig.amount) } as SerializedBlindedSignature;
    if (s.amount.toNumber() !== o.amount) throw new SpilmanError('bad_signatures', 'signature amount does not match the output');
    if (!s.dleq) throw new SpilmanError('bad_signatures', 'mint signature has no DLEQ proof');
    if (keyset.id !== s.id) throw new SpilmanError('bad_signatures', 'signature is from a different keyset than given');
    const issued = this.rerandomizedCommitment(o) ? this.issuedOutput(o, randomness, s.id) : this.outputData(o, s.id);
    try {
      return issued.toProof(s, keyset);
    } catch (e) {
      throw new SpilmanError('bad_signatures', `mint signature does not verify: ${(e as Error).message}`);
    }
  }

  /** Is `o` issued by a rerandomized close (a commitment output of a rerandomized channel)? Funding is always ordinary. */
  rerandomizedCommitment(o: DeterministicOutput): boolean {
    return this.rerandomized && o.context !== 'funding';
  }

  /**
   * The output as the mint issued it in a rerandomized close with randomness
   * `R`: point `B + t(R)G`, effective blinding factor `r + t(R)`, same secret.
   * Missing or malformed randomness, infinity and a zero effective scalar are
   * rejected, as the draft requires.
   */
  issuedOutput(o: DeterministicOutput, randomness: string | undefined, keysetId = this.params.keyset_id): OutputData {
    if (randomness === undefined) throw new SpilmanError('bad_randomness', 'a rerandomized close needs its rerandomization_r');
    parseRandomness(randomness);
    const t = outputTweak(randomness);
    const B_ = rerandomizePoint(o.B_, t);
    return new OutputData({ amount: Amount.from(o.amount), id: keysetId, B_ }, effectiveBlinding(o.blindingFactor, t), utf8ToBytes(o.secret), o.p2pk_e);
  }

  /** The point to query (NUT-09) for an output: as issued, i.e. `B + t(R)G` for a rerandomized commitment output. */
  issuedPoint(o: DeterministicOutput, randomness?: string): string {
    return this.rerandomizedCommitment(o) ? this.issuedOutput(o, randomness).blindedMessage.B_ : o.B_;
  }

  // ------------------------------------------------------------ SIG_ALL

  /**
   * The digest (hex) both parties sign for the commitment swap at `balance`,
   * funding proofs in canonical order: the NUT-11 SIG_ALL digest in ordinary
   * mode, the NUT-03 PR #463 tagged digest (over the original outputs) in
   * rerandomized mode. Neither depends on the output keyset ids.
   */
  commitmentDigest(orderedFunding: Pick<Proof, 'secret' | 'C'>[], balance: number): string {
    const outs = this.commitmentOutputs(balance).map((o) => this.blindedMessage(o));
    if (this.rerandomized) return rerandomizedSigAllDigest(orderedFunding, outs);
    return SigAll.computeDigests(orderedFunding, outs).v0;
  }

  /** The stage-1 secret key of one role: Alice's `data` key, Charlie's `pubkeys` key, or Alice's refund key. */
  stage1SecretKey(which: 'sender' | 'receiver' | 'refund', naturalSecretKeyHex: string): string {
    return tweakedSecretKey(naturalSecretKeyHex, this.scalars[which], this.stage1[which]);
  }

  signDigest(digest: string, stage1SecretKeyHex: string): string {
    return schnorrSignDigest(digest, stage1SecretKeyHex);
  }

  /** Is this the receiver's on the close at `balance`? (ordinary commitments) */
  verifyReceiverSignature(orderedFunding: Pick<Proof, 'secret' | 'C'>[], balance: number, signature: string): boolean {
    if (!/^[0-9a-f]{128}$/i.test(signature)) return false;
    return verifyDigest(signature, this.commitmentDigest(orderedFunding, balance), this.stage1.receiver);
  }
  verifySenderSignature(orderedFunding: Pick<Proof, 'secret' | 'C'>[], balance: number, signature: string): boolean {
    if (!/^[0-9a-f]{128}$/i.test(signature)) return false;
    return verifyDigest(signature, this.commitmentDigest(orderedFunding, balance), this.stage1.sender);
  }

  // ------------------------------------------------------------ stage 2

  /**
   * The secret key that spends one commitment proof of `role`. Uses the
   * proof's `p2pk_e` if present, else finds the deterministic output by its
   * secret (proofs restored without metadata).
   */
  commitmentSecretKey(proof: Pick<Proof, 'secret' | 'amount' | 'p2pk_e'>, role: Role, naturalSecretKeyHex: string): string {
    const amount = Amount.from(proof.amount).toNumber();
    const parsed = JSON.parse(proof.secret) as [string, { data: string }];
    let E = proof.p2pk_e;
    if (!E) {
      const max = Math.floor(this.params.funding_token_amount / amount);
      for (let i = 0; i <= max && !E; i++) {
        const o = this.output(role, amount, i);
        if (o.secret === proof.secret) E = o.p2pk_e;
      }
      if (!E) throw new SpilmanError('unknown_output', 'not a commitment output of this channel');
    }
    return stage2SecretKey(naturalSecretKeyHex, E, parsed[1].data);
  }

  /** Sign commitment proofs (SIG_INPUTS) for their stage-2 sweep. */
  signCommitmentProofs(proofs: Proof[], role: Role, naturalSecretKeyHex: string): Proof[] {
    return proofs.map((p) => {
      const signed = signP2PKProof({ ...p, witness: undefined }, this.commitmentSecretKey(p, role, naturalSecretKeyHex));
      // The mint takes the witness as a JSON string.
      return { ...signed, witness: typeof signed.witness === 'string' ? signed.witness : JSON.stringify(signed.witness) };
    });
  }
}

/** Is `hex` a valid secp256k1 point in canonical (lowercase, compressed) form? */
export function isCanonicalPoint(hex: unknown): hex is string {
  if (typeof hex !== 'string' || !/^0[23][0-9a-f]{64}$/.test(hex)) return false;
  try {
    return pointFromHex(hex).toHex(true) === hex;
  } catch {
    return false;
  }
}

/**
 * A mint signature on one of our own (non-deterministic) outputs, made into a
 * proof the same way as for channel outputs: matching amount and keyset, and
 * a NUT-12 DLEQ proof that must be present and verify.
 */
export function checkedProof(o: OutputData, sig: SerializedBlindedSignature | undefined, keyset: HasKeysetKeys): Proof {
  if (!sig) throw new SpilmanError('bad_signatures', 'the mint returned fewer signatures than outputs');
  if (Amount.from(sig.amount).toNumber() !== o.blindedMessage.amount.toNumber()) throw new SpilmanError('bad_signatures', 'signature amount does not match the output');
  if (!sig.dleq) throw new SpilmanError('bad_signatures', 'mint signature has no DLEQ proof');
  if (keyset.id !== sig.id) throw new SpilmanError('bad_signatures', 'signature is from a different keyset than given');
  try {
    return o.toProof(sig, keyset);
  } catch (e) {
    throw new SpilmanError('bad_signatures', `mint signature does not verify: ${(e as Error).message}`);
  }
}

/** The mint must answer a swap with exactly one signature per output. */
export function expectSignatures<T>(signatures: T[], n: number): T[] {
  if (signatures.length !== n) throw new SpilmanError('bad_signatures', `the mint returned ${signatures.length} signatures for ${n} outputs`);
  return signatures;
}

/** NUT-07 Y values for proofs (or secrets). */
export const proofY = (secret: string) => hashToCurve(utf8ToBytes(secret)).toHex(true);

export type FundingState = 'unspent' | 'spent' | 'pending' | 'mixed';

/**
 * NUT-07 on the funding, with the randomness a rerandomized close committed:
 * `randomness` is set when every funding proof is spent and reports the same
 * `rerandomization_r`; `inconsistent` when they are spent but report different
 * ones, or only some report one (recovery is then unresolved, as the draft
 * says). A spend without randomness is an ordinary swap: a refund, or an
 * ordinary-mode close. Randomness alone does not prove a two-party close
 * (Alice may refund with `rerandomize: true`).
 */
export async function checkFundingSpend(mint: Mint, funding: Pick<Proof, 'secret'>[]): Promise<{ state: FundingState; randomness?: string; inconsistent?: boolean }> {
  const Ys = funding.map((p) => proofY(p.secret));
  const { states } = await mint.check({ Ys });
  const byY = new Map(states.map((s) => [s.Y, s as { state: string; rerandomization_r?: unknown }]));
  const got = Ys.map((y) => byY.get(y));
  if (got.some((s) => s === undefined)) return { state: 'mixed' };
  if (got.every((s) => s!.state === 'UNSPENT')) return { state: 'unspent' };
  if (!got.every((s) => s!.state === 'SPENT')) return { state: got.some((s) => s!.state === 'PENDING') ? 'pending' : 'mixed' };
  const rs = new Set(got.map((s) => s!.rerandomization_r ?? null));
  if (rs.size !== 1) return { state: 'spent', inconsistent: true };
  const r = [...rs][0];
  if (r === null) return { state: 'spent' };
  try {
    parseRandomness(r);
  } catch {
    return { state: 'spent', inconsistent: true };
  }
  return { state: 'spent', randomness: r as string };
}

/** NUT-07: are all the funding proofs unspent, all spent, or something in between? */
export async function checkFundingState(mint: Mint, funding: Pick<Proof, 'secret'>[]): Promise<FundingState> {
  const Ys = funding.map((p) => proofY(p.secret));
  const { states } = await mint.check({ Ys });
  const byY = new Map(states.map((s) => [s.Y, s.state]));
  const got = Ys.map((y) => byY.get(y));
  if (got.some((s) => s === undefined)) return 'mixed';
  if (got.every((s) => s === 'SPENT')) return 'spent';
  if (got.every((s) => s === 'UNSPENT')) return 'unspent';
  if (got.some((s) => s === 'PENDING')) return 'pending';
  return 'mixed';
}
