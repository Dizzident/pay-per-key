/**
 * Going live (docs/LIVE.md): the live packager (lib/live-packager.ts), each
 * segment to the creator's mirrors as it is made, and a NIP-53 announcement
 * once the first segment can be watched, marked ended at the end.
 */
import type { ChatSetting } from '../lib/tiers.ts';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sha256Hex } from '../lib/crypto.ts';
import type { ContentTerms } from '../lib/keyserver.ts';
import { startLive, type LiveStream } from '../lib/live-packager.ts';
import { KIND, LIVE_REFRESH_SEC, LIVE_TTL_SEC, liveEvent, now, pubkeyOf, sign, uploadBlob, type LiveInfo, type RelayPool, publishWorked } from './nostr.ts';
import { behalf, creatorDir, keyServerUrl, reportPublish, withFreshPins, type Creator } from './publish.ts';

const run = promisify(execFile);

export interface GoLiveOptions {
  /** Its chat and tiers (docs/CHAT.md). Omit for none. */
  chat?: ChatSetting;
  /** Media file, read in real time; omit to generate a test pattern. */
  input?: string;
  /** For generated streams: the ffmpeg source, and how long (omit: until stopped). */
  generate?: { source?: string; seconds?: number; tone?: number };
  title: string;
  summary: string;
  hashtags: string[];
  pricePerSegment: number;
  /** The least that starting it costs (lib/min-buy.ts). Default: no minimum. */
  minBuy?: number;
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
  /**
   * To every mirror: on once all have answered, or 2 s after the first took it, with the mirrors that took it
   * by then (a hung mirror must not hold going live: review round 3). Viewers also look for it by hash.
   */
  const upload = (bytes: Uint8Array, type: string, sha: string, what: string) =>
    new Promise<string[]>((resolve, reject) => {
      if (!o.blossoms.length) return reject(new Error(`no mirror to take ${what}`));
      const took: string[] = [];
      let pending = o.blossoms.length;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const done = () => (clearTimeout(grace), took.length ? resolve([...took]) : reject(new Error(`no mirror took ${what}`)));
      for (const b of o.blossoms)
        uploadBlob(b, bytes, type, sha, c.nostrSk, what, Math.max(10_000, segmentSeconds * 3000))
          .then(
            () => void (took.push(b), (grace ??= setTimeout(done, 2000))),
            (e: Error) => log(`  ${what} -> ${b}: failed (${e.message})`),
          )
          .finally(() => void (--pending === 0 && done()));
    });
  /** Mirrors that failed or timed out lately, and until when they are left out of segment uploads. */
  const resting = new Map<string, number>();
  /**
   * A segment: on as soon as one mirror has it (viewers try the next mirror for one that lacks it); the others
   * finish meanwhile. A hung mirror must not hold the stream: one that fails or times out rests for 30 s (review
   * round 2: waiting for every mirror held each segment for the hung one's timeout).
   */
  const uploadSegment = (bytes: Uint8Array, sha: string, what: string) => {
    const now = Date.now();
    const awake = o.blossoms.filter((b) => (resting.get(b) ?? 0) <= now);
    const tries = (awake.length ? awake : o.blossoms).map((b) =>
      uploadBlob(b, bytes, 'video/mp2t', sha, c.nostrSk, what, Math.max(10_000, segmentSeconds * 3000)).then(
        () => void resting.delete(b),
        (e: Error) => {
          if ((resting.get(b) ?? 0) <= Date.now()) log(`  ${what} -> ${b}: failed (${e.message}); left out for 30 s`);
          resting.set(b, Date.now() + 30_000);
          throw e;
        },
      ),
    );
    return Promise.any(tries).catch(() => {
      throw new Error(`no mirror took ${what}`);
    });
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
    minBuy: o.minBuy,
    unit,
    keyServer: keyServerUrl(c),
    mints: o.mints?.length ? o.mints : [o.mint],
    creator: c.manifestKeys,
    chat: o.chat,
    outDir: creatorDir(o.root, c.slug),
    log,
    onSegment: async ({ entry, cipher, plain }) => {
      await uploadSegment(cipher, entry.cipherSha256, `live segment ${entry.index}`);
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
    reportPublish(log, `"${o.title}" (${status})`, await publishWorked(o.relays, ev, c.nostrSk));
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

/**
 * Ctrl-C, a closed terminal, or a service manager's stop: the stream ends properly (its last segment, the
 * signed end record, the announcement marked ended), so viewers settle at its end (review M2).
 * - One Ctrl-C under `npm run` arrives twice, a few ms apart (the terminal signals the process group, and npm
 *   passes its own on): a second Ctrl-C quits at once only a second or more after the first (round 2). A
 *   hangup or SIGTERM after the first signal is ignored: Ctrl-C, then closing the window, still ends the
 *   stream properly (round 3).
 * - A closed terminal makes writes to it fail (EIO): ignored, so the stream can still end (round 2).
 * ffmpeg stops with this process however it ends (lib/live-packager.ts).
 */
export function endOnSignals(stop: () => Promise<unknown>, log: (msg: string) => void = console.log) {
  const ignore = () => undefined;
  process.stdout.on('error', ignore);
  process.stderr.on('error', ignore);
  let first = 0;
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.on(sig, () => {
      if (first) {
        if (sig === 'SIGINT' && Date.now() - first >= 1000) process.exit(130);
        return;
      }
      first = Date.now();
      log('ending the stream… (Ctrl-C again, after a second, to quit at once)');
      void stop();
    });
}
