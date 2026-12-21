/**
 * One-way payment channels on Cashu (after the "Offline Spilman channel" draft,
 * cashubtc/nuts PR #296), so that paying per segment costs the mint nothing.
 *
 *   open   The viewer (sender) locks `funding` ecash 2-of-2 to itself and the
 *          creator (receiver), SIG_ALL, refundable to the viewer after `expiry`.
 *          One mint swap. The creator checks it offline (DLEQ + lock), with no
 *          mint call.
 *   pay    For each segment the viewer signs a commitment: a swap of the whole
 *          funding token into outputs worth `balance` to the creator and the
 *          rest back to the viewer. Only the creator can add the second
 *          signature, so only the creator can execute it. No mint call: the key
 *          server checks one Schnorr signature and stores one number per channel.
 *   close  The creator co-signs the latest (largest) commitment and swaps it at
 *          the mint: one swap, whatever the number of payments. The viewer can
 *          recover its change from the mint (NUT-09) even if the creator vanishes
 *          after closing, and can reclaim everything after `expiry` if the
 *          creator never closes.
 *
 * Every output of every commitment is derived deterministically from a secret
 * that only the two parties share (ECDH), so the receiver can rebuild and check
 * the exact transaction the sender signed, and either party can unblind the
 * mint's signatures after the close.
 *
 * Simplifications against the draft, noted in docs/CHANNELS.md: plain (not
 * NUT-28 blinded) pubkeys, binary amount splits only, no MuSig2 cooperative path.
 */
import { secp256k1, schnorr } from '@noble/curves/secp256k1.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  Amount,
  OutputData,
  SigAll,
  blindMessage,
  verifyMintSignatures,
  type P2PKOptions,
  type Proof,
  type SerializedBlindedMessage,
  type SerializedBlindedSignature,
  type Wallet,
} from '@cashu/cashu-ts';
import { canonicalJson } from './canonical.ts';

const N = secp256k1.Point.CURVE().n;

export interface ChannelParams {
  v: 1;
  mint: string;
  unit: string;
  /** Keyset of the funding proofs and of every commitment output. */
  keysetId: string;
  /** The keyset's input fee (parts per thousand per proof), fixed at open. */
  feePpk: number;
  /** Viewer's key: signs commitments. Compressed secp256k1, hex. */
  sender: string;
  /** Viewer's refund key (spends alone after expiry). */
  refund: string;
  /** Creator's key (the key server's). */
  receiver: string;
  /** Most the receiver can be paid, net of its own sweep fee. */
  capacity: number;
  /** Unix seconds. After this the sender can take the funding back alone. */
  expiry: number;
  /** Random, so two channels with the same terms differ. */
  salt: string;
}

/** What a key server publishes about the channels it accepts (GET /channel/info). */
export interface ChannelOffer {
  receiver: string;
  mint: string;
  unit: string;
  keysetId: string;
  feePpk: number;
  /** Shortest and longest channel lifetime the receiver accepts, in seconds. */
  minLifetime: number;
  maxLifetime: number;
  maxCapacity: number;
}

// ---------------------------------------------------------------- amounts and fees

/** Binary split, largest first (one proof per power of two). */
export function splitAmount(x: number): number[] {
  const out: number[] = [];
  for (let bit = 2 ** Math.floor(Math.log2(Math.max(x, 1))); x > 0 && bit >= 1; bit /= 2) {
    if (x >= bit) {
      out.push(bit);
      x -= bit;
    }
  }
  return out;
}

/** Fee the mint charges to spend `inputs` proofs: rounded up to a whole unit per swap. */
export const swapFee = (feePpk: number, inputs: number) => Math.ceil((feePpk * inputs) / 1000);

/** Value of a binary-split amount once it has been swapped again. */
export const valueAfterSweep = (feePpk: number, x: number) => x - swapFee(feePpk, splitAmount(x).length);

/** Smallest gross amount worth at least `net` after sweeping. */
export function grossFor(feePpk: number, net: number): number {
  if (net <= 0) return 0;
  let x = net;
  while (valueAfterSweep(feePpk, x) < net) x++;
  return x;
}

/** The funding token's total: enough to pay `capacity` net after both swaps. */
export const fundingAmount = (p: Pick<ChannelParams, 'feePpk' | 'capacity'>) => grossFor(p.feePpk, grossFor(p.feePpk, p.capacity));

