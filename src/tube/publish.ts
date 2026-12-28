import type { ChatSetting } from '../lib/tiers.ts';
import type { SignedManifest } from '../lib/manifest.ts';
import { said } from '../lib/read-limit.ts';
import { readRecord } from '../lib/file-store.ts';
import { keyFile } from '../lib/key-file.ts';
import { backupSecret } from '../lib/piece-keys.ts';
import { syncFolder, writeFirst, writeWhole } from '../lib/write-whole.ts';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import type { ContentTerms } from '../lib/keyserver.ts';
import { HLS_BLOB_TYPE, blossomPlaylists } from '../lib/blossom-hls.ts';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { sha256Hex, type CreatorKeys } from '../lib/crypto.ts';
import { secpPublicKey } from '../lib/locked.ts';
import type { LockingWallet } from '../lib/locked.ts';
import { splitKeys, type ReleaseTerms } from '../lib/release.ts';
import { noEndSlashes } from '../lib/end-slashes.ts';
import { packageContent, type PackageResult } from '../lib/packager.ts';
import { KIND, RelayPool, keyReleaseEvent, newestVersions, parseVideo, pubkeyOf, sign, tagValue, tagValues, uploadBlob, videoEvent, type NostrEvent, publishWorked } from './nostr.ts';
import { backupEvent, openBackup, type BackupDescriptor } from './backup.ts';
import { earnPlace, entrustShares } from './release-agent.ts';
import { IDENTITY_KIND, migrateEvent, migrationKeyEvent, nutzapInfoEvent, onBehalfOf, resolveChain } from './identity.ts';
import { newCreatorSecret, newRecoveryKey, nostrKeyFromWords, recoveryKeyFrom } from './creator-keys.ts';
import { PIN_TAG, defaultGateway, fetchGatewayPins, pinScope, pinTags } from '../lib/ohttp.ts';
import { gatewayPins } from '../lib/ohttp-gateway.ts';

/**
 * A creator's identity and secrets. The Nostr key is who they are to viewers
 * (it signs announcements and uploads); the Ed25519 key signs manifests; the
 * secp256k1 lock key receives prepaid ecash and channels.
 *
 * Creators made since GAPS D5 have ONE secret: `words` (NIP-06) give the
 * Nostr key, and the other two are derived from it (creator-keys.ts). Older
 * creators keep their three random keys. The recovery key is not here: it is
 * written to recovery.json beside this file, to be copied offline and deleted.
 */
export interface Creator {
  slug: string;
  name: string;
  about: string;
  nostrSk: string;
  manifestKeys: CreatorKeys;
  lockSk: string;
  /** Lock keys of before rotations: money may still be locked to them (the key server redeems with them too). */
  retiredLockSks?: string[];
  /** Port of this creator's own key server. */
  keyServerPort: number;
  /** The 12 words the keys come from (absent for creators made before D5). */
  words?: string;
  /** The identity pubkey, if the creator has rotated to a successor key since (NIP-D8 draft). */
  identity?: string;
  /** The signed kind:260 naming this key's migration (recovery) key, republished with the profile. */
  migration?: NostrEvent;
  /** The signed events that led from the identity to this key (kinds 260 and 261), republished too: a relay may have been away then. */
  moves?: NostrEvent[];
  /** Earlier keys, newest last, with when they were retired. */
  retired?: { pubkey: string; at: number }[];
}

/** The identity pubkey a creator speaks for (its first key, whatever key it signs with now). */
export const identityOf = (c: Creator) => c.identity ?? pubkeyOf(c.nostrSk);
/** Tags each event the creator signs carries once it has rotated (NIP-D8 "on behalf of"). */
export const behalf = (c: Creator) => onBehalfOf(identityOf(c), pubkeyOf(c.nostrSk));
export const recoveryFile = (root: string, slug: string) => join(creatorDir(root, slug), 'recovery.json');

/** A move to a new key that has begun: on disk before anyone hears of it, gone once it is through (rotateCreator). */
interface Move {
  /** The key it leaves. */
  from: string;
  asOf: number;
  next: Creator;
  /** The kind:261 that names the new key. */
  migration: NostrEvent;
  recovery: { words: string; pubkey: string };
}
const moveFile = (root: string, slug: string) => join(creatorDir(root, slug), 'moving.json');
/** The move that this creator has begun. `through`: creator.json has the new key, and only this file was left (with the recovery words in it). */
export async function moveBegun(root: string, c: Creator): Promise<(Move & { through: boolean }) | undefined> {
  const file = moveFile(root, c.slug);
  const move = await readRecord<Move>(file);
  if (!move) return undefined;
  const now = pubkeyOf(c.nostrSk);
  const through = pubkeyOf(move.next.nostrSk) === now;
  if (!through && move.from !== now) throw new Error(`${file} is a move from the key ${move.from.slice(0, 8)}…, and creator.json has another, ${now.slice(0, 8)}…: is that an older copy? Put back the newest. Both were left as they are`);
  return { ...move, through };
}
/** What to say to a creator who does something else in the middle of a move. */
export const moveUnderWay = async (root: string, c: Creator): Promise<string | undefined> => {
  const move = await moveBegun(root, c);
  return move && !move.through ? `${c.name}'s move to a new key was begun and is not through, and what the old key signs now counts for nothing. To go on with it: npm run tube:rotate -- --name "${c.name}"` : undefined;
};

