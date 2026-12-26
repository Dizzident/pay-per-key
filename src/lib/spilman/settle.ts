/**
 * Mint operations both parties use: the stage-2 sweep of commitment proofs,
 * and NUT-09 restore of deterministic outputs.
 */
import { keysetRefused } from '../keysets.ts';
import { Amount, OutputData, signP2PKProof, type Proof, type SerializedBlindedMessage, type SerializedOutputData, type Wallet } from '@cashu/cashu-ts';
import { SpilmanError } from './params.ts';
import { checkedProof, expectSignatures, type DeterministicOutput, type KeysetInfo, type Role, type SpilmanChannel } from './channel.ts';

/** Public keyset data the receiver trusts, tied to its mint. */
export interface TrustedKeyset extends KeysetInfo {
  mint: string;
  final_expiry?: number;
}

/**
 * Does the wallet's mint advertise NUT-03 PR #463 mint-rerandomized swaps
 * (`nuts["3"].rerandomize === true` in NUT-06 info)? False if absent, or if
 * the mint info is not loaded.
 */
export function mintSupportsRerandomize(wallet: Wallet): boolean {
  try {
    const nut3 = (wallet.getMintInfo().nuts as Record<string, unknown>)['3'] as { rerandomize?: unknown } | undefined;
    return nut3?.rerandomize === true;
  } catch {
    return false;
  }
}

/** Read a keyset's public data from a loaded cashu-ts wallet (for a caller that trusts this mint). */
export function keysetInfoFromWallet(wallet: Wallet, id?: string): TrustedKeyset {
  const k = wallet.getKeyset(id);
  const keys: Record<string, string> = Object.fromEntries(Object.entries(k.keys).map(([a, pk]) => [String(a), pk]));
  return {
    mint: wallet.mint.mintUrl,
    id: k.id,
    unit: k.unit,
    input_fee_ppk: k.fee,
    keys,
    active: k.isActive,
    ...(k.expiry !== undefined && { final_expiry: k.expiry }),
    ...(mintSupportsRerandomize(wallet) && { rerandomize: true }),
  };
}

/**
 * The keyset for new wallet outputs (sweeps, refunds): always the wallet's
 * own, the one it pays tokens in. The draft recommends the channel's while it
 * is active; but a channel's keyset is the other party's choice too, and
 * change in a keyset few wallets use would be recognised wherever it is
 * spent (test/linkability.test.ts, "two keysets").
 */
export function outputKeysetId(wallet: Wallet, _channel?: SpilmanChannel): string {
  return wallet.keysetId;
}

/**
 * Fresh random outputs for sweeping `proofs` (their value less the input
 * fee). Persist them (OutputData.serialize) before the swap: if its answer is
 * lost, restoreOwnOutputs() gets the proofs back.
 */
export function sweepOutputsFor(wallet: Wallet, channel: SpilmanChannel | undefined, proofs: Proof[]): OutputData[] {
  const total = proofs.reduce((s, p) => s + p.amount.toNumber(), 0);
  const fee = wallet.getFeesForProofs(proofs).toNumber();
  if (total <= fee) throw new SpilmanError('dust', `commitment proofs worth ${total} do not cover the ${fee} fee to sweep them`);
  return OutputData.createRandomData(total - fee, wallet.getKeyset(outputKeysetId(wallet, channel)));
}

/**
 * Stage 2: swap one party's commitment proofs into fresh wallet proofs, each
 * input signed with its per-proof NUT-28 key. Pass the `outputs` you
 * persisted beforehand (sweepOutputsFor); without them, random outputs are
 * made here and a lost answer loses the money. The mint's input fee comes
 * out of the swept value.
 */
export async function sweepCommitmentProofs(
  wallet: Wallet,
  channel: SpilmanChannel,
  role: Role,
  naturalSecretKeyHex: string,
  proofs: Proof[],
  outputs?: OutputData[],
): Promise<Proof[]> {
  if (!proofs.length) return [];
  return swapSigned(wallet, proofs, channel.signCommitmentProofs(proofs, role, naturalSecretKeyHex), outputs ?? sweepOutputsFor(wallet, channel, proofs));
}