/** How the funding splits at a given balance: gross outputs to each side, and the close fee. */
export function allocation(p: ChannelParams, balance: number) {
  const funding = fundingAmount(p);
  const closeFee = swapFee(p.feePpk, splitAmount(funding).length);
  const receiver = grossFor(p.feePpk, balance);
  const sender = funding - closeFee - receiver;
  if (balance < 0 || balance > p.capacity || sender < 0) throw new Error(`balance ${balance} outside the channel (capacity ${p.capacity})`);
  return { funding, closeFee, receiver, sender };
}

// ---------------------------------------------------------------- identities and secrets

export const channelId = (p: ChannelParams) => bytesToHex(sha256(utf8ToBytes(canonicalJson(p))));

/** The P2PK lock of every funding proof. */
export function fundingLock(p: ChannelParams): P2PKOptions {
  return {
    pubkey: [p.sender, p.receiver],
    requiredSignatures: 2,
    locktime: p.expiry,
    refundKeys: [p.refund],
    sigFlag: 'SIG_ALL',
  };
}

/** Secret only the two parties can compute: ECDH(sender, receiver) bound to the channel. */
export function sharedSecret(p: ChannelParams, mySk: string): Uint8Array {
  const other = secpPub(mySk) === p.sender ? p.receiver : p.sender;
  const point = secp256k1.getSharedSecret(hexToBytes(mySk), hexToBytes(other), true);
  return hmac(sha256, point.slice(1), utf8ToBytes(`ppk-channel/v1/${channelId(p)}`));
}

export const secpPub = (sk: string) => bytesToHex(secp256k1.getPublicKey(hexToBytes(sk), true));

type Role = 'receiver' | 'sender';

/**
 * The commitment output for (role, amount): P2PK-locked to its owner, with a
 * nonce and blinding factor both parties derive. With binary splits each
 * amount appears at most once per side, so (role, amount) identifies it.
 */
function commitmentOutput(p: ChannelParams, secret: Uint8Array, role: Role, amount: number): OutputData {
  const label = `${role}/${amount}`;
  const nonce = bytesToHex(hmac(sha256, secret, utf8ToBytes(`nonce/${label}`)));
  const owner = role === 'receiver' ? p.receiver : p.sender;
  const secretStr = JSON.stringify(['P2PK', { nonce, data: owner, tags: [] }]);
  for (let ctr = 0; ; ctr++) {
    const r = BigInt('0x' + bytesToHex(hmac(sha256, secret, utf8ToBytes(`r/${label}/${ctr}`)))) % N;
    if (r === 0n) continue;
    const blinded = blindMessage(utf8ToBytes(secretStr), r);
    return new OutputData({ amount: Amount.from(amount), id: p.keysetId, B_: blinded.B_.toHex(true) }, r, utf8ToBytes(secretStr));
  }
}

// ---------------------------------------------------------------- commitments

/**
 * Both parties hold one of these per channel. It caches every output it has
 * built (at most one per power of two per side), so checking a payment costs
 * one hash and one Schnorr verification.
 */
export class Commitments {
  private readonly outputs = new Map<string, OutputData>();
  readonly id: string;
  readonly inputs: Proof[];

  constructor(
    readonly params: ChannelParams,
    funding: Proof[],
    private readonly secret: Uint8Array,
  ) {
    this.id = channelId(params);
    // Inputs in a fixed order, so both sides sign the same message.
    this.inputs = [...funding].sort((a, b) => a.amount.toNumber() - b.amount.toNumber() || (a.secret < b.secret ? -1 : 1));
  }

  private output(role: Role, amount: number) {
    const k = `${role}/${amount}`;
    let o = this.outputs.get(k);
    if (!o) this.outputs.set(k, (o = commitmentOutput(this.params, this.secret, role, amount)));
    return o;
  }

  /** The outputs of the commitment at `balance`, in the order the mint sees them (sorted by amount, then B_). */
  outputsAt(balance: number): { role: Role; data: OutputData }[] {
    const a = allocation(this.params, balance);
    const list = [
      ...splitAmount(a.receiver).map((amt) => ({ role: 'receiver' as Role, data: this.output('receiver', amt) })),
      ...splitAmount(a.sender).map((amt) => ({ role: 'sender' as Role, data: this.output('sender', amt) })),
    ];
    const amt = (x: { data: OutputData }) => x.data.blindedMessage.amount.toNumber();
    return list.sort((x, y) => amt(x) - amt(y) || (x.data.blindedMessage.B_ < y.data.blindedMessage.B_ ? -1 : 1));
  }

