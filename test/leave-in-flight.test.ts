/**
 * Leaving a video while a key purchase is in flight (found by the channel
 * browser smoke at the merge, 2026-12-23). The page settles the viewing's
 * channels as the viewer leaves (app.ts cleanup), but did not stop its key
 * purchases first: one still in flight, or asked for as the player was torn
 * down, ran after the close and opened a new channel to the key server,
 * paid a key on it, and left it open with the viewer's money in it (for
 * "Close all", whose take-back tells the creator and the mint the viewer is
 * back).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { KeySession } from '../src/web/session.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

/** The browser's store (src/web/local-store.ts): an entry per item. */
const entriesLike = (): ProofStore => {
  const items = new Map<string, string>();
  let single: string | null = null;
  return {
    load: async () => single,
    save: async (d) => void (single = d || null),
    entries: { all: () => new Map(items), get: (id) => items.get(id) ?? null, set: (id, d) => void items.set(id, d), remove: (id) => void items.delete(id) },
  };
};

describe('leaving a viewing while a key purchase is in flight (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-leave-in-flight-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 24, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'leave' });
  });
  after(async () => {
    await ks.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
  });

  for (const [when, ask] of [
    ['in flight as the viewer leaves', 'before'],
    ['asked for as the player is torn down', 'after'],
  ] as const)
    it(`a key purchase ${when} opens no channel after the viewing's close`, { timeout: 60_000 }, async () => {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(60);
      const payer = await ChannelPayer.load(wallet, entriesLike());
      const s = new KeySession(video.signed.manifest, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, onEvent: () => undefined });
      await s.buyKey(0);
      assert.equal(payer.openIn(s.scope).length, 1, 'the viewing has its channel');
      // The viewer leaves: the page settles the viewing (app.ts cleanup), with a purchase in flight.
      let next: Promise<unknown>;
      let settled: ReturnType<KeySession['settleChannels']>;
      if (ask === 'before') {
        next = s.buyKey(1).catch((e: Error) => e);
        settled = s.settleChannels();
      } else {
        settled = s.settleChannels();
        next = s.buyKey(1).catch((e: Error) => e);
      }
      await Promise.all([settled, next]);
      await new Promise((r) => setTimeout(r, 500));
      const left = payer.openIn(s.scope);
      assert.deepEqual(
        { open: left.length, inChannels: payer.list().reduce((n, c) => n + (c.state === 'open' ? c.balance - c.used : 0), 0) },
        { open: 0, inChannels: 0 },
        `nothing of the viewing is left open after it settled (${left.length} open)`,
      );
    });
});
