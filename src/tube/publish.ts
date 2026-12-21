import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import type { ContentTerms } from '../lib/keyserver.ts';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../lib/iso.ts';
import { generateCreatorKeys, sha256Hex, type CreatorKeys } from '../lib/crypto.ts';
import { newSecpKey, secpPublicKey } from '../lib/locked.ts';
import { splitKeys, type ReleaseTerms } from '../lib/release.ts';
import { packageContent } from '../lib/packager.ts';
import { KIND, RelayPool, keyReleaseEvent, pubkeyOf, sign, uploadBlob, videoEvent } from './nostr.ts';

/**
 * A creator's identity and secrets. The Nostr key is who they are to viewers
 * (it signs announcements and uploads); the Ed25519 key signs manifests; the
 * secp256k1 lock key receives prepaid ecash. In a real deployment the first
 * two would be one key; they are separate here only because the manifest
 * format predates the Nostr layer.
 */
export interface Creator {
  slug: string;
  name: string;
  about: string;
  nostrSk: string;
  manifestKeys: CreatorKeys;
  lockSk: string;
  /** Port of this creator's own key server. */
  keyServerPort: number;
}

export const creatorDir = (root: string, slug: string) => join(root, 'creators', slug);
export const slugify = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'creator';

export async function listCreators(root: string): Promise<Creator[]> {
  const dirs = await readdir(join(root, 'creators')).catch(() => [] as string[]);
  const out: Creator[] = [];
  for (const d of dirs) {
    try {
      out.push(JSON.parse(await readFile(join(creatorDir(root, d), 'creator.json'), 'utf8')) as Creator);
    } catch {}
  }
  return out.sort((a, b) => a.keyServerPort - b.keyServerPort);
}

export async function loadOrCreateCreator(root: string, name: string, about = '', firstPort = 7201): Promise<{ creator: Creator; created: boolean }> {
  const slug = slugify(name);
  const file = join(creatorDir(root, slug), 'creator.json');
  try {
    return { creator: JSON.parse(await readFile(file, 'utf8')) as Creator, created: false };
  } catch {}
  const used = new Set((await listCreators(root)).map((c) => c.keyServerPort));
  let port = firstPort;
  while (used.has(port)) port++;
  const creator: Creator = {
    slug,
    name,
    about,
    nostrSk: bytesToHex(generateSecretKey()),
    manifestKeys: generateCreatorKeys(),
    lockSk: newSecpKey().sk,
    keyServerPort: port,
  };
  await mkdir(creatorDir(root, slug), { recursive: true });
  await writeFile(file, JSON.stringify(creator, null, 2), { mode: 0o600 });
  return { creator, created: true };
}

export const keyServerUrl = (c: Creator, host = '127.0.0.1') => `http://${host}:${c.keyServerPort}`;

type Log = (msg: string) => void;

/** Publish (or refresh) the creator's profile (kind 0) and Blossom server list (kind 10063). */
export async function publishProfile(c: Creator, relays: RelayPool, blossoms: string[], log: Log = () => {}) {
  const profile = sign({ kind: KIND.profile, content: JSON.stringify({ name: c.name, about: c.about }), tags: [] }, c.nostrSk);
  const servers = sign({ kind: KIND.blossomServers, content: '', tags: blossoms.map((b) => ['server', b]) }, c.nostrSk);
  for (const ev of [profile, servers]) reportPublish(log, `${c.name}: kind ${ev.kind}`, await relays.publish(ev));
}

function reportPublish(log: Log, what: string, results: Map<string, { ok: boolean; message: string }>) {
  for (const [url, r] of results) log(`  ${what} -> ${url}: ${r.ok ? 'accepted' : `REFUSED (${r.message})`}`);
}

export interface PublishVideoOptions {
  /** Media file; omit to generate a pattern with `generate`. */
  input?: string;
  generate?: { source: string; seconds: number; tone?: number };
  title: string;
  summary: string;
  hashtags: string[];
  pricePerSegment: number;
  /** Lower-quality renditions for adaptive bitrate (same keys), e.g. [{ height: 240, videoKbps: 300 }]. */
  renditions?: { height: number; videoKbps: number }[];
  /**
   * Referral terms for this video: the most a site that sends viewers may take
   * (percent of each payment), optionally only for the listed site pubkeys.
   * Omit or 0 for no commission.
   */
  commission?: { max: number; sites?: string[] };
  segmentSeconds?: number;
  unit?: string;
  mint: string;
  blossoms: string[];
  relays: RelayPool;
  root: string;
  log?: Log;
}

export interface PublishResult {
  contentId: string;
  address: string;
  manifestSha256: string;
  uploads: Map<string, string>;
  relays: Map<string, { ok: boolean; message: string }>;
}

/**
 * The whole publishing flow: encrypt, upload the public pieces to the
 * creator's Blossom mirrors, then announce the video on every relay.
 * Nothing here asks anyone's permission.
 */
