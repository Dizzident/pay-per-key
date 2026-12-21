/**
 * Mint operations both parties use: the stage-2 sweep of commitment proofs,
 * and NUT-09 restore of deterministic outputs.
 */
import { Amount, OutputData, type Proof, type Wallet } from '@cashu/cashu-ts';
import { SpilmanError } from './params.ts';
import type { DeterministicOutput, KeysetInfo, Role, SpilmanChannel } from './channel.ts';

/** Public keyset data the receiver trusts, tied to its mint. */
export interface TrustedKeyset extends KeysetInfo {
  mint: string;
  final_expiry?: number;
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
  };
}

/** The keyset for new wallet outputs: the channel's while it is active (as the draft recommends), else the wallet's. */
export function outputKeysetId(wallet: Wallet, channel: SpilmanChannel): string {
  try {
    if (wallet.getKeyset(channel.params.keyset_id).isActive) return channel.params.keyset_id;
  } catch {
    /* unknown to this wallet */
  }
  return wallet.keysetId;
}

/**
 * Stage 2: swap one party's commitment proofs into fresh wallet proofs, each
 * input signed with its per-proof NUT-28 key. By default the new outputs are
 * random (private to this wallet, never shared channel data); pass `outputs`
 * to use your own (e.g. NUT-13 deterministic ones from your seed). The mint's
 * input fee comes out of the swept value.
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
  const signed = channel.signCommitmentProofs(proofs, role, naturalSecretKeyHex);
  const total = proofs.reduce((s, p) => s + p.amount.toNumber(), 0);
  const fee = wallet.getFeesForProofs(proofs).toNumber();
  if (total <= fee) throw new SpilmanError('dust', `commitment proofs worth ${total} do not cover the ${fee} fee to sweep them`);
  const keyset = wallet.getKeyset(outputKeysetId(wallet, channel));
  const outs = outputs ?? OutputData.createRandomData(total - fee, keyset);
  const outTotal = outs.reduce((s, o) => s + o.blindedMessage.amount.toNumber(), 0);
  if (outTotal !== total - fee) throw new SpilmanError('bad_outputs', `sweep outputs must total ${total - fee}, not ${outTotal}`);
  const { signatures } = await wallet.mint.swap({ inputs: signed, outputs: outs.map((o) => o.blindedMessage) });
  return outs.map((o, i) => o.toProof(signatures[i]!, wallet.getKeyset(signatures[i]!.id)));
}

/**
 * NUT-09: ask the mint for its signatures on these deterministic outputs.
 * Returns, per output, the unblinded proof (signature and DLEQ checked against
 * the keyset that actually signed it) or undefined if the mint has none.
 */
export async function restoreOutputs(wallet: Wallet, channel: SpilmanChannel, outputs: DeterministicOutput[]): Promise<(Proof | undefined)[]> {
  if (!outputs.length) return [];
  const res = await wallet.mint.restore({ outputs: outputs.map((o) => channel.blindedMessage(o)) });
  const byB = new Map(res.outputs.map((o, i) => [o.B_, { out: o, sig: res.signatures[i]! }]));
  const result: (Proof | undefined)[] = [];
  for (const o of outputs) {
    const hit = byB.get(o.B_);
    if (!hit) {
      result.push(undefined);
      continue;
    }
    if (Amount.from(hit.out.amount).toNumber() !== o.amount) throw new SpilmanError('bad_restore', 'mint restored an output with another amount');
    await wallet.ensureOperableKeysets([hit.sig.id]).catch(() => undefined);
    result.push(channel.unblind(o, hit.sig, wallet.getKeyset(hit.sig.id)));
  }
  return result;
}

/**
 * The draft's discovery loop: for each denomination (within the per-output
 * maximum and the most this role could hold), restore indices 0, 1, 2, ...
 * until the mint reports one absent. Queries in batches of `batch` indices.
 */
export async function discoverOutputs(wallet: Wallet, channel: SpilmanChannel, role: Role, batch = 16): Promise<Proof[]> {
  const most = channel.rules.valueAfterFees(channel.params.funding_token_amount);
  const found: Proof[] = [];
  for (const amount of channel.rules.available.filter((a) => a <= most)) {
    const maxIndex = Math.floor(most / amount);
    let absent = false;
    for (let start = 0; start < maxIndex && !absent; start += batch) {
      const outs = Array.from({ length: Math.min(batch, maxIndex - start) }, (_, k) => channel.output(role, amount, start + k));
      for (const p of await restoreOutputs(wallet, channel, outs)) {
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