/**
 * Stage 2 without the channel: swap commitment proofs into `outputs`, each
 * input signed with its own key (`keys[i]`, the key that spends `proofs[i]`:
 * SpilmanChannel.commitmentSecretKey, worked out while the channel was
 * known). For change kept for a later sweep with nothing of its channel
 * (ChannelPayer, state 'change'). Persist `outputs` before the swap, as for
 * sweepCommitmentProofs.
 */
export async function sweepWithKeys(wallet: Wallet, proofs: Proof[], keys: string[], outputs: OutputData[]): Promise<Proof[]> {
  if (!proofs.length) return [];
  if (keys.length !== proofs.length) throw new SpilmanError('bad_state', `${keys.length} keys for ${proofs.length} proofs`);
  const signed = proofs.map((p, i) => {
    const s = signP2PKProof({ ...p, witness: undefined }, keys[i]!);
    // The mint takes the witness as a JSON string.
    return { ...s, witness: typeof s.witness === 'string' ? s.witness : JSON.stringify(s.witness) };
  });
  return swapSigned(wallet, proofs, signed, outputs);
}

/** The swap of a sweep: `signed` (the inputs, `proofs` with their witnesses) for `outs`, which must total their value less the input fee. */
async function swapSigned(wallet: Wallet, proofs: Proof[], signed: Proof[], outs: OutputData[]): Promise<Proof[]> {
  const total = proofs.reduce((s, p) => s + p.amount.toNumber(), 0);
  const fee = wallet.getFeesForProofs(proofs).toNumber();
  const outTotal = outs.reduce((s, o) => s + o.blindedMessage.amount.toNumber(), 0);
  if (outTotal !== total - fee) throw new SpilmanError('bad_outputs', `sweep outputs must total ${total - fee}, not ${outTotal}`);
  const { signatures } = await wallet.mint.swap({ inputs: signed, outputs: outs.map((o) => o.blindedMessage) });
  expectSignatures(signatures, outs.length);
  return outs.map((o, i) => checkedProof(o, signatures[i], wallet.getKeyset(signatures[i]!.id)));
}

/**
 * NUT-09 for outputs we made ourselves and persisted (refund or sweep
 * outputs): the proofs if the mint signed all of them, undefined if it signed
 * none, and an error if only some (which a single swap cannot produce).
 */
export async function restoreOwnOutputs(wallet: Wallet, serialized: SerializedOutputData[]): Promise<Proof[] | undefined> {
  if (!serialized.length) return [];
  const outs = serialized.map((o) => OutputData.deserialize(o));
  const res = await wallet.mint.restore({ outputs: outs.map((o) => o.blindedMessage) });
  if (!res.outputs.length) return undefined;
  const byB = new Map(res.outputs.map((o, i) => [o.B_, res.signatures[i]!]));
  if (outs.some((o) => !byB.has(o.blindedMessage.B_))) throw new SpilmanError('bad_restore', 'the mint signed only some of these outputs');
  return Promise.all(
    outs.map(async (o) => {
      const sig = byB.get(o.blindedMessage.B_)!;
      await keysFor(wallet, [sig.id]);
      return checkedProof(o, sig, wallet.getKeyset(sig.id));
    }),
  );
}

/** The keys to unblind signatures of these keysets, one newer than this wallet's last look among them. */
export const keysFor = (wallet: Wallet, ids: string[]): Promise<unknown> =>
  wallet
    .ensureOperableKeysets(ids)
    .catch(() => wallet.loadMint(true).then(() => wallet.ensureOperableKeysets(ids)))
    .catch(() => undefined);

/**
 * A swap into outputs that are saved before it is sent (`saved`, if an
 * earlier try left some), so that a lost answer can be fetched again. If the
 * mint has changed its keyset since they were made it will never sign them:
 * once it has said that it did not before, others take their place.
 */
