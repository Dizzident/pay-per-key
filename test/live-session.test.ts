/**
 * Live streams, Phase 3 (docs/plans/LIVE_PLAN.md): a viewer's KeySession pays
 * for a stream by channel while it is being made, its entries arriving as it
 * plays; the same code the app runs, without the browser.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer, type ChannelPayerOptions } from '../src/lib/channel-payer.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { startLive } from '../src/lib/live-packager.ts';
import { liveManifest, liveSegment, verifyLiveEntry, verifyLiveStart, type LiveWindow } from '../src/lib/live.ts';
import { KeySession } from '../src/web/session.ts';
/** Change swept at the close: these tests check the wallet right after a settle (the default sweeps later: review 2026-12-23, item 6). */
const SWEEP_NOW: ChannelPayerOptions = { changeDelaySec: [0, 0] };

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

const entriesLike = (): ProofStore => {
  const items = new Map<string, string>();
  let single: string | null = null;
  return {
    load: async () => single,
    save: async (d) => void (single = d || null),
    entries: { all: () => new Map(items), get: (id) => items.get(id) ?? null, set: (id, d) => void items.set(id, d), remove: (id) => void items.delete(id) },
  };
};

describe('watching a live stream (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-live-session-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
  });
  after(async () => {
    await ks.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
  });

  it('buys each key through one channel as its segment is made, then settles with the change back', { timeout: 90_000 }, async () => {
    const creator = generateCreatorKeys();
    const live = await startLive({ generateSeconds: 6, segmentSeconds: 1, title: 'on air', pricePerSegment: 1, unit: 'sat', keyServer: ks.url, mints: [MINT], creator, outDir: root });
    await live.firstSegment;
    const window = async (from?: number) => (await (await fetch(`${ks.url}/live/${live.streamId}${from === undefined ? '' : `?from=${from}`}`)).json()) as LiveWindow;

    // Join: the start record, then the newest entries.
    const first = await window();
    const start = verifyLiveStart(first.start, creator.publicKey);
    assert.ok(start.ok);
    const m = liveManifest(start.value);
    for (const e of first.entries) m.segments[e.body.index] = liveSegment(e.body, start.value);
    const joinedAt = first.entries[0]!.body.index;
    let next = first.entries.at(-1)!.body.index + 1;

    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(60);
    const before = wallet.balance;
    const payer = await ChannelPayer.load(wallet, entriesLike(), SWEEP_NOW);
    const s = new KeySession(m, `${files.url}/content/${live.streamId}/start.json`, wallet, { live: true, budget: 20, mode: 'channel', channels: payer, onEvent: () => undefined });

    // Play along: buy every key known, take new entries (each checked) as they come, until the end.
    let bought = joinedAt;
    let total: number | undefined;
    const t0 = Date.now();
    let boughtBeforeEnd = 0;
    while (total === undefined || bought < total) {
      for (; bought < next; bought++) {
        await s.buyKey(bought);
        if (total === undefined) boughtBeforeEnd++;
      }
      if (total !== undefined && bought >= total) break;
      await new Promise((r) => setTimeout(r, 300));
      const w = await window(next);
      for (const e of w.entries) {
        assert.ok(verifyLiveEntry(e, start.value).ok, `entry ${e.body.index}`);
        if (e.body.index !== next) continue;
        s.extend(liveSegment(e.body, start.value));
        next++;
      }
      if (w.end) total = w.end.body.segments;
      assert.ok(Date.now() - t0 < 60_000, 'the stream ends');
    }
    assert.ok(boughtBeforeEnd >= 2, `keys were bought while the stream was being made (${boughtBeforeEnd} before its end)`);
    const keys = total! - joinedAt;
    assert.equal(s.keys.size, keys, `a key for every segment from where the viewer joined (${joinedAt}) to the end (${total})`);
    assert.equal(payer.list().length, 1, 'one channel for the whole stream');
    assert.equal(s.spent, keys, `paid ${s.spent} sat for ${keys} keys at 1 sat`);

    const settled = await s.settleChannels();
    assert.equal(settled.closed, 1);
    assert.deepEqual(payer.list(), [], 'settled and forgotten');
    const paid = before - wallet.balance;
    assert.ok(paid >= keys && paid <= keys + 4, `the change came back: ${paid} sat paid for ${keys} keys and fees`);
  });
});
