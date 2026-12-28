import { keepChat, makeChat } from '../tube/chat.ts';
import type { ChatSetting } from './tiers.ts';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { encryptSegment, newIv, newSegmentKey, sha256Hex, signManifest, type CreatorKeys } from './crypto.ts';
import { readRecord } from './file-store.ts';
import { validMinBuy } from './min-buy.ts';
import { syncFolder, writeWhole } from './write-whole.ts';
import { computeContentId, hlsPlaylist, type Manifest, type Rendition, type RenditionSegment, type SegmentEntry, type SignedManifest } from './manifest.ts';

const run = promisify(execFile);

/**
 * Largest encrypted segment. The private way to a mirror carries 16 MiB at most in one answer, headers and padding
 * included (OHTTP_MAX_MESSAGE): a viewer could fetch a larger one only by showing the mirror their address.
 */
export const MAX_SEGMENT = 15 << 20;
/** ffmpeg arguments that keep segments of this length below MAX_SEGMENT: 4 s at 22 Mbit/s, far above what 1080p takes. */
export const rateLimit = (seconds: number) => {
  const kbps = Math.floor((MAX_SEGMENT * 8 * 0.9) / 1000 / (seconds + 1));
  return ['-maxrate', `${kbps}k`, '-bufsize', `${kbps}k`];
};
export const checkSize = (bytes: number, index: number) => {
  if (bytes > MAX_SEGMENT) throw new Error(`segment ${index} is ${(bytes / 1e6).toFixed(1)} MB, and viewers can fetch ${(MAX_SEGMENT / 1e6).toFixed(1)} MB at most: use shorter segments`);
};

export interface PackageOptions {
  /** Input media file. If omitted, a synthetic test pattern of `generateSeconds` is used. */
  input?: string;
  generateSeconds?: number;
  /** ffmpeg lavfi video source for generated content (default testsrc2), e.g. `mandelbrot=size=640x360:rate=25`. */
  generateSource?: string;
  /** Tone frequency for generated audio (default 440 Hz). */
  generateTone?: number;
  /** Also write an unencrypted preview frame (`thumb.jpg`) to the public directory. */
  thumbnail?: boolean;
  title: string;
  /**
   * Lower-quality renditions to add, by picture height (e.g. [240, 144]), for
   * adaptive bitrate. They are cut at the same keyframes and encrypted with the
   * same keys as the main rendition.
   */
  renditions?: { height: number; videoKbps: number }[];
  segmentSeconds: number;
  pricePerSegment: number;
  /** The least that starting it costs (lib/min-buy.ts). Default: no minimum. */
  minBuy?: number;
  unit: string;
  keyServer: string;
  mints: string[];
  creator: CreatorKeys;
  /** Its chat and tiers (docs/CHAT.md). */
  chat?: ChatSetting;
  /** Output root. Public files go to <out>/public/<contentId>, secrets to <out>/private/<contentId>. */
  outDir: string;
}

export interface PackageResult {
  contentId: string;
  publicDir: string;
  privateDir: string;
  signed: SignedManifest;
  /** Path of the preview frame, when `thumbnail` was requested. */
  thumbnail?: string;
}

/** A creator's minimum, if there is one; throws on what no viewer would take. */
export function minimum(min: number | undefined): number {
  if (!validMinBuy(min)) throw new Error(`the minimum buy must be a whole number, 0 at least (not ${min})`);
  return min ?? 0;
}