  /** The SIG_ALL digest of the commitment at `balance` (what both parties sign, what the mint checks). */
  digest(balance: number): string {
    const outs: SerializedBlindedMessage[] = this.outputsAt(balance).map((o) => o.data.blindedMessage);
    return SigAll.computeDigests(this.inputs, outs).v0;
  }

  sign(balance: number, sk: string): string {
    return SigAll.signDigest(this.digest(balance), sk);
  }

  /**
   * A short code binding one key request to the balance it is paid from. When
   * one signature prepays several keys ("signing ahead"), each later request
   * carries this instead of a new signature: one HMAC instead of one Schnorr
   * check, and only the two parties can compute it, so a copied header cannot
   * spend the viewer's credit on other keys.
   */
  requestCode(path: string, balance: number): string {
    return bytesToHex(hmac(sha256, this.secret, utf8ToBytes(`ppk-key-request/${path}/${balance}`))).slice(0, 32);
  }

  verify(balance: number, sig: string, pubkey = this.params.sender): boolean {
    try {
      return schnorr.verify(hexToBytes(sig), hexToBytes(this.digest(balance)), hexToBytes(pubkey).slice(1));
    } catch {
      return false;
    }
  }

  /** Every output the sender could own after a close (for NUT-09 recovery). */
  allSenderOutputs(): OutputData[] {
    const max = allocation(this.params, 0).sender;
    return splitAmount(2 ** Math.floor(Math.log2(Math.max(max, 1))) * 2 - 1).filter((a) => a <= max).map((a) => this.output('sender', a));
  }

  /**
   * Execute the commitment at `balance` with both signatures (receiver side).
   * Returns each side's proofs (still P2PK-locked to their owners) and the
   * mint's signatures on the sender's outputs, which the sender can unblind.
   */
  async close(wallet: Wallet, balance: number, senderSig: string, receiverSk: string) {
    const outs = this.outputsAt(balance);
    const sig = SigAll.signDigest(this.digest(balance), receiverSk);
    const inputs = this.inputs.map((p, i) => ({ ...p, witness: i === 0 ? JSON.stringify({ signatures: [senderSig, sig] }) : undefined }));
    const { signatures } = await wallet.mint.swap({ inputs, outputs: outs.map((o) => o.data.blindedMessage) });
    const keyset = wallet.getKeyset(this.params.keysetId);
    const receiver: Proof[] = [];
    const sender: { amount: number; sig: SerializedBlindedSignature }[] = [];
    outs.forEach((o, i) => {
      if (o.role === 'receiver') receiver.push(o.data.toProof(signatures[i]!, keyset));
      else sender.push({ amount: o.data.blindedMessage.amount.toNumber(), sig: signatures[i]! });
    });
    return { receiver, sender };
  }

  /** Every output the receiver could own after a close (for NUT-09 recovery). */
  allReceiverOutputs(): OutputData[] {
    const max = allocation(this.params, this.params.capacity).receiver;
    return splitAmount(2 ** Math.floor(Math.log2(Math.max(max, 1))) * 2 - 1).filter((a) => a <= max).map((a) => this.output('receiver', a));
  }

  /**
   * Receiver, after a close whose result it did not keep (a crash between the
   * mint's answer and saving it): ask the mint which of our possible outputs
   * it signed, and unblind them (still locked to the receiver key).
   */
  async recoverReceiver(wallet: Wallet): Promise<Proof[]> {
    const candidates = this.allReceiverOutputs();
    const res = await wallet.mint.restore({ outputs: candidates.map((o) => o.blindedMessage) });
    const keyset = wallet.getKeyset(this.params.keysetId);
    return res.outputs.map((out, i) => candidates.find((c) => c.blindedMessage.B_ === out.B_)!.toProof(res.signatures[i]!, keyset));
  }

  /** Sender: turn the mint's signatures on our outputs into proofs (locked to `sender`). */
  unblindSender(wallet: Wallet, sigs: { amount: number; sig: SerializedBlindedSignature }[]): Proof[] {
    const keyset = wallet.getKeyset(this.params.keysetId);
    // Signatures that came over JSON carry plain-number amounts.
    return sigs.map((s) => this.output('sender', s.amount).toProof({ ...s.sig, amount: Amount.from(s.sig.amount as never) }, keyset));
  }

