/**
 * A curator, server side: an identity that publishes lists of videos (NIP-51
 * video curation sets) and collects the commission creators allow on paid
 * viewings that came through its lists (GAPS D3). Used by the demo and by
 * `npm run tube:curate`.
 *
 * A curator learns no more than a site does: the creator's key server shows
 * it a running total, updated once per epoch (an hour by default), not which
 * video or when (keyserver.ts, referralEpochSec).
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../lib/iso.ts';
import { keyFile } from '../lib/key-file.ts';
import { newSecpKey } from '../lib/locked.ts';
import type { ViewerWallet } from '../lib/viewer-wallet.ts';
import { curationTemplate, type ListSpec } from './curation.ts';
import { KIND, POW, pubkeyOf, sign, signWithPow, type NostrEvent, type RelayPool, publishWorked } from './nostr.ts';
import { noEndSlashes } from '../lib/end-slashes.ts';
import { Payouts } from './payouts.ts';

export interface Curator {
  name: string;
  slug: string;
  nostrSk: string;
  /** secp256k1 key commission payouts are locked to. */
  payoutSk: string;
}

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

export async function loadOrCreateCurator(root: string, name: string): Promise<Curator> {
  const slug = slugify(name);
  const dir = join(root, 'curators');
  await mkdir(dir, { recursive: true });
  return (await keyFile(join(dir, `${slug}.json`), (): Curator => ({ name, slug, nostrSk: bytesToHex(generateSecretKey()), payoutSk: newSecpKey().sk }))).keys;
}

/** Publish the curator's profile and a list (with the proof of work that lets it count towards popularity). */
export async function publishList(c: Curator, spec: ListSpec & { about?: string }, relays: RelayPool): Promise<NostrEvent> {
  await publishWorked(relays, sign({ kind: KIND.profile, content: JSON.stringify({ name: c.name, about: spec.about ?? '' }), tags: [] }, c.nostrSk), c.nostrSk);
  const ev = signWithPow(curationTemplate(spec), c.nostrSk, POW[KIND.videoCuration] ?? 0);
  await publishWorked(relays, ev, c.nostrSk);
  return ev;
}

/**
 * Ask each key server for the commission owed to this curator and receive it
 * (locked to the curator's payout key, so only it can spend it). Returns what
 * was received and what is still owed (below a whole unit, or not yet visible).
 * `file`: where a payout is kept that the mint could not take in yet; the next
 * call takes it.
 */
export async function claimCommission(c: Curator, keyServers: string[], wallet: ViewerWallet, file?: string): Promise<{ received: number; owedMsat: number; errors: string[] }> {
  let owedMsat = 0;
  const errors: string[] = [];
  const payouts = await Payouts.open({ wallet, nostrSk: c.nostrSk, payoutSk: c.payoutSk, file });
  let received = await payouts.take();
  for (const ks of new Set(keyServers.map(noEndSlashes))) {
    try {
      const r = await payouts.claim(ks);
      received += r.received;
      owedMsat += r.owedMsat ?? 0;
      if (r.error) errors.push(`${ks}: ${r.error}`);
    } catch (e) {
      errors.push(`${ks}: ${(e as Error).message}`);
    }
  }
  return { received, owedMsat, errors };
}

export const curatorPubkey = (c: Curator) => pubkeyOf(c.nostrSk);