/** Split media into HLS segments with ffmpeg (unencrypted, in a temp dir). */
async function segment(opts: PackageOptions, workDir: string, scale?: { height: number; videoKbps: number }, prefix = ''): Promise<{ file: string; duration: number }[]> {
  const S = opts.segmentSeconds;
  const inputArgs = opts.input
    ? ['-i', opts.input]
    : [
        '-f', 'lavfi', '-i', opts.generateSource ?? 'testsrc2=size=640x360:rate=25',
        '-f', 'lavfi', '-i', `sine=frequency=${opts.generateTone ?? 440}`,
        '-t', String(opts.generateSeconds ?? 12),
      ];
  await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    ...inputArgs,
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
    ...(scale ? ['-vf', `scale=-2:${scale.height}`, '-b:v', `${scale.videoKbps}k`, '-maxrate', `${scale.videoKbps * 1.5}k`, '-bufsize', `${scale.videoKbps * 2}k`] : rateLimit(S)),
    '-force_key_frames', `expr:gte(t,n_forced*${S})`,
    '-c:a', 'aac', '-b:a', scale ? '64k' : '96k',
    '-f', 'hls', '-hls_time', String(S), '-hls_playlist_type', 'vod',
    '-hls_segment_filename', join(workDir, `${prefix}seg%03d.ts`),
    join(workDir, `${prefix}source.m3u8`),
  ]);
  const playlist = await readFile(join(workDir, `${prefix}source.m3u8`), 'utf8');
  const out: { file: string; duration: number }[] = [];
  let pending: number | undefined;
  for (const line of playlist.split('\n').map((l) => l.trim())) {
    if (line.startsWith('#EXTINF:')) pending = parseFloat(line.slice(8));
    else if (line && !line.startsWith('#') && pending !== undefined) {
      out.push({ file: line, duration: pending });
      pending = undefined;
    }
  }
  if (out.length === 0) throw new Error('ffmpeg produced no segments');
  return out;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** Width and height of the video in a segment file. */
async function dimensions(file: string): Promise<{ width: number; height: number }> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', file]);
  // (JSON: in plain lines an older ffprobe names the stream twice, in its program and by itself.)
  const { width, height } = (JSON.parse(stdout) as { streams?: { width?: number; height?: number }[] }).streams?.[0] ?? {};
  if (!width || !height) throw new Error('ffprobe tells no size of the video');
  return { width, height };
}

/**
 * Package media for pay-per-key distribution:
 *  - every segment gets its own random AES-128 key and IV,
 *  - encrypted segments + a standard HLS playlist + a signed manifest are public,
 *  - the keys are written to a private directory for the creator's key server only.
 */