export async function publishVideo(c: Creator, o: PublishVideoOptions): Promise<PublishResult> {
  const log = o.log ?? (() => {});
  const unit = o.unit ?? 'sat';
  const segmentSeconds = o.segmentSeconds ?? 4;

  // 1. Encrypt into per-segment-keyed HLS (keys stay in the creator's private dir).
  const pkg = await packageContent({
    input: o.input,
    generateSeconds: o.generate?.seconds,
    generateSource: o.generate?.source,
    generateTone: o.generate?.tone,
    thumbnail: true,
    title: o.title,
    renditions: o.renditions,
    segmentSeconds,
    pricePerSegment: o.pricePerSegment,
    unit,
    keyServer: keyServerUrl(c),
    mints: [o.mint],
    creator: c.manifestKeys,
    outDir: creatorDir(o.root, c.slug),
  });
  const m = pkg.signed.manifest;
  // The key server enforces these terms; the announcement makes them public.
  const terms: ContentTerms = o.commission?.max ? { commission: { max: o.commission.max, sites: o.commission.sites ?? [] } } : {};
  await writeFile(join(pkg.privateDir, 'terms.json'), JSON.stringify(terms, null, 2), { mode: 0o600 });
  log(`${c.name}: encrypted "${m.title}" into ${m.segments.length} segments (${m.contentId})`);

  // 2. Upload every public blob to each mirror. All are addressed by sha256.
  const manifestBytes = await readFile(join(pkg.publicDir, 'manifest.json'));
  const manifestSha256 = sha256Hex(manifestBytes);
  const thumbBytes = await readFile(pkg.thumbnail!);
  const thumbSha = sha256Hex(thumbBytes);
  const blobs: { bytes: Uint8Array; type: string; sha: string; what: string }[] = [
    { bytes: manifestBytes, type: 'application/json', sha: manifestSha256, what: 'manifest' },
    { bytes: thumbBytes, type: 'image/jpeg', sha: thumbSha, what: 'thumbnail' },
    ...(await Promise.all(
      m.segments.map(async (s) => ({ bytes: await readFile(join(pkg.publicDir, s.uri)), type: 'video/mp2t', sha: s.cipherSha256, what: `segment ${s.index}` })),
    )),
    ...(await Promise.all(
      (m.renditions ?? []).flatMap((r) =>
        r.segments.map(async (s, i) => ({ bytes: await readFile(join(pkg.publicDir, s.uri)), type: 'video/mp2t', sha: s.cipherSha256, what: `${r.height}p segment ${i}` })),
      ),
    )),
  ];
  const uploads = new Map<string, string>();
  const okMirrors: string[] = [];
  for (const server of o.blossoms) {
    try {
      for (const b of blobs) await uploadBlob(server, b.bytes, b.type, b.sha, c.nostrSk, b.what);
      uploads.set(server, `${blobs.length} blobs`);
      okMirrors.push(server);
    } catch (e) {
      uploads.set(server, `failed: ${(e as Error).message}`);
    }
    log(`  upload -> ${server}: ${uploads.get(server)}`);
  }
  if (!okMirrors.length) throw new Error('no mirror accepted the upload');

  // 3. Announce: one signed NIP-71 event that pins the manifest by hash.
  const duration = m.segments.reduce((t, s) => t + s.duration, 0);
  const ev = sign(
    videoEvent({
      contentId: m.contentId,
      title: o.title,
      summary: o.summary,
      hashtags: o.hashtags,
      duration,
      manifestSha256,
      manifestUrls: okMirrors.map((b) => `${b}/${manifestSha256}.json`),
      thumbnailUrls: okMirrors.map((b) => `${b}/${thumbSha}.jpg`),
      dim: '640x360',
      price: { amount: o.pricePerSegment, unit, perSeconds: segmentSeconds },
      keyServer: keyServerUrl(c),
      mint: o.mint,
      commission: terms.commission,
    }),
    c.nostrSk,
  );
  const relays = await o.relays.publish(ev);
  reportPublish(log, `"${o.title}"`, relays);
  return { contentId: m.contentId, address: `${KIND.video}:${pubkeyOf(c.nostrSk)}:${m.contentId}`, manifestSha256, uploads, relays };
}

/**
 * Entrust a video's keys to release agents (lib/release.ts): split each key so
 * any `threshold` agents can release it, hand each agent its shares, and
 * announce the terms. After this, viewers can buy keys while the creator's own
 * key server is down or blocked; the creator's key server collects what the
 * agents took for it (its `releaseAgents` option).
 */
export async function entrustKeys(
  c: Creator,
  o: { root: string; contentId: string; agents: { url: string }[]; threshold: number; sharePrice: number; mint: string; unit?: string; relays: RelayPool; log?: Log },
): Promise<ReleaseTerms> {
  const log = o.log ?? (() => {});
  const { keys } = JSON.parse(await readFile(join(creatorDir(o.root, c.slug), 'private', o.contentId, 'keys.json'), 'utf8')) as { keys: string[] };
  const agents = await Promise.all(
    o.agents.map(async (a) => {
      const info = (await (await fetch(`${a.url}/release/info`)).json()) as { pubkey: string; fee: number };
      return { url: a.url, pubkey: info.pubkey, fee: info.fee };
    }),
  );
  const terms: ReleaseTerms = { contentId: o.contentId, threshold: o.threshold, agents, sharePrice: o.sharePrice, creatorPubkey: secpPublicKey(c.lockSk), mint: o.mint, unit: o.unit ?? 'sat' };
  const ev = keyReleaseEvent(terms, c.nostrSk);
  const shares = await splitKeys(keys, agents.length, o.threshold);
  const author = pubkeyOf(c.nostrSk);
  for (const [i, a] of agents.entries()) {
    const r = await fetch(`${a.url}/release/${author}/${o.contentId}`, { method: 'PUT', body: JSON.stringify({ terms: ev, shares: shares[i] }) });
    if (!r.ok) throw new Error(`release agent ${a.url} refused the shares: ${await r.text()}`);
  }
  await o.relays.publish(ev);
  log(`${c.name}: keys of ${o.contentId.slice(0, 8)}… split among ${agents.length} release agents (any ${o.threshold} release a key)`);
  return terms;
}