export async function swapSaved(wallet: Wallet, saved: SerializedOutputData[] | undefined, o: { make: () => OutputData[]; save: (outputs: SerializedOutputData[]) => unknown; swap: (outputs: OutputData[]) => Promise<Proof[]> }): Promise<Proof[]> {
  let outs = saved?.map((x) => OutputData.deserialize(x));
  for (let again = false; ; again = true) {
    if (!outs) {
      outs = o.make();
      await o.save(outs.map((x) => OutputData.serialize(x)));
    }
    try {
      return await o.swap(outs);
    } catch (e) {
      if (again || !keysetRefused(e)) throw e;
      const orThrow = () => {
        throw e;
      };
      const done = await restoreOwnOutputs(wallet, outs.map((x) => OutputData.serialize(x))).catch(orThrow);
      if (done) return done;
      await wallet.loadMint(true).catch(orThrow);
      outs = undefined;
    }
  }
}

/**
 * Which of these blinded messages the mint has already signed (NUT-09,
 * read-only): their `B_`, in requests of at most `batch` outputs.
 */
export async function signedOutputPoints(wallet: Wallet, outputs: SerializedBlindedMessage[], batch = 100): Promise<Set<string>> {
  const signed = new Set<string>();
  for (let i = 0; i < outputs.length; i += batch) for (const o of (await wallet.mint.restore({ outputs: outputs.slice(i, i + batch) })).outputs) signed.add(o.B_);
  return signed;
}

/**
 * How many of these blinded messages the mint has already signed (NUT-09,
 * read-only), in requests of at most `batch` outputs.
 */
export async function countSignedOutputs(wallet: Wallet, outputs: SerializedBlindedMessage[], batch = 100): Promise<number> {
  let n = 0;
  for (let i = 0; i < outputs.length; i += batch) n += (await wallet.mint.restore({ outputs: outputs.slice(i, i + batch) })).outputs.length;
  return n;
}

/**
 * NUT-09: ask the mint for its signatures on these deterministic outputs.
 * Returns, per output, the unblinded proof (signature and DLEQ checked against
 * the keyset that actually signed it) or undefined if the mint has none.
 * Commitment outputs of a rerandomized channel are queried at the points the
 * close issued, `B + t(R)G`, which needs that close's `randomness` (NUT-07,
 * checkFundingSpend).
 */
export async function restoreOutputs(wallet: Wallet, channel: SpilmanChannel, outputs: DeterministicOutput[], randomness?: string): Promise<(Proof | undefined)[]> {
  if (!outputs.length) return [];
  const points = outputs.map((o) => channel.issuedPoint(o, randomness));
  const res = await wallet.mint.restore({ outputs: outputs.map((o, i) => ({ ...channel.blindedMessage(o), B_: points[i]! })) });
  const byB = new Map(res.outputs.map((o, i) => [o.B_, { out: o, sig: res.signatures[i]! }]));
  const result: (Proof | undefined)[] = [];
  for (const [i, o] of outputs.entries()) {
    const hit = byB.get(points[i]!);
    if (!hit) {
      result.push(undefined);
      continue;
    }
    if (Amount.from(hit.out.amount).toNumber() !== o.amount) throw new SpilmanError('bad_restore', 'mint restored an output with another amount');
    await keysFor(wallet, [hit.sig.id]);
    result.push(channel.unblind(o, hit.sig, wallet.getKeyset(hit.sig.id), randomness));
  }
  return result;
}

/**
 * The draft's discovery loop: for each denomination (within the per-output
 * maximum and the most this role could hold), restore indices 0, 1, 2, ...
 * until the mint reports one absent. Queries in batches of `batch` indices.
 * A rerandomized channel needs the close's `randomness` (see restoreOutputs).
 */
export async function discoverOutputs(wallet: Wallet, channel: SpilmanChannel, role: Role, randomness?: string, batch = 16): Promise<Proof[]> {
  const most = channel.rules.valueAfterFees(channel.params.funding_token_amount);
  const found: Proof[] = [];
  for (const amount of channel.rules.available.filter((a) => a <= most)) {
    const maxIndex = Math.floor(most / amount);
    let absent = false;
    for (let start = 0; start < maxIndex && !absent; start += batch) {
      const outs = Array.from({ length: Math.min(batch, maxIndex - start) }, (_, k) => channel.output(role, amount, start + k));
      for (const p of await restoreOutputs(wallet, channel, outs, randomness)) {
        if (!p) {
          absent = true;
          break;
        }
        found.push(p);
      }
    }
  }
  return found.sort((a, b) => a.amount.toNumber() - b.amount.toNumber());
}
