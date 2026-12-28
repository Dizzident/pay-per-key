/**
 * Package a live stream as it is made (docs/LIVE.md). ffmpeg reads the input
 * in real time and cuts HLS segments; each finished segment gets its own key
 * and IV, as a video's do. In order, for each:
 *
 *  1. the key is stored (private/<id>/keys.json), so the key server can sell it;
 *  2. the encrypted bytes go to the uploader (the creator's mirrors);
 *  3. the signed entry is added to the window (public/<id>/live.json).
 *
 * A viewer learns of a segment only from step 3, so its bytes and key exist
 * by then. On stop (or the end of the input), the last segment, then the
 * signed end record.
 */
import { checkSize, minimum, rateLimit } from './packager.ts';
import { keepChat, makeChat } from '../tube/chat.ts';
import type { ChatSetting } from './tiers.ts';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson } from './canonical.ts';
import { encryptSegment, newIv, newSegmentKey, sha256Hex, signEd25519, type CreatorKeys } from './crypto.ts';
import { liveSegmentUri, type LiveEnd, type LiveEntry, type LiveStart, type LiveWindow, type Signed } from './live.ts';

export interface LiveOptions {
  /** Input media (read in real time). If omitted, a generated test pattern of `generateSeconds` (or until stopped). */
  input?: string;
  generateSeconds?: number;
  generateSource?: string;
  generateTone?: number;
  title: string;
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
  /** Output root, as for a video: public/<streamId> and private/<streamId>. */
  outDir: string;
  /**
   * Called with each segment before its entry is shown (upload it to mirrors here). Its entry is shown
   * only once this succeeds: a failure is retried (later segments wait), and a viewer is never shown a
   * segment no mirror has (review M4). If the stream is stopped while it still fails, the stream ends before it.
   */
  onSegment?: (s: { entry: LiveEntry; cipher: Buffer; plain: Buffer }) => Promise<void>;
  log?: (msg: string) => void;
}

export interface LiveStream {
  streamId: string;
  start: Signed<LiveStart>;
  publicDir: string;
  privateDir: string;
  /** The first segment's entry is shown (the stream can be announced). */
  firstSegment: Promise<void>;
  /** Stop: ffmpeg finishes the segment it is on, then the end record is written. */
  stop(): Promise<void>;
  /** Resolves with the end record once the stream is over (stopped or the input ended). */
  done: Promise<Signed<LiveEnd>>;
}

const sign = <T>(body: T, creator: CreatorKeys): Signed<T> => ({ body, signature: signEd25519(canonicalJson(body), creator.privateKeyPem) });

/** Written whole and renamed into place: a reader never sees half a file. */
async function writeAtomic(file: string, data: string, mode?: number) {
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, data, mode === undefined ? undefined : { mode });
  await rename(tmp, file);
}

/** Segments ffmpeg has finished: those its playlist lists. */
function listedSegments(playlist: string): { file: string; duration: number }[] {
  const out: { file: string; duration: number }[] = [];
  let pending: number | undefined;
  for (const line of playlist.split('\n').map((l) => l.trim())) {
    if (line.startsWith('#EXTINF:')) pending = parseFloat(line.slice(8));
    else if (line && !line.startsWith('#') && pending !== undefined) {
      out.push({ file: line, duration: pending });
      pending = undefined;
    }
  }
  return out;
}