  /**
   * Sender, after a close it may not have been told about: ask the mint which
   * of our possible outputs it signed (NUT-09 restore) and unblind them.
   */
  async recoverSender(wallet: Wallet): Promise<Proof[]> {
    const candidates = this.allSenderOutputs();
    const res = await wallet.mint.restore({ outputs: candidates.map((o) => o.blindedMessage) });
    const keyset = wallet.getKeyset(this.params.keysetId);
    return res.outputs.map((out, i) => {
      const o = candidates.find((c) => c.blindedMessage.B_ === out.B_)!;
      return o.toProof(res.signatures[i]!, keyset);
    });
  }
}

// ---------------------------------------------------------------- opening, checking, refunding

export interface FundingWallet {
  readonly mintUrl: string;
  readonly unit: string;
  readonly wallet: Wallet;
  lockOut(amount: number, lock: P2PKOptions, denoms?: number[]): Promise<Proof[]>;
}

/** Everything the viewer must keep to use, close or refund a channel. Losing the keys loses the money. */
export interface SenderChannel {
  params: ChannelParams;
  funding: Proof[];
  senderSk: string;
  refundSk: string;
  /** Latest balance signed over to the receiver. */
  balance: number;
  sig?: string;
}

const randomSk = () => bytesToHex(secp256k1.utils.randomSecretKey());

/** Lock the funding in one mint swap. Returns the channel state the sender keeps. */
export async function openChannel(w: FundingWallet, offer: ChannelOffer, opts: { capacity: number; lifetime: number }): Promise<SenderChannel> {
  if (offer.mint.replace(/\/$/, '') !== w.mintUrl.replace(/\/$/, '') || offer.unit !== w.unit) throw new Error('the key server takes another mint or unit');
  const keyset = w.wallet.getKeyset(offer.keysetId);
  if (keyset.fee !== offer.feePpk) throw new Error('the key server quotes a different fee than the mint');
  const senderSk = randomSk();
  const refundSk = randomSk();
  const params: ChannelParams = {
    v: 1,
    mint: offer.mint,
    unit: offer.unit,
    keysetId: offer.keysetId,
    feePpk: offer.feePpk,
    sender: secpPub(senderSk),
    refund: secpPub(refundSk),
    receiver: offer.receiver,
    capacity: Math.min(opts.capacity, offer.maxCapacity),
    expiry: Math.floor(Date.now() / 1000) + Math.min(Math.max(opts.lifetime, offer.minLifetime), offer.maxLifetime),
    salt: bytesToHex(secp256k1.utils.randomSecretKey().slice(0, 16)),
  };
  const amount = fundingAmount(params);
  const funding = await w.lockOut(amount, fundingLock(params), splitAmount(amount));
  if (funding.some((p) => p.id !== params.keysetId)) throw new Error('the mint funded the channel from another keyset');
  return { params, funding, senderSk, refundSk, balance: 0 };
}

export const commitmentsFor = (c: Pick<SenderChannel, 'params' | 'funding' | 'senderSk'>) => new Commitments(c.params, c.funding, sharedSecret(c.params, c.senderSk));

/**
 * Sender: sign over `balance` and encode it for the X-PPK-Channel header. With
 * `path`, the header also carries the request code for that key URL path.
 */
export function payHeader(c: SenderChannel, cm: Commitments, balance: number, path?: string): string {
  if (balance !== c.balance || !c.sig) c.sig = cm.sign(balance, c.senderSk);
  c.balance = balance;
  return `${cm.id}.${balance}.${c.sig}${path ? `.${cm.requestCode(path, balance)}` : ''}`;
}

export function parsePayHeader(h: string): { id: string; balance: number; sig: string; code?: string } | undefined {
  const m = /^([0-9a-f]{64})\.(\d+)\.([0-9a-f]{128})(?:\.([0-9a-f]{32}))?$/.exec(h);
  return m ? { id: m[1]!, balance: Number(m[2]), sig: m[3]!, code: m[4] } : undefined;
}

export type FundingCheck = { ok: true; commitments: Commitments } | { ok: false; reason: string };

/**
 * Receiver, offline: is this a channel we can safely accept payments on? The
 * funding must be signed by the mint (DLEQ), locked 2-of-2 to the sender and
 * us with SIG_ALL so the sender cannot spend it alone, and not refundable
 * until well after we can close.
 */
