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
import { jsonAtMost } from '../lib/read-limit.ts';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../lib/iso.ts';
import { newSecpKey, secpPublicKey } from '../lib/locked.ts';
import type { ViewerWallet } from '../lib/viewer-wallet.ts';
import { curationTemplate, type ListSpec } from './curation.ts';
import { KIND, POW, pubkeyOf, sign, signWithPow, type NostrEvent, type RelayPool } from './nostr.ts';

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
  const file = join(dir, `${slug}.json`);
  const existing = await readFile(file, 'utf8').then((t) => JSON.parse(t) as Curator, () => undefined);
  if (existing) return existing;
  const c: Curator = { name, slug, nostrSk: bytesToHex(generateSecretKey()), payoutSk: newSecpKey().sk };
  await writeFile(file, JSON.stringify(c, null, 2), { mode: 0o600 });
  return c;
}

/** Publish the curator's profile and a list (with the proof of work that lets it count towards popularity). */
export async function publishList(c: Curator, spec: ListSpec & { about?: string }, relays: RelayPool): Promise<NostrEvent> {
  await relays.publish(sign({ kind: KIND.profile, content: JSON.stringify({ name: c.name, about: spec.about ?? '' }), tags: [] }, c.nostrSk));
  const ev = signWithPow(curationTemplate(spec), c.nostrSk, POW[KIND.videoCuration] ?? 0);
  await relays.publish(ev);
  return ev;
}

/**
 * Ask each key server for the commission owed to this curator and receive it
 * (locked to the curator's payout key, so only it can spend it). Returns what
 * was received and what is still owed (below a whole unit, or not yet visible).
 */
export async function claimCommission(c: Curator, keyServers: string[], wallet: ViewerWallet): Promise<{ received: number; owedMsat: number; errors: string[] }> {
  let received = 0;
  let owedMsat = 0;
  const errors: string[] = [];
  for (const ks of new Set(keyServers)) {
    try {
      const url = `${ks.replace(/\/$/, '')}/referrals/claim`;
      const auth = sign({ kind: 27235, content: '', tags: [['u', url], ['method', 'POST'], ['payout', secpPublicKey(c.payoutSk)]] }, c.nostrSk);
      const res = await fetch(url, { method: 'POST', headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` } });
      const r = await jsonAtMost<{ paid?: number; token?: string; owedMsat?: number; error?: string }>(res);
      if (r.error) throw new Error(r.error);
      owedMsat += r.owedMsat ?? 0;
      if (r.token) received += await wallet.receive(r.token, c.payoutSk);
    } catch (e) {
      errors.push(`${ks}: ${(e as Error).message}`);
    }
  }
  return { received, owedMsat, errors };
}

export const curatorPubkey = (c: Curator) => pubkeyOf(c.nostrSk);
