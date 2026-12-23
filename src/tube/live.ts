/**
 * Going live (docs/LIVE.md): the live packager (lib/live-packager.ts), each
 * segment to the creator's mirrors as it is made, and a NIP-53 announcement
 * once the first segment can be watched, marked ended at the end.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sha256Hex } from '../lib/crypto.ts';
import type { ContentTerms } from '../lib/keyserver.ts';
import { startLive, type LiveStream } from '../lib/live-packager.ts';
import { KIND, LIVE_REFRESH_SEC, LIVE_TTL_SEC, liveEvent, now, pubkeyOf, sign, uploadBlob, type LiveInfo, type RelayPool } from './nostr.ts';
import { behalf, creatorDir, keyServerUrl, reportPublish, withFreshPins, type Creator } from './publish.ts';

const run = promisify(execFile);

export interface GoLiveOptions {
  /** Media file, read in real time; omit to generate a test pattern. */
  input?: string;
  /** For generated streams: the ffmpeg source, and how long (omit: until stopped). */
  generate?: { source?: string; seconds?: number; tone?: number };
  title: string;
  summary: string;
  hashtags: string[];
  pricePerSegment: number;
  segmentSeconds?: number;
  unit?: string;
  commission?: { max: number; sites?: string[] };
  mint: string;
  mints?: string[];
  blossoms: string[];
  relays: RelayPool;
  root: string;
  log?: (msg: string) => void;
}

export interface LiveHandle {
  streamId: string;
  /** `30311:<pubkey>:<streamId>`. */
  address: string;
  stream: LiveStream;
  /** The announcement is on the relays (after the first segment). */
  announced: Promise<void>;
  /** Stop the stream: the last segment, the end record, then the announcement marked ended. */
  stop(): Promise<void>;
  /** Resolves once the stream is over and announced as ended. */
  done: Promise<{ segments: number }>;
}

/** A preview frame from a segment's plain bytes (shown on the stream's card, as a video's thumbnail is). */
async function frameOf(plain: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'ppk-live-thumb-'));
  try {
    await writeFile(join(dir, 'seg.ts'), plain);
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', join(dir, 'seg.ts'), '-frames:v', '1', '-vf', 'scale=480:-2:out_range=full,format=yuvj420p', '-q:v', '4', join(dir, 'thumb.jpg')]);
    return await readFile(join(dir, 'thumb.jpg'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function goLive(c: Creator, o: GoLiveOptions): Promise<LiveHandle> {
  const log = o.log ?? (() => {});
  const unit = o.unit ?? 'sat';
  const segmentSeconds = o.segmentSeconds ?? 4;
  /** To every mirror at once; the mirrors that took it (none: an error). */
  const upload = async (bytes: Uint8Array, type: string, sha: string, what: string) => {
    // (A hung mirror must not hold the stream: the packager retries a segment no mirror took.)
    const results = await Promise.all(o.blossoms.map((b) => uploadBlob(b, bytes, type, sha, c.nostrSk, what, Math.max(10_000, segmentSeconds * 3000)).then(() => b, (e: Error) => (log(`  ${what} -> ${b}: failed (${e.message})`), undefined))));
    const ok = results.filter((b): b is string => !!b);
    if (!ok.length) throw new Error(`no mirror took ${what}`);
    return ok;
  };
  let image: string[] | undefined;
  const stream = await startLive({
    input: o.input,
    generateSeconds: o.generate?.seconds,
    generateSource: o.generate?.source,
    generateTone: o.generate?.tone,
    title: o.title,
    segmentSeconds,
    pricePerSegment: o.pricePerSegment,
    unit,
    keyServer: keyServerUrl(c),
    mints: o.mints?.length ? o.mints : [o.mint],
    creator: c.manifestKeys,
    outDir: creatorDir(o.root, c.slug),
    log,
    onSegment: async ({ entry, cipher, plain }) => {
      await upload(cipher, 'video/mp2t', entry.cipherSha256, `live segment ${entry.index}`);
      if (entry.index === 0) {
        const jpg = await frameOf(plain).catch(() => undefined);
        if (jpg) {
          const sha = sha256Hex(jpg);
          image = (await upload(jpg, 'image/jpeg', sha, 'preview frame').catch(() => [])).map((b) => `${b}/${sha}.jpg`);
        }
      }
      log(`segment ${entry.index} out (${entry.duration.toFixed(2)} s)`);
    },
  });
  const terms: ContentTerms = o.commission?.max ? { commission: { max: o.commission.max, sites: o.commission.sites ?? [] } } : {};
  await writeFile(join(stream.privateDir, 'terms.json'), JSON.stringify(terms, null, 2), { mode: 0o600 });
  const startBytes = await readFile(join(stream.publicDir, 'start.json'));
  const startSha256 = sha256Hex(startBytes);
  const mirrors = await upload(startBytes, 'application/json', startSha256, 'live start record');
  const starts = now();
  let lastAt = 0;
  const announce = async (status: LiveInfo['status'], ends?: number) => {
    const template = liveEvent({
      // While live, the announcement lapses unless refreshed: a stream that dies without its end is not listed for long.
      ...(status === 'live' ? { expires: now() + LIVE_TTL_SEC } : {}),
      streamId: stream.streamId,
      title: o.title,
      summary: o.summary,
      hashtags: o.hashtags,
      status,
      starts,
      ends,
      image,
      startSha256,
      startUrls: mirrors.map((b) => `${b}/${startSha256}.json`),
      price: { amount: o.pricePerSegment, unit, perSeconds: segmentSeconds },
      keyServer: keyServerUrl(c),
      mint: o.mint,
      commission: terms.commission,
    });
    // A newer version must have a later time, or relays may keep the older one (NIP-01).
    lastAt = Math.max(now(), lastAt + 1);
    const ev = sign({ ...template, created_at: lastAt, tags: [...(await withFreshPins(template.kind, template.tags, { root: o.root, creator: c })), ...behalf(c)] }, c.nostrSk);
    reportPublish(log, `"${o.title}" (${status})`, await o.relays.publish(ev));
  };
  const announced = stream.firstSegment.then(() => announce('live'));
  announced.catch(() => {});
  let refresh: ReturnType<typeof setInterval> | undefined;
  void announced.then(() => {
    if (ended) return;
    refresh = setInterval(() => void announce('live').catch((e: Error) => log(`refreshing the announcement: ${e.message}`)), LIVE_REFRESH_SEC * 1000);
  }, () => undefined);
  let ended = false;
  // (Each version's time is later than the one before, so a refresh in flight never outlives 'ended'.)
  void stream.done.catch(() => undefined).finally(() => ((ended = true), clearInterval(refresh)));
  const done = stream.done.then(async (end) => {
    await announced.catch(() => undefined);
    await announce('ended', now());
    return { segments: end.body.segments };
  });
  done.catch(() => {});
  return {
    streamId: stream.streamId,
    address: `${KIND.live}:${pubkeyOf(c.nostrSk)}:${stream.streamId}`,
    stream,
    announced,
    done,
    async stop() {
      await stream.stop();
      await done.catch(() => undefined);
    },
  };
}