export const creatorDir = (root: string, slug: string) => join(root, 'creators', slug);
export const slugify = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'creator';

export async function listCreators(root: string): Promise<Creator[]> {
  const dirs = (await readdir(join(root, 'creators'), { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory());
  const all = await Promise.all(dirs.map((d) => readRecord<Creator>(join(creatorDir(root, d.name), 'creator.json'))));
  return all.filter((c) => !!c).sort((a, b) => a.keyServerPort - b.keyServerPort);
}

export async function loadOrCreateCreator(root: string, name: string, about = '', firstPort = 7201): Promise<{ creator: Creator; created: boolean }> {
  const slug = slugify(name);
  const dir = creatorDir(root, slug);
  const { keys: creator, made: created } = await keyFile(join(dir, 'creator.json'), async (): Promise<Creator> => {
    const left = (await readdir(dir).catch(() => [] as string[])).filter((f) => f !== 'recovery.json' && !f.endsWith('.new'));
    if (left.length) throw new Error(`${join(dir, 'creator.json')} is gone, and with it the keys of a creator who has files there (${left.slice(0, 3).join(', ')}): put back a copy. (New keys would make another creator, whom nobody follows)`);
    const used = new Set((await listCreators(root)).map((c) => c.keyServerPort));
    let port = firstPort;
    while (used.has(port)) port++;
    // One secret (12 words), the other keys derived from it; and a cold recovery key, committed now (and on disk before the creator is).
    // (One that is there already is used, not written over: this was begun before, or it is all that is left of a creator.)
    const secret = newCreatorSecret();
    const had = await readRecord<{ words: string }>(recoveryFile(root, slug));
    const recovery = had ? recoveryKeyFrom(had.words) : newRecoveryKey();
    await mkdir(dir, { recursive: true });
    if (!had) await writeRecovery(root, slug, recovery);
    return {
      slug,
      name,
      about,
      nostrSk: secret.nostrSk,
      manifestKeys: secret.manifestKeys,
      lockSk: secret.lockSk,
      keyServerPort: port,
      words: secret.words,
      migration: migrationKeyEvent(secret.nostrSk, recovery.sk),
    };
  });
  return { creator, created };
}

export const keyServerUrl = (c: Creator, host = '127.0.0.1') => `http://${host}:${c.keyServerPort}`;

type Log = (msg: string) => void;

/** Where a creator's key server keeps its OHTTP gateway keys (beside its state, lib/keyserver.ts). */
export const keyServerGatewayKeyFile = (root: string, c: Creator) => join(creatorDir(root, c.slug), 'private', 'ohttp-gateway.key');

/**
 * `ohttp` tags pinning the gateway keys of the servers a record names (GAPS
 * V1): viewers encrypt to these keys and no others, so a relay cannot swap in
 * its own. Each server's gateway is asked directly (the creator chose these
 * servers); its own key server, if it is not running, by its key file. A
 * server with no gateway is left unpinned: while OHTTP is required, viewers
 * do not contact it.
 */
export async function ohttpPinTags(origins: string[], own?: { root: string; creator: Creator }): Promise<string[][]> {
  const tags: string[][] = [];
  const ownOrigin = own && new URL(keyServerUrl(own.creator)).origin;
  for (const origin of new Set(origins.map((u) => URL.canParse(u) ? new URL(u).origin : '').filter(Boolean))) {
    let pins = await fetchGatewayPins(defaultGateway(origin)).catch(() => undefined);
    if (!pins && own && origin === ownOrigin) {
      const file = keyServerGatewayKeyFile(own.root, own.creator);
      await mkdir(join(file, '..'), { recursive: true, mode: 0o700 });
      pins = await gatewayPins(file);
    }
    if (pins?.length) tags.push(...pinTags(origin, pins));
  }
  return tags;
}

/**
 * A record's tags with its `ohttp` pins replaced by fresh ones for the
 * servers it names. A server that cannot be asked now keeps its unexpired
 * pins (an outage should not unpin it).
 */
export async function withFreshPins(kind: number, tags: string[][], own?: { root: string; creator: Creator }): Promise<string[][]> {
  const kept = tags.filter((t) => t[0] !== PIN_TAG);
  const fresh = await ohttpPinTags(pinScope({ kind, tags: kept }), own);
  const answered = new Set(fresh.map((t) => t[1]));
  const old = tags.filter((t) => t[0] === PIN_TAG && !answered.has(t[1]) && Number(t[3]) > Date.now() / 1000);
  return [...kept, ...fresh, ...old];
}

/**
 * Re-sign the creator's records whose pinned gateway keys are out of date
 * (a key server, mirror or release agent rotated its key, or records from
 * before keys were pinned): video events, the server list and release terms.
 * Run after starting the creator's servers, and after any of them rotates.
 */
export async function refreshOhttpPins(root: string, c: Creator, relays: RelayPool, log: Log = () => {}): Promise<number> {
  const me = pubkeyOf(c.nostrSk);
  const res = await relays.queryAll({ kinds: [KIND.video, KIND.blossomServers, KIND.keyRelease], authors: [me] });
  const key = (tags: string[][]) => JSON.stringify(tags.filter((t) => t[0] === PIN_TAG).map((t) => t.slice(1, 3)).sort());
  let n = 0;
  for (const ev of newestVersions(res.events)) {
    const tags = await withFreshPins(ev.kind, ev.tags, { root, creator: c });
    if (key(tags) === key(ev.tags)) continue;
    // Newer than the record it replaces, even within the same second (relays keep the newest).
    const created_at = Math.max(Math.floor(Date.now() / 1000), ev.created_at + 1);
    reportPublish(log, `${c.name}: kind ${ev.kind} with current OHTTP keys`, await publishWorked(relays, sign({ kind: ev.kind, content: ev.content, tags, created_at }, c.nostrSk), c.nostrSk));
    n++;
  }
  return n;
}

async function writeRecovery(root: string, slug: string, r: { words: string; pubkey: string }) {
  const note = 'COLD RECOVERY KEY. Write these words down, keep them offline, and delete this file. They can do one thing: move this creator to a new key if the main one is lost or stolen (npm run tube:rotate).';
  await writeWhole(recoveryFile(root, slug), JSON.stringify({ note, words: r.words, pubkey: r.pubkey }, null, 2));
}

/**
 * Publish (or refresh) the creator's profile (kind 0), Blossom server list
 * (kind 10063), the mints it accepts with its lock key (NIP-61 kind 10019,
 * if `mints` is given), its recovery-key commitment (kind 260), and the moves
 * that led to its present key, if any (kind 261).
 */
export async function publishProfile(c: Creator, relays: RelayPool, blossoms: string[], log: Log = () => {}, opts: { mints?: string[]; unit?: string } = {}) {
  const profile = sign({ kind: KIND.profile, content: JSON.stringify({ name: c.name, about: c.about }), tags: behalf(c) }, c.nostrSk);
  const servers = sign({ kind: KIND.blossomServers, content: '', tags: [...blossoms.map((b) => ['server', b]), ...behalf(c), ...(await ohttpPinTags(blossoms))] }, c.nostrSk);
  const events = [profile, servers];
  if (opts.mints?.length) events.push(nutzapInfoEvent({ mints: opts.mints, unit: opts.unit, p2pkPubkey: secpPublicKey(c.lockSk), identity: identityOf(c) }, c.nostrSk));
  for (const ev of [...events, ...keyEvents(c)]) reportPublish(log, `${c.name}: kind ${ev.kind}`, await publishWorked(relays, ev, c.nostrSk));
}

/** The signed events that say which key speaks for this creator. */
const keyEvents = (c: Creator) => [...(c.moves ?? []), ...(c.migration ? [c.migration] : [])];
/** Send them again, for relays that were away. */
export async function announceKeys(c: Creator, relays: RelayPool, log: Log = () => {}) {
  for (const ev of keyEvents(c)) reportPublish(log, `${c.name}: kind ${ev.kind}`, await publishWorked(relays, ev, c.nostrSk));
}

/** What one relay knows of a creator's keys. */
export interface KeysAt {
  url: string;
  /** Why it could not be asked. */
  away?: string;
  /** How many of the events about this creator's keys it lacks. */
  lacks: number;
  /** The key that those who read only this relay follow; none if the chain is contested there. */
  follows?: string;
  contested?: string;
}
/** Where a creator's keys stand: a move under way, if any, and what each relay knows. */
export async function keyStatus(root: string, c: Creator, relays: RelayPool): Promise<{ move?: Move & { through: boolean }; relays: KeysAt[] }> {
  const move = await moveBegun(root, c);
  const own = [...keyEvents(c), ...(move && !move.through ? [move.migration, move.next.migration!] : [])];
  const authors = [...new Set([identityOf(c), pubkeyOf(c.nostrSk), ...own.flatMap((e) => [e.pubkey, tagValue(e, 'p')!])])];
  const { events, seenOn, errors } = await relays.query([{ kinds: [IDENTITY_KIND.migrationKey, IDENTITY_KIND.migrate], authors }]);
  const at = relays.urls.map((url) => {
    const here = events.filter((e) => seenOn.get(e.id)?.includes(url));
    const chain = resolveChain(identityOf(c), here);
    return { url, away: errors.get(url), lacks: own.filter((e) => !here.some((x) => x.id === e.id)).length, follows: chain.current, contested: chain.contested };
  });
  return { move, relays: at };
}

export function reportPublish(log: Log, what: string, results: Map<string, { ok: boolean; message: string }>) {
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
  /** The least that starting it costs (lib/min-buy.ts). Default: no minimum. */
  minBuy?: number;
  /** Lower-quality renditions for adaptive bitrate (same keys), e.g. [{ height: 240, videoKbps: 300 }]. */
  renditions?: { height: number; videoKbps: number }[];
  /**
   * Referral terms for this video: the most a site that sends viewers may take
   * (percent of each payment), optionally only for the listed site pubkeys.
   * Omit or 0 for no commission.
   */
  commission?: { max: number; sites?: string[] };
  /** Its chat and tiers (docs/CHAT.md). Omit for none. */
  chat?: ChatSetting;
  segmentSeconds?: number;
  unit?: string;
  /** The primary mint (announced in the video event). */
  mint: string;
  /** Every mint the key server accepts, the primary first (default: just `mint`). Listed in the signed manifest. */
  mints?: string[];
  blossoms: string[];
  /**
   * Also publish plain HLS playlists to Blossom and an HLS imeta (default
   * true), so NIP-71 clients that speak NUT-24 can play the video. Off: only
   * the manifest form, and clients that do not know it never contact the key
   * server (docs/TUBE.md, "Other apps").
   */
  hls?: boolean;
  relays: RelayPool;
  root: string;
  /** Go on with a video that is encrypted already (its content id, from `onPackaged` of a try that came to nothing). */
  packaged?: string;
  /** Called once the video is encrypted and on disk, before anything is uploaded. */
  onPackaged?: (contentId: string) => Promise<unknown>;
  log?: Log;
}

/** A video that was encrypted before, if all of it is in the creator's folder, whole. */
export async function packagedVideo(root: string, c: Creator, contentId: string): Promise<PackageResult | undefined> {
  const [publicDir, privateDir] = ['public', 'private'].map((x) => join(creatorDir(root, c.slug), x, contentId)) as [string, string];
  try {
    const signed = JSON.parse(await readFile(join(publicDir, 'manifest.json'), 'utf8')) as SignedManifest;
    const m = signed.manifest;
    const { keys } = JSON.parse(await readFile(join(privateDir, 'keys.json'), 'utf8')) as { keys: string[] };
    if (m.contentId !== contentId || keys.length !== m.segments.length) return undefined;
    for (const x of [...m.segments, ...(m.renditions ?? []).flatMap((r) => r.segments)]) if (sha256Hex(await readFile(join(publicDir, x.uri))) !== x.cipherSha256) return undefined;
    const thumbnail = join(publicDir, 'thumb.jpg');
    return (await stat(thumbnail)).size ? { contentId, publicDir, privateDir, signed, thumbnail } : undefined;
  } catch {
    return undefined; // (missing, or cut short: it is made anew)
  }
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
  const before = o.packaged ? await packagedVideo(o.root, c, o.packaged) : undefined;
  if (o.packaged && !before) throw new Error(`the video ${o.packaged} is not in ${creatorDir(o.root, c.slug)}, or not all of it`);
  const pkg = before ?? await packageContent({
    input: o.input,
    generateSeconds: o.generate?.seconds,
    generateSource: o.generate?.source,
    generateTone: o.generate?.tone,
    thumbnail: true,
    title: o.title,
    renditions: o.renditions,
    segmentSeconds,
    pricePerSegment: o.pricePerSegment,
    minBuy: o.minBuy,
    unit,
    keyServer: keyServerUrl(c),
    mints: o.mints?.length ? o.mints : [o.mint],
    creator: c.manifestKeys,
    chat: o.chat,
    outDir: creatorDir(o.root, c.slug),
  });
  const m = pkg.signed.manifest;
  // The key server enforces these terms; the announcement makes them public.
  const terms: ContentTerms = o.commission?.max ? { commission: { max: o.commission.max, sites: o.commission.sites ?? [] } } : {};
  await writeFile(join(pkg.privateDir, 'terms.json'), JSON.stringify(terms, null, 2), { mode: 0o600 });
  if (!before) await o.onPackaged?.(m.contentId);
  log(`${c.name}: encrypted "${m.title}" into ${m.segments.length} segments (${m.contentId})`);

  // 2. Upload every public blob to each mirror. All are addressed by sha256.
  const manifestBytes = await readFile(join(pkg.publicDir, 'manifest.json'));
  const manifestSha256 = sha256Hex(manifestBytes);
  const thumbBytes = await readFile(pkg.thumbnail!);
  const thumbSha = sha256Hex(thumbBytes);
  const playlists = o.hls === false ? { entry: undefined, blobs: [] } : blossomPlaylists(m);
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
    // The NIP-71 form: plain HLS playlists as blobs, segments by relative hash (lib/blossom-hls.ts).
    ...playlists.blobs.map((p, i) => ({ bytes: p.bytes, type: HLS_BLOB_TYPE, sha: p.sha256, what: `playlist ${i}` })),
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
  const template = videoEvent({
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
      hls: playlists.entry && { sha256: playlists.entry.sha256, urls: okMirrors.map((b) => `${b}/${playlists.entry!.sha256}.m3u8`) },
    });
  // The gateway keys of the key server and mirrors it names, so viewers' requests to them cannot be read by the relay.
  const ev = sign({ ...template, tags: [...(await withFreshPins(template.kind, template.tags, { root: o.root, creator: c })), ...behalf(c)] }, c.nostrSk);
  // Kept beside the keys: a move to a new key announces this again, not whatever is on the relays by then (rotateCreator).
  // (`waiting`: no relay has taken it yet, so there is nothing to announce again.)
  const keep = (waiting?: true) => writeWhole(join(pkg.privateDir, 'announced.json'), JSON.stringify({ kind: ev.kind, content: ev.content, tags: ev.tags, waiting }, null, 2));
  await keep(true);
  const relays = await publishWorked(o.relays, ev, c.nostrSk);
  if ([...relays.values()].some((r) => r.ok)) await keep();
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
  o: { root: string; contentId: string; agents: { url: string }[]; threshold: number; sharePrice: number; mint: string; /** Every mint this creator takes: an agent is named for those that it takes too. */ mints?: string[]; unit?: string; relays: RelayPool; log?: Log; /** Pays for the video's place at each agent (`earnPlace`); without it, a full agent lets go of the video if nobody has bought from it. */ wallet?: LockingWallet },
): Promise<ReleaseTerms> {
  const log = o.log ?? (() => {});
  const keysFile = join(creatorDir(o.root, c.slug), 'private', o.contentId, 'keys.json');
  const keys = (await readRecord<{ keys: string[] }>(keysFile))?.keys;
  if (!keys) throw new Error(`no keys in ${keysFile}`);
  const agents = await Promise.all(
    o.agents.map(async (a) => {
      const info = (await (await fetch(`${a.url}/release/info`)).json()) as { pubkey: string; fee: number; mint: string; mints?: string[] };
      const its = (info.mints ?? [info.mint]).map(noEndSlashes);
      const mints = [...new Set([o.mint, ...(o.mints ?? [])].map(noEndSlashes))].filter((m) => its.includes(m));
      if (!mints.length) throw new Error(`release agent ${a.url} takes ecash of ${its.join(', ')} only`);
      return { url: a.url, pubkey: info.pubkey, fee: info.fee, ...((mints.length > 1 || mints[0] !== noEndSlashes(o.mint)) && { mints }) };
    }),
  );
  const terms: ReleaseTerms = { contentId: o.contentId, threshold: o.threshold, agents, sharePrice: o.sharePrice, creatorPubkey: secpPublicKey(c.lockSk), mint: o.mint, unit: o.unit ?? 'sat' };
  const ev = keyReleaseEvent(terms, c.nostrSk, [...behalf(c), ...(await ohttpPinTags(agents.map((a) => a.url)))]);
  const shares = await splitKeys(keys, agents.length, o.threshold);
  for (const [i, a] of agents.entries()) {
    const r = await entrustShares(a.url, ev, shares[i]!, c.nostrSk);
    if (!r.ok) throw new Error(`release agent ${a.url} refused the shares: ${await said(r)}`);
    if (o.wallet) await earnPlace(o.wallet, terms, pubkeyOf(c.nostrSk), a, shares[i]!).catch((e: Error) => log(`error: no place earned at ${a.url}: ${e.message}`));
  }
  await publishWorked(o.relays, ev, c.nostrSk);
  log(`${c.name}: keys of ${o.contentId.slice(0, 8)}… split among ${agents.length} release agents (any ${o.threshold} release a key)`);
  return terms;
}

/**
 * Move a creator to a new key with its cold recovery key (NIP-D8 draft): the
 * recovery key signs a kind:261 naming a fresh key (from new words); the new
 * key commits a new recovery key (kind:260); and the creator's profile,
 * server list and videos are re-announced under the new key, each with an
 * `=` tag naming the identity, so clients that do not follow chains still
 * see them, and clients that do pick the successor's version.
 *
 * `asOf` (unix seconds) is when the old key stops counting: leave it at now
 * after a loss; after a theft set it to before the theft, so whatever the
 * thief signed since is void. Only events signed before `asOf` are
 * re-announced, and of the videos only those in this creator's folder (`root`):
 * what was published from another computer is listed, to be published again
 * from there. Backups (tube:backup) are announced again too, sealed for the new
 * key: end a run that watches over one first, and start it again afterwards.
 * Release-agent terms name the old lock key, so they are not
 * re-announced: run entrustKeys again. Channels and locked proofs still open
 * at the key server are locked to the old (derived) key: close them first.
 *
 * If it is ended before it is through, or no relay takes the move, the next
 * call goes on with the same new key: there can be only one move (two
 * successors make the chain contested), so that key is on disk before anyone
 * hears of it, and that file goes when creator.json is on disk with it. For
 * the same reason it begins none if the relays know of one already, unless
 * `anyway` (someone else has the recovery key: better neither than theirs).
 * With no relay in reach nothing is begun at all.
 */
export async function rotateCreator(
  root: string,
  c: Creator,
  recoveryWordsOrSk: string,
  o: { relays: RelayPool; asOf?: number; message?: string; mints?: string[]; blossoms?: string[]; anyway?: boolean; log?: Log },
): Promise<{ creator: Creator; successor: string; reannounced: number; recoveryWords: string }> {
  const log = o.log ?? (() => {});
  const oldPub = pubkeyOf(c.nostrSk);
  const identity = identityOf(c);
  const begun = await moveBegun(root, c);
  if (begun?.through) {
    await rm(moveFile(root, c.slug), { force: true });
    log(`${c.name}: the move that was begun before (as of ${new Date(begun.asOf * 1000).toISOString()}) is through, and no other was begun. For yet another key, run this again`);
    return { creator: c, successor: oldPub, reannounced: 0, recoveryWords: begun.recovery.words };
  }
  let move: Move | undefined = begun;
  if (move && o.asOf !== undefined && o.asOf !== move.asOf)
    throw new Error(`a move was begun before, and the old key counts until ${new Date(move.asOf * 1000).toISOString()} (${move.asOf}): that cannot be changed any more, since relays may have it. To go on with that move, run this again without a time (--as-of)`);
  if (move) log(`${c.name}: going on with the move to a new key that was begun before (as of ${new Date(move.asOf * 1000).toISOString()})`);
  else {
    const now = Math.floor(Date.now() / 1000);
    const asOf = o.asOf ?? now;
    // (It is said once and for all, and readers take one that is no time, or still to come, for "now".)
    if (!Number.isSafeInteger(asOf) || asOf <= 0 || asOf > now) throw new Error(`the time from which the old key counts for nothing (--as-of) must be in unix seconds, and not to come: it is ${now} now. Nothing was begun`);
    const recoverySk = /^[0-9a-f]{64}$/.test(recoveryWordsOrSk) ? recoveryWordsOrSk : nostrKeyFromWords(recoveryWordsOrSk);
    if (c.migration && c.migration.tags.find((t) => t[0] === 'p')?.[1] !== pubkeyOf(recoverySk)) throw new Error('that is not the recovery key this creator committed to');
    const asked = await o.relays.query([{ kinds: [IDENTITY_KIND.migrate], authors: [pubkeyOf(recoverySk)] }]);
    if (o.relays.urls.every((url) => asked.errors.has(url))) throw new Error('no relay can be reached, to ask whether this creator has moved already and to tell of the move. Nothing was begun, and the key stays as it is: run this again when one can be reached');
    const [known] = asked.events;
    if (known && !o.anyway)
      throw new Error(`the relays know of a move from this key already, to ${tagValue(known, 'p')?.slice(0, 8)}…: with a second one viewers would follow neither. Is creator.json an older copy? Then put back the newest. (If someone else has the recovery words: --anyway)`);
    const secret = newCreatorSecret();
    const recovery = newRecoveryKey();
    const migration = migrateEvent(recoverySk, secret.nostrSk, { asOf, message: o.message });
    const next: Creator = {
      ...c,
      nostrSk: secret.nostrSk,
      lockSk: secret.lockSk,
      retiredLockSks: [c.lockSk, ...(c.retiredLockSks ?? [])],
      manifestKeys: secret.manifestKeys,
      words: secret.words,
      identity,
      moves: [...(c.moves ?? []), ...(c.migration ? [c.migration] : []), migration],
      migration: migrationKeyEvent(secret.nostrSk, recovery.sk),
      retired: [...(c.retired ?? []), { pubkey: oldPub, at: asOf }],
    };
    move = { from: oldPub, asOf, next, migration, recovery: { words: recovery.words, pubkey: recovery.pubkey } };
    // (Two runs at once would make two moves. The other may even be through by now, and its file gone.)
    if (!(await writeFirst(moveFile(root, c.slug), JSON.stringify(move, null, 2)))) throw new Error('another run of this has just begun a move: let it end. Nothing was begun here (--status says how far it is)');
    const kept = await readRecord<Creator>(join(creatorDir(root, c.slug), 'creator.json'));
    if (kept && pubkeyOf(kept.nostrSk) !== oldPub) {
      await rm(moveFile(root, c.slug), { force: true });
      throw new Error('another run of this has just moved this creator to a new key. Nothing was begun here');
    }
    await syncFolder(creatorDir(root, c.slug));
  }
  const { asOf, next, migration, recovery } = move;
  const successor = pubkeyOf(next.nostrSk);
  // (A relay with little room takes the move for nothing only if it knows the key that signs it.)
  if (c.migration) await publishWorked(o.relays, c.migration, c.nostrSk);
  const took = await o.relays.publish(migration);
  reportPublish(log, `${c.name}: kind ${migration.kind}`, took);
  if (![...took.values()].some((r) => r.ok)) throw new Error('no relay took the move to the new key, so this creator still has the old one: run this again when a relay can be reached');
  reportPublish(log, `${c.name}: kind ${next.migration!.kind}`, await publishWorked(o.relays, next.migration!, next.nostrSk));

  // Announce again under the new key what this creator had: every video as this computer has it, then what only the relays
  // know. Relays keep the newest version alone, which may be of after asOf (these programs sign again now and then, and so
  // may a thief): so of such a one only what agrees with the files here counts (review 55, M11; review 12).
  const said = await o.relays.queryAll({ kinds: [KIND.profile, KIND.blossomServers, KIND.video, KIND.deletion], authors: [oldPub] });
  const newest = newestVersions(said.events.filter((e) => e.kind !== KIND.deletion));
  const before = (e: { created_at: number }) => e.created_at < asOf;
  let reannounced = 0;
  const again = async (ev: { kind: number; content: string; tags: string[][] }) => {
    const tags = [...ev.tags.filter((t) => t[0] !== '='), ...onBehalfOf(identity, successor)];
    reportPublish(log, `${c.name}: re-announce kind ${ev.kind}`, await publishWorked(o.relays, sign({ kind: ev.kind, content: ev.content, tags }, next.nostrSk), next.nostrSk));
    reannounced++;
  };
  if (newest.some((e) => e.kind === KIND.profile)) await again({ kind: KIND.profile, content: JSON.stringify({ name: c.name, about: c.about }), tags: [] });

  const folder = creatorDir(root, c.slug);
  const onRelays = new Map(newest.filter((e) => e.kind === KIND.video).map((e) => [tagValue(e, 'd') ?? '', e]));
  const ours = new Set<string>(); // (the servers that this computer's own records name)
  const deleted = new Set(said.events.filter((e) => e.kind === KIND.deletion && before(e)).flatMap((e) => tagValues(e, 'a')).map((a) => a.split(':').slice(2).join(':')));
  const here = (await readdir(join(folder, 'private')).catch(() => [] as string[])).filter((id) => /^[0-9a-f]{32}$/.test(id));
  for (const id of [...new Set([...here, ...onRelays.keys()])]) {
    const made = await readFile(join(folder, 'private', id, 'announced.json'), 'utf8').then((x) => JSON.parse(x) as { content: string; tags: string[][]; waiting?: true }, () => undefined);
    const relays = onRelays.get(id);
    if (made?.waiting && !relays) {
      log(`${c.name}: not announced again: ${tagValue({ tags: made.tags } as NostrEvent, 'title') ?? id} (${id.slice(0, 8)}…: no relay had taken it)`);
      continue;
    }
    const ev = made && tagValue({ tags: made.tags } as NostrEvent, 'd') === id ? { kind: KIND.video, content: made.content, tags: made.tags } : relays && { kind: KIND.video, content: relays.content, tags: relays.tags };
    if (!ev) continue; // (never announced from here)
    const title = tagValue(ev as NostrEvent, 'title') ?? id;
    if (deleted.has(id) && !relays) {
      log(`${c.name}: not announced again: ${title} (deleted)`);
      continue;
    }
    const v = parseVideo({ ...(relays ?? { id: '', pubkey: oldPub, created_at: asOf - 1, sig: '' }), ...ev } as NostrEvent);
    const own = v && (await readFile(join(folder, 'public', id, 'manifest.json')).catch(() => undefined));
    const why = !v ? 'it cannot be read' : v.keyServer !== keyServerUrl(c) ? `it names another key server, ${v.keyServer}` : !own ? "it is not in this creator's folder here" : createHash('sha256').update(own).digest('hex') !== v.manifestSha256 ? 'its manifest is not the one made here' : undefined;
    if (why) {
      log(`${c.name}: NOT announced again: ${title} (${why}). If it is yours, publish it again.`);
      continue;
    }
    if (ev.tags === made?.tags) for (const u of v!.manifestUrls) ours.add(new URL(u).origin);
    else {
      // Of an older video, whose announcement was not kept: at least the title it was made with.
      const { title: its } = (JSON.parse(own!.toString('utf8')) as SignedManifest).manifest;
      ev.tags = ev.tags.map((x) => (x[0] === 'title' ? ['title', its] : x));
      if (!before(relays!)) log(`${c.name}: ${its} is announced as it was signed on ${new Date(relays!.created_at * 1000).toISOString()}, after the old key stopped counting: check its description and price`);
    }
    await again(ev);
  }
  const list = newest.find((e) => e.kind === KIND.blossomServers);
  if (list) {
    // (One signed since then may be a thief's: of that, the mirrors that this creator's own videos name.)
    const [all, trusted] = [tagValues(list, 'server'), (u: string) => before(list) || (URL.canParse(u) && ours.has(new URL(u).origin))];
    const mirrors = all.filter(trusted);
    if (mirrors.length < all.length) log(`${c.name}: mirrors NOT announced again: ${all.filter((u) => !trusted(u)).join(', ')} (in a list signed after the old key stopped counting, and in no video made here)`);
    if (mirrors.length) {
      log(`${c.name}: mirrors announced again: ${mirrors.join(', ')} (check that they are yours)`);
      await again({ kind: list.kind, content: list.content, tags: list.tags.filter((t) => t[0] !== 'server' || mirrors.includes(t[1]!)) });
    }
  }
  if (o.mints?.length) {
    const info = nutzapInfoEvent({ mints: o.mints, p2pkPubkey: secpPublicKey(next.lockSk), identity }, next.nostrSk);
    reportPublish(log, `${c.name}: kind ${info.kind}`, await publishWorked(o.relays, info, next.nostrSk));
  }
  // Backups: each record is sealed for the old key, and the pieces' keys come from it. First as this computer has them (a thief can date records back), then what only the relays know.
  const [was, is] = [backupSecret(c.nostrSk), backupSecret(next.nostrSk)];
  const kept = join(creatorDir(root, c.slug), 'backups');
  const backups = new Map<string, { d: BackupDescriptor; secret?: string }>();
  for (const f of (await readdir(kept).catch(() => [] as string[])).filter((x) => /^[0-9a-f]{64}\.json$/.test(x))) {
    const own = await readRecord<{ descriptor: BackupDescriptor; secret?: string }>(join(kept, f));
    if (own) backups.set(own.descriptor.manifestSha256, { d: own.descriptor, secret: own.secret });
  }
  for (const ev of (await o.relays.queryAll({ kinds: [KIND.backup], authors: [oldPub], until: asOf - 1 })).events) {
    const b = openBackup(ev, was);
    if (b && !backups.has(b.d.manifestSha256)) backups.set(b.d.manifestSha256, b);
  }
  for (const { d, secret } of backups.values()) reportPublish(log, `${c.name}: re-announce the backup of "${d.title}"`, await publishWorked(o.relays, backupEvent(d, next.nostrSk, d.unique && is, secret), next.nostrSk));
  // (creator.json last: until it names the new key, the next call goes on from the file.)
  await writeRecovery(root, c.slug, recovery);
  await writeWhole(join(creatorDir(root, c.slug), 'creator.json'), JSON.stringify(next, null, 2));
  await syncFolder(creatorDir(root, c.slug));
  await rm(moveFile(root, c.slug), { force: true });
  log(`${c.name}: moved from key ${oldPub.slice(0, 8)}… to ${successor.slice(0, 8)}… (identity ${identity.slice(0, 8)}…); ${reannounced} events re-announced; a new recovery key is in ${recoveryFile(root, c.slug)}`);
  return { creator: next, successor, reannounced, recoveryWords: recovery.words };
}
