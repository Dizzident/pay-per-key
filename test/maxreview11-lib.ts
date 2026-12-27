/** Shared by test/maxreview11-closing.test.ts (MAXREVIEW3.md, finding 33): many channels, at a mint that limits how often it is asked. */
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { restMs } from '../src/lib/mint-manners.ts';
import { Cleanup, makeVideo } from './reviewret-lib.ts';
import { putVideo } from './maxreview-lib.ts';
import { front, type Answer } from './maxreview3-lib.ts';

export const LIFETIME = 3600;
/** A clock that stands still, but for what the test moves it on. */
export function clock(clean: Cleanup) {
  const real = Date.now;
  clean.add(() => void (Date.now = real));
  const c = { at: 0, stop: () => void ((t0) => (Date.now = () => t0 + c.at))(real()) };
  return c;
}
/** A key server, and the mint as it sees it. */
export async function shop(clean: Cleanup, channels: { sweepDelaySec?: [number, number]; fullWithinSec?: number } = {}) {
  const mint = await front(clean);
  const out = await mkdtemp(join(tmpdir(), 'ppk-maxreview11-'));
  clean.add(() => rm(out, { recursive: true, force: true }));
  const log: string[] = [];
  const ks = await startKeyServer({ outDir: out, mintUrl: mint.url, stateFile: join(out, 'ks.db'), log: (m) => void log.push(m), channels: { privkey: newSecpKey().sk, checkMs: 3_600_000, checkOutputsMs: 3_600_000, ...channels } });
  clean.add(() => ks.close().catch(() => undefined));
  /** A video of 16 keys at this price each. */
  const film = async (price: number) => {
    const v = makeVideo({ segments: 16, bytes: 16, price });
    await putVideo(out, v);
    return (i: number) => `${ks.url}/content/${v.manifest.contentId}/key/${i % 16}`;
  };
  return { ks, mint, log, film };
}
export type Shop = Awaited<ReturnType<typeof shop>>;
/** `n` viewers buy a key each, each from a channel of its own. In a program of theirs: what a mint lets through is known to all in one. */
export async function viewers(s: Shop, n: number, price = 1, lifetime = LIFETIME) {
  const key = await s.film(price);
  const o = { mint: s.mint.url, ks: s.ks.url, keys: Array.from({ length: 16 }, (_, i) => key(i)), n, price, lifetime };
  await promisify(execFile)(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./maxreview11-viewers.ts', import.meta.url)), JSON.stringify(o)]);
}
/** cashu/mint/limit.py of Nutshell 0.22.1, on unless switched off: 20 swaps a minute for an address, each try starts the minute anew. All of these are at one address. */
export function oneAddress(...mints: { instead?: (path: string) => Answer | undefined }[]) {
  let [n, until] = [0, 0];
  for (const mint of mints)
    mint.instead = (path) => {
      if (path !== '/v1/swap') return undefined;
      if (Date.now() >= until) n = 0;
      until = Date.now() + 60_000;
      return ++n > 20 ? [429, '{"detail":"Rate limit exceeded."}'] : undefined;
    };
}
/** Time passes until `end`: each looks every 30 seconds, and as soon as its rest is over, as its own timers have it. */
export async function pass(c: { at: number }, end: number, look: { mint: { url: string }; ks: { closeExpiringChannels: () => Promise<unknown> } }[]) {
  const ticks = look.map((_, i) => c.at + (30_000 * i) / look.length);
  const rests = look.map(() => Infinity);
  for (;;) {
    const next = look.map((_, i) => Math.min(ticks[i]!, rests[i]!));
    const i = next.indexOf(Math.min(...next));
    if (next[i]! >= end) return void (c.at = end);
    c.at = next[i]!;
    if (c.at >= ticks[i]!) ticks[i]! += 30_000;
    await look[i]!.ks.closeExpiringChannels();
    const rest = restMs(look[i]!.mint.url);
    rests[i] = rest ? c.at + rest + 20 : Infinity;
  }
}