export async function packageContent(opts: PackageOptions): Promise<PackageResult> {
  const work = await mkdtemp(join(tmpdir(), 'ppk-'));
  try {
    const segs = await segment(opts, work);
    const createdAt = new Date().toISOString();
    const keys: string[] = [];
    const entries: SegmentEntry[] = [];
    const ciphers: Buffer[] = [];

    for (const [i, s] of segs.entries()) {
      const plain = await readFile(join(work, s.file));
      const key = newSegmentKey();
      const iv = newIv();
      const cipher = encryptSegment(plain, key, iv);
      checkSize(cipher.length, i);
      keys.push(hex(key));
      ciphers.push(cipher);
      entries.push({
        index: i,
        uri: `seg${String(i).padStart(3, '0')}.ts`,
        duration: s.duration,
        iv: hex(iv),
        cipherSha256: sha256Hex(cipher),
        plainSha256: sha256Hex(plain),
        price: opts.pricePerSegment,
      });
    }

    const base: Omit<Manifest, 'contentId'> = {
      version: 1,
      title: opts.title,
      creator: opts.creator.publicKey,
      keyServer: opts.keyServer.replace(/\/$/, ''),
      unit: opts.unit,
      mints: opts.mints,
      createdAt,
      ...(minimum(opts.minBuy) && { minBuy: opts.minBuy }),
      segments: entries,
    };
    // Lower renditions: same cuts (checked), same keys, fresh IVs.
    const extra: { rendition: Rendition; ciphers: Buffer[] }[] = [];
    for (const [r, spec] of (opts.renditions ?? []).entries()) {
      const prefix = `r${r + 1}-`;
      const rs = await segment(opts, work, spec, prefix);
      if (rs.length !== segs.length || rs.some((x, i) => Math.abs(x.duration - segs[i]!.duration) > 0.05))
        throw new Error(`rendition ${spec.height}p is cut differently from the main one (${rs.length} vs ${segs.length} segments)`);
      const rc: Buffer[] = [];
      const rsegs: RenditionSegment[] = [];
      let bytes = 0;
      for (const [i, x] of rs.entries()) {
        const plain = await readFile(join(work, x.file));
        const iv = newIv();
        const cipher = encryptSegment(plain, Buffer.from(keys[i]!, 'hex'), iv);
        bytes += cipher.length;
        rc.push(cipher);
        rsegs.push({ uri: `r${r + 1}/seg${String(i).padStart(3, '0')}.ts`, iv: hex(iv), cipherSha256: sha256Hex(cipher), plainSha256: sha256Hex(plain) });
      }
      const dur = rs.reduce((t, x) => t + x.duration, 0);
      extra.push({ rendition: { ...(await dimensions(join(work, rs[0]!.file))), bandwidth: Math.round((bytes * 8) / dur), segments: rsegs }, ciphers: rc });
    }
    if (extra.length) {
      const dur = segs.reduce((t, x) => t + x.duration, 0);
      base.video = { ...(await dimensions(join(work, segs[0]!.file))), bandwidth: Math.round((ciphers.reduce((t, c) => t + c.length, 0) * 8) / dur) };
      base.renditions = extra.map((x) => x.rendition);
    }
    const chat = opts.chat && makeChat(opts.chat);
    const manifest: Manifest = { ...base, contentId: computeContentId(base), ...(chat && { chat: chat.terms }) };
    const signed = signManifest(manifest, opts.creator.privateKeyPem);

    const publicDir = join(opts.outDir, 'public', manifest.contentId);
    const privateDir = join(opts.outDir, 'private', manifest.contentId);
    await mkdir(publicDir, { recursive: true });
    await mkdir(privateDir, { recursive: true, mode: 0o700 });

    for (const [i, e] of entries.entries()) await writeFile(join(publicDir, e.uri), ciphers[i]!);
    for (const [r, x] of extra.entries()) {
      await mkdir(join(publicDir, `r${r + 1}`), { recursive: true });
      for (const [i, seg] of x.rendition.segments.entries()) await writeFile(join(publicDir, seg.uri), x.ciphers[i]!);
    }
    await writeFile(join(publicDir, 'manifest.json'), JSON.stringify(signed, null, 2));
    await writeFile(join(publicDir, 'index.m3u8'), hlsPlaylist(manifest));
    let thumbnail: string | undefined;
    if (opts.thumbnail) {
      // A free, unencrypted preview frame from the middle of the video.
      thumbnail = join(publicDir, 'thumb.jpg');
      const mid = segs[Math.floor(segs.length / 2)]!;
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', join(work, mid.file), '-frames:v', '1', '-vf', 'scale=480:-2:out_range=full,format=yuvj420p', '-q:v', '4', thumbnail]);
    }
    await writeFile(join(privateDir, 'keys.json'), JSON.stringify({ contentId: manifest.contentId, keys }, null, 2), { mode: 0o600 });
    if (chat) await keepChat(opts.outDir, privateDir, chat.secrets);
    // (On the disk, before anything says that this video is made.)
    for (const dir of [publicDir, privateDir]) await syncAll(dir);
    await addToCatalog(join(opts.outDir, 'public'), {
      contentId: manifest.contentId,
      title: manifest.title,
      segments: entries.length,
      duration: entries.reduce((t, e) => t + e.duration, 0),
      price: opts.pricePerSegment,
      unit: opts.unit,
      createdAt,
    });

    return { contentId: manifest.contentId, publicDir, privateDir, signed, thumbnail };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Every file in a folder, and the folder itself. */
async function syncAll(dir: string): Promise<void> {
  for (const f of await readdir(dir, { withFileTypes: true })) {
    if (f.isDirectory()) await syncAll(join(dir, f.name));
    else {
      const h = await open(join(dir, f.name), 'r+');
      await h.sync().finally(() => h.close());
    }
  }
  await syncFolder(dir);
  await syncFolder(dirname(dir));
}

export { hlsPlaylist } from './manifest.ts';

export interface CatalogEntry {
  contentId: string;
  title: string;
  segments: number;
  duration: number;
  price: number;
  unit: string;
  createdAt: string;
}

/** Public list of packaged content (unsigned convenience index; each manifest is signed). */
async function addToCatalog(publicRoot: string, entry: CatalogEntry) {
  const file = join(publicRoot, 'catalog.json');
  const list = (await readRecord<CatalogEntry[]>(file)) ?? [];
  await writeWhole(file, JSON.stringify([...list.filter((e) => e.contentId !== entry.contentId), entry], null, 2), 0o644);
}