export async function startLive(opts: LiveOptions): Promise<LiveStream> {
  const log = opts.log ?? (() => {});
  const S = opts.segmentSeconds;
  const streamId = randomBytes(16).toString('hex');
  const chat = opts.chat && makeChat(opts.chat);
  const start = sign<LiveStart>(
    {
      version: 1,
      type: 'live-start',
      streamId,
      title: opts.title,
      creator: opts.creator.publicKey,
      keyServer: opts.keyServer.replace(/\/$/, ''),
      unit: opts.unit,
      mints: opts.mints,
      startedAt: new Date().toISOString(),
      segmentSeconds: S,
      price: opts.pricePerSegment,
      ...(minimum(opts.minBuy) && { minBuy: opts.minBuy }),
      ...(chat && { chat: chat.terms }),
    },
    opts.creator,
  );
  const publicDir = join(opts.outDir, 'public', streamId);
  const privateDir = join(opts.outDir, 'private', streamId);
  await mkdir(publicDir, { recursive: true });
  await mkdir(privateDir, { recursive: true, mode: 0o700 });
  const work = await mkdtemp(join(tmpdir(), 'ppk-live-'));
  const keys: string[] = [];
  const entries: Signed<LiveEntry>[] = [];
  const windowFile = join(publicDir, 'live.json');
  const writeWindow = (end?: Signed<LiveEnd>) => writeAtomic(windowFile, JSON.stringify({ start, entries, ...(end ? { end } : {}) } satisfies LiveWindow));
  if (chat) await keepChat(opts.outDir, privateDir, chat.secrets);
  await writeFile(join(publicDir, 'start.json'), JSON.stringify(start, null, 2));
  await writeAtomic(join(privateDir, 'keys.json'), JSON.stringify({ contentId: streamId, keys }), 0o600);
  await writeWindow();

  const input = opts.input
    ? ['-re', '-i', opts.input]
    : [
        '-re', '-f', 'lavfi', '-i', opts.generateSource ?? 'testsrc2=size=640x360:rate=25',
        '-re', '-f', 'lavfi', '-i', `sine=frequency=${opts.generateTone ?? 440}`,
        ...(opts.generateSeconds ? ['-t', String(opts.generateSeconds)] : []),
      ];
  // ffmpeg ends with this process however it ends, a crash or kill -9 included (review M2): a shell holds
  // its stdin, and when that closes (stop() closes it; the system does when this process dies) it sends
  // ffmpeg SIGTERM, on which ffmpeg finishes the segment it is on. (SIGTERM, not SIGINT: a background job
  // of a non-interactive shell starts with SIGINT ignored, and with /dev/null for stdin: hence fd 3.)
  const ffArgs = [
      '-hide_banner', '-loglevel', 'error', '-y',
      ...input,
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', ...rateLimit(S),
      '-force_key_frames', `expr:gte(t,n_forced*${S})`,
      '-c:a', 'aac', '-b:a', '96k',
      '-f', 'hls', '-hls_time', String(S), '-hls_list_size', '0', '-hls_playlist_type', 'event',
      '-hls_segment_filename', join(work, 'seg%05d.ts'),
      join(work, 'live.m3u8'),
  ];
  const ff = spawn('sh', ['-c', 'exec 3<&0; ffmpeg "$@" </dev/null 3<&- & f=$!; (cat <&3 >/dev/null; kill -TERM $f) >/dev/null 2>&1 & wait $f', 'sh', ...ffArgs], { stdio: ['pipe', 'ignore', 'pipe'] });
  ff.stdin.on('error', () => undefined); // (the shell gone first)
  let stderr = '';
  ff.stderr.on('data', (d: Buffer) => void (stderr = (stderr + d.toString()).slice(-2000)));
  const exited = new Promise<number | null>((resolve) => ff.on('close', (code) => resolve(code)));

  let firstDone!: () => void;
  let firstFailed!: (e: Error) => void;
  const firstSegment = new Promise<void>((res, rej) => ((firstDone = res), (firstFailed = rej)));
  firstSegment.catch(() => {});

  /** One segment at a time, in order. */
  async function take(seg: { file: string; duration: number }) {
    const index = entries.length;
    const plain = await readFile(join(work, seg.file));
    const key = newSegmentKey();
    const iv = newIv();
    const cipher = encryptSegment(plain, key, iv);
    try {
      checkSize(cipher.length, index);
    } catch (e) {
      log(`error: ${(e as Error).message}`); // (the stream goes on: the next ones may be smaller)
    }
    await writeFile(join(publicDir, liveSegmentUri(index)), cipher);
    keys.push(Buffer.from(key).toString('hex'));
    await writeAtomic(join(privateDir, 'keys.json'), JSON.stringify({ contentId: streamId, keys }), 0o600);
    const entry: LiveEntry = { type: 'live-entry', streamId, index, duration: seg.duration, iv: Buffer.from(iv).toString('hex'), cipherSha256: sha256Hex(cipher), plainSha256: sha256Hex(plain), madeAt: Math.floor(Date.now() / 1000) };
    for (let attempt = 1; opts.onSegment; attempt++) {
      try {
        await opts.onSegment({ entry, cipher, plain });
        break;
      } catch (e) {
        if (!polling) throw new Error(`segment ${index} could not be uploaded (${(e as Error).message}): the stream ends before it`);
        log(`segment ${index}: upload failed (${(e as Error).message}); trying again, later segments wait`);
        await new Promise((r) => setTimeout(r, Math.min(5000, 500 * attempt)));
      }
    }
    entries.push(sign(entry, opts.creator));
    await writeWindow();
    if (index === 0) firstDone();
  }

  let polling = true;
  const poll = (async () => {
    const file = join(work, 'live.m3u8');
    try {
      for (;;) {
        const finished = !polling;
        const listed = listedSegments(await readFile(file, 'utf8').catch(() => ''));
        for (const seg of listed.slice(entries.length)) await take(seg);
        if (finished) return;
        await new Promise((r) => setTimeout(r, 200));
      }
    } catch (e) {
      // Nothing more can be shown in order: end the stream at the entries shown, rather than leave ffmpeg
      // running with no one taking its segments (review M2).
      log(`stream ${streamId.slice(0, 8)}…: ${(e as Error).message}; ending it`);
      polling = false;
      ff.stdin.end();
    }
  })();

  const done = (async () => {
    const code = await exited;
    ff.stdin.end(); // (the shell's watcher, when ffmpeg ended by itself)
    polling = false;
    try {
      await poll; // the rest of what ffmpeg listed, the last segment included
      if (code !== 0 && code !== 255) log(`ffmpeg exited with ${code}: ${stderr.trim().split('\n').pop() ?? ''}`);
      if (!entries.length) throw new Error(`the stream produced no segments (ffmpeg: ${stderr.trim().split('\n').pop() ?? code})`);
      const end = sign<LiveEnd>({ type: 'live-end', streamId, segments: entries.length, endedAt: new Date().toISOString() }, opts.creator);
      await writeWindow(end);
      log(`stream ${streamId.slice(0, 8)}… ended after ${entries.length} segments`);
      return end;
    } catch (e) {
      firstFailed(e as Error);
      throw e;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  })();
  done.catch(() => {});

  return {
    streamId,
    start,
    publicDir,
    privateDir,
    firstSegment,
    done,
    async stop() {
      ff.stdin.end(); // ffmpeg is sent SIGTERM: it finishes the segment it is on
      await done.catch(() => undefined);
    },
  };
}