export async function checkFunding(
  wallet: Wallet,
  params: ChannelParams,
  funding: Proof[],
  opts: { receiverSk: string; offer: ChannelOffer; now?: number },
): Promise<FundingCheck> {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const o = opts.offer;
  if (params.v !== 1) return { ok: false, reason: 'unknown channel version' };
  if (params.receiver !== o.receiver || secpPub(opts.receiverSk) !== o.receiver) return { ok: false, reason: 'channel is for another receiver' };
  if (params.mint.replace(/\/$/, '') !== o.mint.replace(/\/$/, '') || params.unit !== o.unit || params.keysetId !== o.keysetId || params.feePpk !== o.feePpk)
    return { ok: false, reason: 'channel uses another mint, unit, keyset or fee' };
  if (!(params.capacity > 0 && params.capacity <= o.maxCapacity)) return { ok: false, reason: 'capacity out of range' };
  if (params.expiry < now + o.minLifetime || params.expiry > now + o.maxLifetime + 300) return { ok: false, reason: 'expiry out of range' };
  for (const k of [params.sender, params.refund]) if (!/^0[23][0-9a-f]{64}$/.test(k)) return { ok: false, reason: 'malformed sender key' };
  if (params.refund === params.sender || params.refund === params.receiver) return { ok: false, reason: 'refund key must be separate' };

  const want = splitAmount(fundingAmount(params)).sort((a, b) => a - b);
  const got = funding.map((p) => p.amount.toNumber()).sort((a, b) => a - b);
  if (canonicalJson(want) !== canonicalJson(got)) return { ok: false, reason: 'funding amounts do not match the channel' };
  if (new Set(funding.map((p) => p.secret)).size !== funding.length) return { ok: false, reason: 'duplicate funding proofs' };
  for (const p of funding) {
    if (p.id !== params.keysetId) return { ok: false, reason: 'funding from another keyset' };
    let kind: string, s: { data: string; tags?: string[][] };
    try {
      [kind, s] = JSON.parse(p.secret) as [string, { data: string; tags?: string[][] }];
    } catch {
      return { ok: false, reason: 'funding secret is not a P2PK secret' };
    }
    const tags = Object.fromEntries((s.tags ?? []).map((t) => [t[0], t.slice(1)]));
    const expected = {
      pubkeys: [params.receiver],
      n_sigs: ['2'],
      locktime: [String(params.expiry)],
      refund: [params.refund],
      sigflag: ['SIG_ALL'],
    };
    if (kind !== 'P2PK' || s.data !== params.sender) return { ok: false, reason: 'funding not locked to the sender' };
    // Exactly these conditions: anything else could let one party spend alone.
    const extra = Object.keys(tags).filter((k) => !(k in expected));
    if (extra.length || canonicalJson(Object.fromEntries(Object.keys(expected).map((k) => [k, tags[k]]))) !== canonicalJson(expected))
      return { ok: false, reason: 'funding lock is not the channel lock' };
  }
  const { invalid } = await verifyMintSignatures(funding, (id) => wallet.getKeyset(id), { require: true });
  if (invalid.length) return { ok: false, reason: 'funding not signed by the mint (DLEQ)' };
  return { ok: true, commitments: new Commitments(params, funding, sharedSecret(params, opts.receiverSk)) };
}

/** Sender, after expiry: take the whole funding back with the refund key alone. */
export async function refundChannel(wallet: Wallet, c: SenderChannel): Promise<Proof[]> {
  const keyset = wallet.getKeyset(c.params.keysetId);
  const inputs = [...c.funding];
  const amount = inputs.reduce((s, p) => s + p.amount.toNumber(), 0) - swapFee(c.params.feePpk, inputs.length);
  const outs = OutputData.createRandomData(amount, keyset);
  const digest = SigAll.computeDigests(inputs, outs.map((o) => o.blindedMessage)).v0;
  const signed = inputs.map((p, i) => ({ ...p, witness: i === 0 ? JSON.stringify({ signatures: [SigAll.signDigest(digest, c.refundSk)] }) : undefined }));
  const { signatures } = await wallet.mint.swap({ inputs: signed, outputs: outs.map((o) => o.blindedMessage) });
  return outs.map((o, i) => o.toProof(signatures[i]!, keyset));
}
