/**
 * What each observer can link, measured from what it actually receives.
 *
 * Real viewings run against a local mint through the app's own purchase
 * code (KeySession, ChannelPayer). Every request to the key server, the mint
 * and the watchtower is recorded (test/linkability-model.ts) with the
 * activity and the device it was made for. Each observer then links two
 * activities of the device under test when they share an identifier it can
 * see or compute, or the same clock offset, that no other device shares:
 *
 * - the key server: everything in the requests it receives (channel ids,
 *   payment signatures, token proofs, keys inside secrets, timestamps), plus
 *   everything it can derive from a channel's parameters (the funding and
 *   commitment outputs at every balance: their B_, secrets, Ys and keys);
 * - the mint: everything in its requests and its own responses (Ys, secrets,
 *   C, B_, C_, DLEQ values, keys inside secrets, keyset ids, locktimes);
 * - the key server and the mint together: both;
 * - the watchtower: the uploads it receives.
 *
 * A crowd of ordinary devices watches alongside in every scenario: what they
 * share with the device under test (keyset ids every wallet uses, the key
 * server's own key, the offset of a correct clock) is no link.
 *
 * A link between two activities (two viewings, a viewing and a later page
 * load, a viewing and the top-up or the final spend) is what a mode must not
 * add. Within one viewing everything is linked anyway by timing and content
 * id, in every mode, and is not counted. Links by connection (IP address)
 * are out of scope: they link everything in every mode (GAPS V1).
 *
 * Requests a service (the key server, the tower) makes on its own count for
 * the observers that see them, but only as items of the channels they are
 * about: when the key server checks many channels in one request, that says
 * nothing about who paid for them (it is the key server's choice), so such a
 * request is split per activity before linking.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { CHANNEL_SEGMENTS, KeySession, channelCapacity } from '../src/web/session.ts';
import { GiveAway, directPrepare, type Prepare } from '../src/web/give-away.ts';
import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { startWatchtower } from '../src/tube/watchtower.ts';
import { AmountRules, SpilmanSender, keysetAmounts, keysetInfoFromWallet, outputKeysetId } from '../src/lib/spilman/index.ts';
import { signCloseRequest, type ChannelOffer } from '../src/lib/channel-wire.ts';
import type { Manifest } from '../src/lib/manifest.ts';
import { startLive } from '../src/lib/live-packager.ts';
import { liveManifest, liveSegment, verifyLiveEntry, verifyLiveStart, type LiveWindow } from '../src/lib/live.ts';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { RelayPool } from '../src/tube/nostr.ts';
import { startSeeder as startPaidSeeder } from '../src/tube/seeder.ts';
import { blobHost, busyMirror } from './lib/blobs.ts';
import {
  amountFlow, amountShape, analyse, anonymitySets, catalogue, device, learnKeysets, mintLoad, observe, predictAmounts, shape, skews, state, summarise, tampers, viewingAmounts, why,
  type Device, type Ending, type Ev, type Seeded, type Sizing, type StoredChannel, type View,
} from './linkability-model.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
/**
 * Promise.all that lets every one settle before it fails: a viewing that fails must not leave the others
 * writing into the next test's log. Throws the first failure.
 */
async function settled<T extends readonly unknown[] | []>(ps: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const r = (await Promise.allSettled(ps)) as PromiseSettledResult<unknown>[];
  for (const x of r) if (x.status === 'rejected') throw x.reason;
  return r.map((x) => (x as PromiseFulfilledResult<unknown>).value) as { -readonly [K in keyof T]: Awaited<T[K]> };
}
/** A mint that does NUT-03 PR #463 rerandomized swaps (npm run mint:start:rr), for rerandomized channels. */
const MINT_RR = process.env.PPK_MINT_RR ?? 'http://127.0.0.1:3341';
/** A mint with two active keysets in one unit (npm run mint:start:2ks), for keyset games. */
const MINT_2KS = process.env.PPK_MINT_2KS ?? 'http://127.0.0.1:3342';
const up = (await learnKeysets(MINT)).length > 0;
const rrUp = await fetch(`${MINT_RR}/v1/info`).then(async (r) => !!((await r.json()) as { nuts?: Record<string, { rerandomize?: boolean }> }).nuts?.['3']?.rerandomize, () => false);
if (rrUp) await learnKeysets(MINT_RR);
const twoKeysets = await fetch(`${MINT_2KS}/v1/keysets`).then(
  async (r) => ((await r.json()) as { keysets: { id: string; unit: string; active: boolean }[] }).keysets.filter((k) => k.unit === 'sat' && k.active).map((k) => k.id),
  () => [] as string[],
);
if (twoKeysets.length) await learnKeysets(MINT_2KS);
const log = process.env.PPK_LOG ? (tag: string) => (m: string) => console.log(`  [${tag}] ${m}`) : () => () => undefined;
const VIEWS: View[] = ['ks', 'mint', 'ks+mint', 'tower'];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Wait for a condition (polled), not a fixed time: under load, servers answer late. */
async function until(cond: () => Promise<boolean> | boolean, ms: number, why: () => string) {
  const end = performance.now() + ms;
  while (!(await cond())) {
    if (performance.now() > end) assert.fail(why());
    await sleep(200);
  }
}
/**
 * The key server hands the watchtower a channel only once it has been idle
 * this long. Long enough that "not while it is being paid" holds even on a
 * loaded machine; the uploads after it are waited for, not slept for.
 */
const TOWER_IDLE_SEC = 3;

function suite(MINT: string, kind: 'plain' | 'rerandomized' | 'two keysets') {
  const rerandomized = kind === 'rerandomized';
  const skip = kind === 'plain' ? !up && `no mint at ${MINT}` : kind === 'rerandomized' ? !rrUp && `no rerandomizing mint at ${MINT}` : twoKeysets.length < 2 && `no mint with two active keysets at ${MINT} (npm run mint:start:2ks)`;
  describe(`linkability (${kind === 'plain' ? MINT : `${MINT}, ${kind}`}): what the key server, the mint, both, and a watchtower can link (needs a local test mint)`, { skip }, () => {
    let root: string;
    let videos: PackageResult[];
    let ks: Awaited<ReturnType<typeof startKeyServer>>;
    /** A key server that closes every channel when asked to close expiring ones (for leftovers the key server closes itself). */
    let ksCloser: Awaited<ReturnType<typeof startKeyServer>>;
    /** A key server whose channels last 4 s and that never closes them (refunds after expiry). */
    let ksShort: Awaited<ReturnType<typeof startKeyServer>>;
    let files: Awaited<ReturnType<typeof startSeeder>>;
    /** A paid seeder holding every video (src/tube/seeder.ts), copied from a free mirror that serves them by hash. */
    let paid: Awaited<ReturnType<typeof startPaidSeeder>> | undefined;
    let blobs: Awaited<ReturnType<typeof blobHost>> | undefined;
    /** A free mirror that answers busy to everything. */
    let busy: Awaited<ReturnType<typeof busyMirror>> | undefined;
    let tower: Awaited<ReturnType<typeof startWatchtower>>;
    /** A site that refers viewers (10% commission): what it serves them, and what the key server tells it it is owed. */
    let site: { url: string; close: () => Promise<void> };
    let creator: ReturnType<typeof generateCreatorKeys>;
    const SITE = 'a'.repeat(64);
    const accountSk = newSecpKey().sk;
    const ksTail: string[] = [];
    const results: Record<string, Record<View, string[]>> = {};
    const loads: Record<string, ReturnType<typeof mintLoad>> = {};

    before(async () => {
      root = await mkdtemp(join(tmpdir(), 'ppk-link-'));
      tower = await startWatchtower({ name: 'tower', dir: join(root, 'tower'), mintUrl: MINT, fee: 1, checkMs: 3_600_000, log: log('tower') });
      // Commission visible to the site at once (no epochs): the most it could learn.
      const ksOpts = { outDir: root, mintUrl: MINT, stateFile: ':memory:', log: log('ks'), referralEpochSec: 0 };
      // (The main key server's last log lines go into failure messages.)
      const ksLog = log('ks');
      ks = await startKeyServer({
        ...ksOpts,
        log: (m) => (ksTail.push(m), ksTail.splice(0, ksTail.length - 30), ksLog(m)),
        locked: { privkey: newSecpKey().sk },
        channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, watchtower: { url: tower.url, accountSk, everyMs: 3_600_000, idleSec: TOWER_IDLE_SEC } },
      });
      ksCloser = await startKeyServer({ ...ksOpts, channels: { privkey: newSecpKey().sk, minLifetime: 1, closeMarginSec: 7200, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
      ksShort = await startKeyServer({ ...ksOpts, channels: { privkey: newSecpKey().sk, minLifetime: 1, maxLifetime: 4, closeMarginSec: 0, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
      files = await startSeeder({ roots: { '/content': join(root, 'public') } });
      const keys = (creator = generateCreatorKeys());
      const common = { segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: keys, outDir: root, pricePerSegment: 1 };
      videos = [
        await packageContent({ ...common, generateSeconds: 16, title: 'A' }),
        await packageContent({ ...common, generateSeconds: 16, title: 'B' }),
        await packageContent({ ...common, generateSeconds: 32, title: 'C' }),
        // Two channels' worth, at another price (amounts, below).
        await packageContent({ ...common, generateSeconds: 80, title: 'D', pricePerSegment: 2 }),
      ];
      observe(MINT, 'mint');
      for (const k of [ks, ksCloser, ksShort]) observe(k.url, 'ks');
      observe(tower.url, 'tower');
      if (kind !== 'two keysets') {
        blobs = await blobHost(videos);
        busy = await busyMirror();
        paid = await startPaidSeeder({
          name: 'Seeder', dir: join(root, 'paid-seeder'), nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, mintUrl: MINT,
          price: 1, relays: new RelayPool([]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000, ohttp: false, log: log('seeder'),
        });
        for (const v of videos) await paid.seed(blobs.manifestSha(v), [blobs.url]);
        await until(() => paid!.stats.fetched === videos.length, 60_000, () => 'the paid seeder did not copy every video');
        observe(paid.url, 'seeder');
      }
      // The creator allows sites 10% on every video.
      for (const v of videos) await writeFile(join(root, 'private', v.contentId, 'terms.json'), JSON.stringify({ commission: { max: 10 } }));
      // The site: its pages (the viewer loads one at each visit), and its own look at what it is owed (POST /poll).
      const siteServer = createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/poll')
          void fetch(`${ks.url}/referrals/${SITE}`).then(async (r) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(await r.text()));
        else res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html>');
      });
      await new Promise<void>((r) => siteServer.listen(0, '127.0.0.1', r));
      site = { url: `http://127.0.0.1:${(siteServer.address() as { port: number }).port}`, close: () => new Promise((r) => siteServer.close(() => r())) };
      observe(site.url, 'site');
    });
    after(async () => {
      for (const k of [ks, ksCloser, ksShort]) await k.close();
      await paid?.close();
      await blobs?.close();
      await busy?.close();
      await files.close();
      await site.close();
      await tower.close();
      await rm(root, { recursive: true, force: true });
    });

    const manifestUrl = (v: PackageResult) => `${files.url}/content/${v.contentId}/manifest.json`;
    /** The video as sold by another of our key servers (same keys, same files). */
    const at = (v: PackageResult, server: { url: string }): PackageResult => ({ ...v, signed: { ...v.signed, manifest: { ...v.signed.manifest, keyServer: server.url } as Manifest } });

    /** `seeded`: every free mirror is busy, and the segments are bought from the paid seeder (in `online` mode, with a token each). */
    interface WatchOpts { keys?: number; settle?: boolean; scope?: string; budget?: number; ahead?: number; mode?: 'online' | 'channel' | 'locked'; viaSite?: boolean; seeded?: boolean }
    /** Watch a video's first `keys` keys as the app does; `settle`: the viewing ends (video ended, or the viewer left the page in the app). */
    async function watch(d: Device, tag: string, v: PackageResult, o: WatchOpts = {}) {
      const mode = o.mode ?? 'channel';
      const m = v.signed.manifest;
      // As the app builds a session: seeders as offered, the channel payer in every mode; token-paid seeders on.
      const seeded = o.seeded && { sources: (i: number) => [`${busy!.url}/${m.segments[i]!.cipherSha256}`], seeders: () => [{ url: paid!.url, price: 1 }], seedPayer: d.payer(), seedTokens: true };
      return d.run(tag, async () => {
        // Through the site: the viewer loads its page, and every key request names it (10% commission).
        if (o.viaSite) void (await fetch(`${site.url}/`)).body?.cancel();
        const s = new KeySession(m, manifestUrl(v), d.wallet, { budget: o.budget ?? 100, mode, channels: d.payer(), aheadSegments: o.ahead, onEvent: () => undefined, channelScope: o.scope, ...(o.viaSite && { referral: { pubkey: SITE, percent: 10 } }), ...seeded });
        // Not settled here: the viewing is live (its Web Lock held) until the page goes, at the next reload.
        d.onPageGone(() => s.pageGone());
        const n = o.keys ?? m.segments.length;
        for (let i = 0; i < n; i++) await s.buyKey(i);
        assert.equal(s.keys.size, n);
        if (o.seeded) assert.equal(s.bandwidth, n, 'every segment bought from the seeder');
        // A wallet short of a whole channel paid per key (ShortOfFunds): nothing to close.
        if (o.settle && mode === 'channel') assert.equal((await d.payer().settle(v.signed.manifest.keyServer, { scope: s.scope })).closed, s.channelRefused ? 0 : 1, 'its channel closed and the change swept');
        return s;
      });
    }

    /**
     * Watch a live stream as the app does (docs/LIVE.md): it starts (outside the viewer's activity), the
     * viewer joins at its newest entries, buys each key as its segment is made and polls the key server's
     * window for the next, through to the end record; `settle`: the channel is closed at the end. `keys`:
     * the viewer leaves after that many (the page stays until the next reload, as a tab closed mid-stream).
     */
    async function watchLive(d: Device, tag: string, o: { keys?: number; settle?: boolean } = {}) {
      const live = await startLive({ generateSeconds: 6, segmentSeconds: 1, title: 'L', pricePerSegment: 1, unit: 'sat', keyServer: ks.url, mints: [MINT], creator, outDir: root });
      await live.firstSegment;
      try {
        return await d.run(tag, async () => {
          const window = async (from?: number) => (await (await fetch(`${ks.url}/live/${live.streamId}${from === undefined ? '' : `?from=${from}`}`)).json()) as LiveWindow;
          const w0 = await window();
          const start = verifyLiveStart(w0.start, creator.publicKey);
          assert.ok(start.ok);
          const m = liveManifest(start.value);
          for (const e of w0.entries) m.segments[e.body.index] = liveSegment(e.body, start.value);
          let next = w0.entries.at(-1)!.body.index + 1;
          const s = new KeySession(m, `${files.url}/content/${live.streamId}/start.json`, d.wallet, { live: true, budget: 100, mode: 'channel', channels: d.payer(), onEvent: () => undefined });
          d.onPageGone(() => s.pageGone());
          let bought = w0.entries[0]!.body.index;
          let total: number | undefined;
          for (;;) {
            for (; bought < next && (o.keys === undefined || s.keys.size < o.keys); bought++) await s.buyKey(bought);
            if ((total !== undefined && bought >= total) || (o.keys !== undefined && s.keys.size >= o.keys)) break;
            await sleep(500);
            const w = await window(next);
            for (const e of w.entries) {
              assert.ok(verifyLiveEntry(e, start.value).ok);
              if (e.body.index === next) (s.extend(liveSegment(e.body, start.value)), next++);
            }
            if (w.end) total = w.end.body.segments;
          }
          if (o.settle) assert.equal((await d.payer().settle(ks.url, { scope: s.scope })).closed, 1, 'its channel closed and the change swept');
          return s;
        });
      } finally {
        live.stop();
        await live.done;
      }
    }

    interface ScenarioOpts {
      /** Devices watching alongside (default 2), each one viewing of video A to the end, as `crowdMode`. */
      crowd?: number;
      crowdMode?: WatchOpts['mode'];
      crowdView?: (d: Device) => Promise<unknown>;
      skew?: number;
      topUp?: number;
      views?: View[];
    }
    /** One scenario: a crowd, then the device under test ("me": a fresh wallet), then its final spend; returns the links per observer. */
    async function scenario(name: string, run: (me: Device) => Promise<void>, o: ScenarioOpts = {}) {
      state.events = [];
      const devices: Device[] = [];
      for (let i = 1; i <= (o.crowd ?? 2); i++) {
        const c = await device(`c${i}`, MINT);
        devices.push(c);
        await (o.crowdView ?? ((d: Device) => watch(d, 'A', videos[0]!, { mode: o.crowdMode ?? 'channel', settle: true })))(c);
      }
      const me = await device('me', MINT, { skew: o.skew, topUp: o.topUp });
      devices.push(me);
      try {
        await run(me);
        await sleep(100); // the key server's batched first checks
        // Finally the viewer spends everything left in the wallet: if the mint had been shown any of
        // these proofs before (say, asked whether they are spent), this spend would link to that.
        if (me.wallet.balance > 0)
          await me.run('spend', async () => {
          const left = await me.wallet.withdraw();
          const payee = await ViewerWallet.open(MINT);
          await payee.receive(left);
        });
      } finally {
        skews.clear();
      }
      const { r, events: all } = await analyse(name, devices, o.views ?? VIEWS);
      results[name] = r;
      for (const tag of new Set(all.filter((e) => e.tag && !e.tag.includes(':') && e.tag !== 'topup' && e.tag !== 'spend').map((e) => e.tag!))) loads[`${name} ${tag}`] = mintLoad(all, tag);
      return { r, events: all, me };
    }
    const none = Object.fromEntries(VIEWS.map((v) => [v, []]));
    /**
     * Watch the first `keys` keys of a video, then the tab closes: the give-away goes at pagehide
     * (`lose`: it never arrives). `keep`: the opt-in "check later" setting.
     */
    async function cutShort(d: Device, tag: string, v: PackageResult, o: WatchOpts & { keep?: boolean; lose?: boolean } = {}) {
      const s = await watch(d, tag, v, { keys: 2, ...o });
      const prepare: Prepare = o.lose ? async () => ({ send: () => undefined }) : directPrepare;
      const ga = new GiveAway(s, prepare, { keep: () => !!o.keep });
      await ga.arm();
      const id = d.payer().list().find((c) => c.scope === s.scope)!.channelId;
      await d.run(tag, async () => assert.equal(ga.fire(), 1, 'one channel given away'));
      // Both copies' answers recorded (after the key server's close), before anything is analysed.
      const full = d.name === 'me' ? tag : `${d.name}:${tag}`;
      if (!o.lose) await until(() => state.events.filter((e) => e.tag === full && e.what.endsWith('/close')).length >= 2, 30_000, () => `the give-away of ${full} was not answered; key server log:\n${ksTail.join('\n')}`);
      return { s, id };
    }

    if (kind !== 'two keysets') {
      it('online (a fresh token per key): no observer links two viewings, or a viewing to the top-up', async () => {
        const { r } = await scenario('online', async (me) => {
          await watch(me, 'A', videos[0]!, { mode: 'online' });
          await watch(me, 'B', videos[1]!, { mode: 'online' });
        }, { crowdMode: 'online' });
        assert.deepEqual(r, none);
      });

      it('online, from a device whose clock is 23 s fast: still nothing (it sends no timestamp)', async () => {
        const { r } = await scenario('online, clock 23 s fast', async (me) => {
          await watch(me, 'A', videos[0]!, { mode: 'online' });
          await watch(me, 'B', videos[1]!, { mode: 'online' });
        }, { crowdMode: 'online', skew: 23_000 });
        assert.deepEqual(r, none);
      });

      // ---------------------------------------------------------------- token-paid seeders (docs/SEEDING.md)

      /** Every observer of a viewing whose bytes come from a paid seeder, alone and together. */
      const SEED_VIEWS: View[] = ['ks', 'seeder', 'mint', 'ks+seeder', 'ks+mint', 'seeder+mint', 'ks+seeder+mint'];
      const noneSeen = Object.fromEntries(SEED_VIEWS.map((v) => [v, []]));
      it('online, every free mirror busy: segments bought from a paid seeder with a fresh token each (keys as always): links nothing more than online with free mirrors, for the key server, the seeder, the mint, or any of them together', async () => {
        const sold = paid!.stats.tokenPayments;
        const { r, me } = await scenario('online, seeder paid by token', async (me) => {
          await watch(me, 'A', videos[0]!, { mode: 'online', seeded: true });
          await watch(me, 'B', videos[1]!, { mode: 'online', seeded: true });
          // And one from free mirrors, as before.
          await watch(me, 'C', videos[2]!, { mode: 'online', keys: 3 });
        }, { crowdView: (d) => watch(d, 'A', videos[0]!, { mode: 'online', seeded: d.name === 'c1' }), views: SEED_VIEWS });
        assert.equal(paid!.stats.tokenPayments - sold, 4 + 4 + 4, 'the seeder sold 12 segments for tokens (4 to a viewer in the crowd, 8 to the device under test)');
        assert.equal(me.store.ever.size, 0, 'no channel was ever opened (review R4)');
        assert.deepEqual(r, noneSeen);
      });

      it('online, from a seeder by token, from a device whose clock is 23 s fast: still nothing', async () => {
        const { r } = await scenario('online, seeder paid by token, clock 23 s fast', async (me) => {
          await watch(me, 'A', videos[0]!, { mode: 'online', seeded: true });
          await watch(me, 'B', videos[1]!, { mode: 'online', seeded: true });
        }, { crowdView: (d) => watch(d, 'A', videos[0]!, { mode: 'online', seeded: true }), skew: 23_000, views: SEED_VIEWS });
        assert.deepEqual(r, noneSeen);
      });

      it("a channel per creator, reused (as V2 describes): the key server links the two viewings, and so do the key server and mint together", async () => {
        const { r } = await scenario('channel per creator', async (me) => {
          // (Half of A: its channel, sized for the rest of A, has room left for B.)
          await watch(me, 'A', videos[0]!, { scope: 'creator', keys: 2 });
          await watch(me, 'B', videos[1]!, { scope: 'creator', keys: 2, settle: true });
          assert.equal(me.store.ever.size, 1, 'one channel for both');
          assert.deepEqual(me.payer().list().map((c) => c.state), ['change'], 'closed at the end of B, kept only for its change’s later sweep (review 2026-12-23, item 6), then forgotten (audit Q1)');
        });
        assert.deepEqual(r.ks, ['A-B']);
        assert.deepEqual(r['ks+mint'], ['A-B']);
        assert.deepEqual(r.mint, [], 'the mint alone sees one channel: nothing to link');
      });

      it('a channel per viewing, settled at its end: links nothing more than online, for every observer', async () => {
        const { r, events: evs } = await scenario('channel per viewing', async (me) => {
          // A: the viewer leaves after 1 of 4 keys (in the app): there is change to sweep back (and spend in B). It is
          // swept later, at a moment of its own (review 2026-12-23, item 6): here before B, as A's, so B can spend it.
          await watch(me, 'A', videos[0]!, { keys: 1, settle: true });
          const [changeA] = me.payer().list().filter((c) => c.state === 'change');
          assert.ok(changeA, "A's change waits to be swept");
          await me.run('A', async () => assert.equal((await me.payer().sweepChange(changeA.channelId)).done, true));
          await ks.uploadToTower();
          await watch(me, 'B', videos[1]!, { settle: true });
          // Closed and forgotten (audit Q1): every channel the device ever stored. B's change waits for its sweep.
          assert.deepEqual([...me.store.ever.values()].map((c) => c.params.commitment_mode ?? 'ordinary'), rerandomized ? ['rerandomized', 'rerandomized'] : ['ordinary', 'ordinary']);
          assert.deepEqual(me.payer().list().map((c) => c.state), ['change']);
          // Past the idle time: a closed channel is still never handed over.
          await sleep(TOWER_IDLE_SEC * 1000 + 100);
          await ks.uploadToTower();
        });
        assert.deepEqual(r, none);
        // A per-viewing channel closes while the viewer is there: the tower never hears of it.
        assert.equal(evs.filter((e) => e.to === 'tower').length, 0, 'nothing uploaded to the tower');
        // And the viewer makes no request for a viewing once the next has begun.
        const bStart = Math.min(...evs.filter((e) => e.tag === 'B').map((e) => e.t));
        assert.equal(evs.filter((e) => e.by === 'viewer' && e.tag === 'A' && e.t > bStart).length, 0);
      });

      it('a live stream, watched while it is made and settled at its end, between two videos: links nothing more than online, for every observer', async () => {
        const { r, events: evs } = await scenario('live, settled', async (me) => {
          await watch(me, 'A', videos[0]!, { keys: 1, settle: true });
          const s = await watchLive(me, 'L', { settle: true });
          assert.ok(s.keys.size >= 2, `keys bought while it was made: ${s.keys.size}`);
          await watch(me, 'B', videos[1]!, { settle: true });
          // (Closed; change kept only for its later sweep: review 2026-12-23, item 6.)
          assert.deepEqual(me.payer().list().filter((c) => c.state !== 'change'), []);
        });
        assert.deepEqual(r, none);
        // Polling the window is a request per half segment to the key server: nothing of the viewer's in it.
        const polls = evs.filter((e) => e.tag === 'L' && /\/live\//.test(e.what));
        assert.ok(polls.length >= 3, `the window was polled (${polls.length})`);
        assert.equal(evs.filter((e) => e.by === 'viewer' && e.tag === 'L' && e.t > Math.min(...evs.filter((x) => x.tag === 'B').map((x) => x.t))).length, 0, 'nothing for the stream once the next viewing began');
      });

      it('a live stream left mid-stream (tab closed, its channel given away at pagehide), then a video: links nothing more than online', async () => {
        const { r } = await scenario('live, cut short', async (me) => {
          const s = await watchLive(me, 'L', { keys: 2 });
          const ga = new GiveAway(s, directPrepare, { keep: () => false });
          await ga.arm();
          await me.run('L', async () => assert.equal(ga.fire(), 1, 'one channel given away'));
          await until(() => state.events.filter((e) => e.tag === 'L' && e.what.endsWith('/close')).length >= 2, 30_000, () => `the give-away was not answered; key server log:\n${ksTail.join('\n')}`);
          await me.reload();
          await watch(me, 'B', videos[1]!, { settle: true });
        });
        assert.deepEqual(r, none);
      });

      it('a channel per viewing, from a device whose clock is 23 s fast: its timestamps do not tag it', async () => {
        const { r, events: evs } = await scenario('channel per viewing, clock 23 s fast', async (me) => {
          await watch(me, 'A', videos[0]!, { keys: 1, settle: true });
          await watch(me, 'B', videos[1]!, { settle: true });
        }, { skew: 23_000 });
        assert.deepEqual(r, none, `links: ${JSON.stringify(r)}; shared: ${why(evs, 'ks', 'A', 'B').join(', ')}`);
      });

      it('a viewing cut short (tab closed): nothing about it is sent after it, unless the viewer takes its change back', async () => {
        let towerUploads: Ev[] = [];
        const { r } = await scenario('channel per viewing, interrupted', async (me) => {
          await watch(me, 'A', videos[0]!, { keys: 2 });
          const lastPaid = Math.max(...state.events.filter((e) => e.tag === 'A' && e.to === 'ks' && /\/key\/\d+$/.test(e.what)).map((e) => e.t));
          // While it is being paid the tower is told nothing (that would show it the pace).
          await ks.uploadToTower();
          assert.ok(performance.now() - lastPaid < TOWER_IDLE_SEC * 1000, `(precondition) asked within the idle time of the last payment: ${Math.round(performance.now() - lastPaid)} ms`);
          assert.equal(state.events.filter((e) => e.to === 'tower').length, 0);
          // The tab closes: no settle. A new page loads the same stored channels.
          await me.reload();
          await me.run('load', () => me.payer().settleOnLoad());
          assert.equal(me.payer().list().filter((c) => c.state === 'open').length, 1, "the cut-short viewing's channel is left alone");
          assert.ok(me.payer().leftOver > 0);
          // Idle now: the key server hands the tower its final balance, once. Waited for (idleness, the
          // tower's fee and its answer take a variable time under load), not slept for.
          const posts = () => state.events.filter((e) => e.to === 'tower' && e.what.startsWith('POST'));
          await until(
            async () => (await ks.uploadToTower(), posts().some((e) => e.status === 200)),
            30_000,
            () => `the tower never accepted the upload; posts: ${posts().map((e) => e.status).join(',') || 'none'}; key server log:\n${ksTail.join('\n')}`,
          );
          // Once: asked again, the key server has nothing new to hand over.
          const n = posts().length;
          await ks.uploadToTower();
          assert.equal(posts().length, n, 'handed over once');
          towerUploads = posts();
          await watch(me, 'B', videos[1]!, { settle: true });
        });
        assert.deepEqual(r, none);
        // One upload (the first is refused with 402 until the fee comes with it), of the final balance.
        assert.ok(towerUploads.length >= 1 && towerUploads.length <= 2, `one upload (and its paid retry): ${towerUploads.length}`);
        assert.deepEqual(towerUploads.map((e) => e.status).filter((x) => x === 200), [200], 'accepted once');
      });

      it('viewings cut short, their channels given to the creator at pagehide: the viewer keeps nothing of them, and no observer links them to each other, to a later visit, or to anything (no more than a finished per-viewing channel)', async () => {
        const given: { id: string; capacity: number }[] = [];
        const { r, events: evs, me } = await scenario('channel per viewing, given away at pagehide', async (me) => {
          for (const [tag, v] of [['A', videos[0]!], ['B', videos[1]!]] as const) {
            const s = await watch(me, tag, v, { keys: 2 });
            // In the app: after each payment, the give-away of any new channel is made ready (through OHTTP).
            const ga = new GiveAway(s, directPrepare);
            await ga.arm();
            const ch = me.payer().list().find((c) => c.scope === s.scope)!;
            given.push({ id: ch.channelId, capacity: ch.capacity });
            // The tab closes: one keepalive request with the page's last breath (its answer is lost with it).
            await me.run(tag, async () => assert.equal(ga.fire(), 1, 'one channel given away'));
            assert.deepEqual(me.payer().list().filter((c) => c.scope === s.scope), [], 'the viewer keeps nothing of the channel');
          }
          // The key server closes each at its full capacity (the creator gets it all, split as any close).
          await until(
            () => given.every((g) => ksTail.some((l) => l.includes(`closed channel ${g.id.slice(0, 8)}`) && l.includes(`: ${g.capacity} sat over`))),
            30_000,
            () => `not closed at capacity (${JSON.stringify(given)}); key server log:\n${ksTail.join('\n')}`,
          );
          // A later visit: nothing is left to take back, so "Close all" sends nothing.
          await me.reload();
          await me.run('later', async () => {
            await me.payer().settleOnLoad();
            assert.equal(me.payer().leftOver, 0);
            assert.equal((await me.payer().settle()).closed, 0, '"Close all" has nothing to close');
          });
          await watch(me, 'C', videos[2]!, { settle: true });
          // Idle and given away: the tower is never handed these channels.
          await sleep(TOWER_IDLE_SEC * 1000 + 100);
          await ks.uploadToTower();
        });
        assert.deepEqual(r, none, `links: ${JSON.stringify(r)}`);
        assert.deepEqual(r, results['channel per viewing'] ?? none, 'no more than a finished per-viewing channel');
        assert.equal(evs.filter((e) => e.to === 'tower').length, 0, 'nothing uploaded to the tower');
        // Nothing is sent about A or B once the page that played them is gone.
        const after = (tag: string) => evs.filter((e) => e.by === 'viewer' && e.tag === tag && e.t > Math.max(...evs.filter((x) => x.tag === tag && x.what.endsWith('/close')).map((x) => x.t)));
        assert.deepEqual([...after('A'), ...after('B')], []);
        assert.equal(me.payer().lockedRemaining, 0);
      });

      it('viewings through a site, cut short and given away: the site gets its commission on all of it, and the site (alone, with the key server, with both) links nothing', async () => {
        const views: View[] = [...VIEWS, 'site', 'site+ks', 'site+ks+mint'];
        const poll = () => fetch(`${site.url}/poll`, { method: 'POST' }).then(async (r) => ((await r.json()) as { owedMsat: number }).owedMsat);
        let credited = 0;
        const { r } = await scenario('channel per viewing through a site, given away at pagehide', async (me) => {
          const owed0 = await poll();
          const a = await cutShort(me, 'A', videos[0]!, { viaSite: true });
          await poll();
          const b = await cutShort(me, 'B', videos[1]!, { viaSite: true });
          await until(async () => (await poll()) - owed0 >= 2 * 100 * CHANNEL_SEGMENTS, 30_000, () => `the site was not credited 10% of both channels; key server log:\n${ksTail.join('\n')}`);
          credited = (await poll()) - owed0;
          await me.reload();
          await me.run('later', async () => void (await fetch(`${site.url}/`)).body?.cancel());
          await watch(me, 'later', videos[2]!, { viaSite: true, settle: true });
          await poll();
          assert.ok(a.id !== b.id);
        }, { crowdView: (d) => watch(d, 'A', videos[0]!, { viaSite: true, settle: true }), views });
        assert.equal(credited, 2 * 100 * CHANNEL_SEGMENTS, '10% of a channel of 16 keys at 1 sat, for each of the two: on the keys sold and on what was given');
        assert.deepEqual(r, Object.fromEntries(views.map((v) => [v, []])), `links: ${JSON.stringify(r)}`);
      });

      it('opt-in "check later": each viewing given away is linked to the moment of its own check, for the mint and for the key server and mint together; never to the other', async () => {
        const { r } = await scenario('given away, checked later (it arrived)', async (me) => {
          const a = await cutShort(me, 'A', videos[0]!, { keep: true });
          const b = await cutShort(me, 'B', videos[1]!, { keep: true });
          await until(() => [a, b].every((x) => ksTail.some((l) => l.includes(`closed channel ${x.id.slice(0, 8)}`))), 30_000, () => `not closed; key server log:\n${ksTail.join('\n')}`);
          await me.reload();
          // Each check alone, at its own moment.
          await me.run('checkA', async () => assert.deepEqual(await me.payer().checkGiven(a.id), { returned: 0, done: true }));
          await me.run('checkB', async () => assert.deepEqual(await me.payer().checkGiven(b.id), { returned: 0, done: true }));
          assert.deepEqual(me.payer().list().filter((c) => c.state === 'given'), [], 'no record left after the checks');
        });
        console.log(`  check later, arrived: ${JSON.stringify(r)}`);
        assert.deepEqual(r.ks, []);
        assert.deepEqual(r.tower, []);
        assert.deepEqual(r.mint, ['A-checkA', 'B-checkB']);
        assert.deepEqual(r['ks+mint'], ['A-checkA', 'B-checkB']);
      });

      it('opt-in "check later": a give-away that never arrived (the key server closed at the last balance): the check brings the change back, linked to that moment as above', async () => {
        const { r, me } = await scenario('given away, checked later (it was lost)', async (me) => {
          const a = await cutShort(me, 'A', at(videos[0]!, ksCloser), { keep: true, lose: true });
          await ksCloser.closeExpiringChannels();
          await me.reload();
          const before = me.wallet.balance;
          await me.run('checkA', async () => {
            const got = await me.payer().checkGiven(a.id);
            assert.ok(got.done && got.returned > 0, `change back: ${JSON.stringify(got)}`);
          });
          assert.ok(me.wallet.balance > before);
        });
        console.log(`  check later, lost: ${JSON.stringify(r)}`);
        assert.deepEqual(r.ks, []);
        assert.deepEqual(r.mint, ['A-checkA']);
        assert.deepEqual(r['ks+mint'], ['A-checkA']);
        assert.equal(me.payer().list().length, 0);
      });

      it("the viewer's change, swept later (review 2026-12-23, item 6): each viewing is linked to the moment of its own sweep for the key server and mint together, as a check is; never to another", async () => {
        const { r, me } = await scenario('change swept later, each alone', async (me) => {
          await watch(me, 'A', videos[0]!, { settle: true });
          await watch(me, 'B', videos[1]!, { settle: true });
          const waiting = me.payer().list().filter((c) => c.state === 'change');
          assert.equal(waiting.length, 2, 'both viewings left change, waiting to be swept');
          // Each alone, at its own moment (the app's scheduler: web/give-away.ts).
          for (const [tag, c] of [['sweepA', waiting[0]!], ['sweepB', waiting[1]!]] as const)
            await me.run(tag, async () => assert.equal((await me.payer().sweepChange(c.channelId)).done, true));
        });
        console.log(`  change swept later: ${JSON.stringify(r)}`);
        assert.equal(me.payer().list().length, 0, 'swept and forgotten');
        assert.deepEqual(r.ks, []);
        assert.deepEqual(r.tower, []);
        // The key server knows the viewer's commitment outputs (both parties derive them), so with the mint it knows
        // whose change each sweep is: the moment of a viewing's sweep is linked to that viewing, as a check is. Never
        // to the other viewing, nor to anything else: each sweep is its own swap, at its own moment.
        for (const v of ['mint', 'ks+mint'] as const) assert.ok((r[v] ?? []).every((l) => l === 'A-sweepA' || l === 'B-sweepB'), `${v}: ${JSON.stringify(r[v])}`);
      });

      it('opt-in "check later" does not set a viewer apart while it watches: the key server and the mint receive the same from a viewer with it on and one with it off', async () => {
        const { events: evs } = await scenario('check later: on and off look alike', async (me) => {
          await cutShort(me, 'A', videos[0]!, { keep: true });
        }, { crowd: 1, crowdView: (d) => cutShort(d, 'A', videos[0]!, { keep: false }) });
        for (const to of ['ks', 'mint'] as const) assert.deepEqual(shape(evs, 'A', to), shape(evs, 'c1:A', to), `${to}: the same requests, identifiers blanked`);
      });

      // ---------------------------------------------------------------- leftover channels: what each way of getting the money back links

      it('leftovers, "Close all" (today): one burst links every cut-short viewing to that moment and to each other', async () => {
        const { r } = await scenario('leftovers: Close all', async (me) => {
          await watch(me, 'A', videos[0]!, { keys: 2 });
          await watch(me, 'B', videos[1]!, { keys: 2 });
          await me.reload();
          await me.run('later', async () => assert.equal((await me.payer().settle()).closed, 2));
        });
        assert.deepEqual(r.ks, ['A-B', 'A-later', 'B-later']);
        assert.deepEqual(r['ks+mint'], ['A-B', 'A-later', 'B-later']);
        assert.deepEqual(r.mint, []);
      });

      it('leftovers taken back one at a time, at separate moments: each viewing is linked to its own moment, not to the other', async () => {
        const { r } = await scenario('leftovers: one at a time', async (me) => {
          const a = await watch(me, 'A', videos[0]!, { keys: 2 });
          const b = await watch(me, 'B', videos[1]!, { keys: 2 });
          await me.reload();
          await me.run('later1', async () => assert.equal((await me.payer().settle(undefined, { scope: a.scope })).closed, 1));
          await me.run('later2', async () => assert.equal((await me.payer().settle(undefined, { scope: b.scope })).closed, 1));
        });
        assert.deepEqual(r.ks, ['A-later1', 'B-later2']);
        assert.deepEqual(r['ks+mint'], ['A-later1', 'B-later2']);
        assert.deepEqual(r.mint, []);
      });

      /** The close request a page sends as it goes (fetch keepalive at pagehide): its answer is lost with the page. */
      async function closeAndForget(me: Device, scope: string, server: string) {
        const st = (JSON.parse(me.store.data!) as (StoredChannel & { scope?: string; used?: number; balance: number })[]).find((c) => c.scope === scope)!;
        const sender = SpilmanSender.load(st as never, keysetInfoFromWallet(me.wallet.wallet, st.params.keyset_id));
        const used = st.used ?? st.balance;
        const body = { sig: signCloseRequest(st.channel_id, st.sender_secret_key), ...((used < st.balance || st.balance === 0) && { final: sender.signBalance(used) }) };
        await fetch(`${server}/channel/${st.channel_id}/close`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true });
        return { st, sender };
      }
      /** Later, the viewer gets its change from the mint alone (NUT-09 restore of its outputs, then a sweep): the key server is not asked. */
      async function recoverFromMint(me: Device, sender: SpilmanSender) {
        const got = await sender.recover(me.wallet.wallet);
        assert.equal(got.status, 'closed');
        if (got.status === 'closed' && got.proofs.length) await me.wallet.add(await sender.sweep(me.wallet.wallet, got.proofs));
      }

      it('leftovers, closed at pagehide (keepalive, answer lost) and recovered from the mint later: the key server alone links nothing; the mint links the recovery to the close it executed', async () => {
        const { r } = await scenario('leftovers: close at pagehide, recover later', async (me) => {
          const a = await watch(me, 'A', videos[0]!, { keys: 2 });
          const { sender } = await me.run('A', () => closeAndForget(me, a.scope, ks.url));
          await me.run('later', () => recoverFromMint(me, sender));
        });
        assert.deepEqual(r.ks, []);
        // The restore asks for the outputs the mint signed in that close (their B_): the mint alone ties
        // the recovery to the close, which came at the end of A (by timing; the close itself carries no id of A's).
        assert.deepEqual(r.mint, ['A-later']);
        assert.deepEqual(r['ks+mint'], ['A-later'], 'the restore and the sweep show the mint outputs the key server can compute');
      });

      it('leftovers the key server closes itself (before expiry), recovered from the mint later: the same as at pagehide', async () => {
        const { r } = await scenario('leftovers: key server closes, recover later', async (me) => {
          await watch(me, 'A', at(videos[0]!, ksCloser), { keys: 2 });
          await ksCloser.closeExpiringChannels();
          const st = (JSON.parse(me.store.data!) as StoredChannel[])[0]!;
          await me.run('later', () => recoverFromMint(me, SpilmanSender.load(st as never, keysetInfoFromWallet(me.wallet.wallet, st.params.keyset_id))));
        });
        assert.deepEqual(r.ks, []);
        assert.deepEqual(r.mint, ['A-later'], 'the restore, to the close (here at the end of A; in general when the key server chose)');
        assert.deepEqual(r['ks+mint'], ['A-later']);
      });

      it('a key server that ignores the close forces a leftover: taking it back links the viewing to that moment', async () => {
        const refuse = { before: (url: string, _i: RequestInit | undefined, tag: string | undefined) => (tag === 'A' && /\/channel\/[0-9a-f]+\/close$/.test(url) ? new Response('busy', { status: 503 }) : undefined) };
        tampers.push(refuse);
        try {
          const { r } = await scenario('dishonest key server: close ignored', async (me) => {
            const a = await watch(me, 'A', videos[0]!, { keys: 2 });
            // The viewing ends (settleViewing in the app): the close is ignored, and the viewing is over.
            await me.run('A', async () => assert.equal((await a.settleChannels()).closed, 0, 'still open'));
            await watch(me, 'B', videos[1]!, { settle: true });
            await me.run('later', async () => assert.equal((await me.payer().settle()).closed, 1));
          });
          assert.deepEqual(r.ks, ['A-later']);
          assert.deepEqual(r['ks+mint'], ['A-later']);
        } finally {
          tampers.splice(tampers.indexOf(refuse), 1);
        }
      });

      it('a refund after expiry (the key server never closed, and is gone): links the viewing to the moment of the refund, for the key server and the mint together', async () => {
        const gone = { before: (url: string, _i: RequestInit | undefined, tag: string | undefined) => (tag === 'later' && url.startsWith(ksShort.url) ? new Response('gone', { status: 503 }) : undefined) };
        tampers.push(gone);
        try {
          const { r, me } = await scenario('leftovers: refund after expiry', async (me) => {
            await watch(me, 'A', at(videos[0]!, ksShort), { keys: 1 });
            await sleep(5500);
            await me.reload();
            await me.run('later', async () => assert.equal((await me.payer().settle()).closed, 1));
          });
          assert.ok(state.events.some((e) => e.tag === 'later' && e.to === 'mint' && e.what.endsWith('/swap')), 'refunded with the refund key');
          assert.deepEqual(me.payer().list(), [], 'refunded, then forgotten (audit Q1)');
          assert.deepEqual(r.ks, []);
          assert.deepEqual(r.mint, []);
          assert.deepEqual(r['ks+mint'], ['A-later'], 'the refund spends the funding proofs, whose Ys the key server knows');
        } finally {
          tampers.splice(tampers.indexOf(gone), 1);
        }
      });

      it('control: taking a cut-short viewing’s change back later links it to that moment, for the key server and the mint', async () => {
        const { r } = await scenario('take the change back later', async (me) => {
          await watch(me, 'A', videos[0]!, { keys: 2 });
          await me.reload();
          await me.run('later', async () => assert.equal((await me.payer().settle()).closed, 1));
        });
        assert.deepEqual(r.ks, ['A-later'], 'the key server sees the close request for that channel');
        assert.deepEqual(r['ks+mint'], ['A-later']);
      });

      // ---------------------------------------------------------------- other paths

      it('amounts (c): a wallet too short for a full channel does not show it: it opens no smaller channel and pays per key, as an online viewer does', async () => {
        state.events = [];
        const [short, on] = await settled([device('short', MINT, { topUp: 10 }), device('on', MINT, { topUp: 10 })]);
        await watch(short, 'A', videos[2]!, { keys: 3 });
        await watch(on, 'A', videos[2]!, { keys: 3, mode: 'online' });
        console.log(`    short wallet, channel mode: ${short.payer().list().map((c) => `a channel of ${c.capacity}`).join(', ') || 'no channel'}`);
        assert.deepEqual(short.payer().list(), [], 'no channel opened');
        assert.deepEqual(shape(state.events, 'short:A', 'ks'), shape(state.events, 'on:A', 'ks'), 'the key server receives what it receives from an online viewer');
      });

      it('a wallet short of a whole channel pays per key (it used to open a smaller channel, "halving"): no identifier links', async () => {
        const { r, me } = await scenario('wallet short of a channel: pays per key', async (me) => {
          await watch(me, 'A', videos[2]!, { keys: 2, settle: true });
          await watch(me, 'B', videos[1]!, { keys: 1, settle: true });
        }, { topUp: 10 });
        assert.deepEqual(me.payer().list(), [], 'no channel');
        assert.deepEqual(r, none);
      });

      it('locked mode: prepaid locked proofs per viewing link nothing across viewings', async () => {
        const { r } = await scenario('locked', async (me) => {
          await watch(me, 'A', videos[0]!, { mode: 'locked', keys: 2 });
          await watch(me, 'B', videos[1]!, { mode: 'locked', keys: 2 });
        }, { crowdMode: 'locked' });
        assert.deepEqual(r, none);
      });

      it('locked mode, from a device whose clock is 23 s fast: its locktimes do not tag it', async () => {
        const { r, events: evs } = await scenario('locked, clock 23 s fast', async (me) => {
          await watch(me, 'A', videos[0]!, { mode: 'locked', keys: 2 });
          await watch(me, 'B', videos[1]!, { mode: 'locked', keys: 2 });
        }, { crowdMode: 'locked', skew: 23_000 });
        assert.deepEqual(r, none, `links: ${JSON.stringify(r)}; shared: ${why(evs, 'ks', 'A', 'B').join(', ')}`);
      });

      it('anonymity set: viewers watching at once look alike to the key server and the mint, unless a setting sets one apart', async () => {
        state.events = [];
        const v = videos[2]!; // 8 keys; each watches 4 of them
        const kinds: Record<string, { skew?: number; ahead?: number; budget?: number; topUp?: number }> = {
          p1: {}, p2: {}, p3: {}, skewed: { skew: 23_000 }, aheadLow: { ahead: 3, budget: 5 }, aheadHigh: { ahead: 3, budget: 100 }, short: { topUp: 10 },
        };
        const devs = await settled(Object.entries(kinds).map(async ([name, k]) => ({ name, k, d: await device(name, MINT, { skew: k.skew, topUp: k.topUp ?? 60 }) })));
        await settled(devs.map(({ d, k }) => watch(d, 'A', v, { keys: 4, ahead: k.ahead, budget: k.budget, settle: true })));
        // A close goes as two copies at once, and settle ends at the first answer: the second copy's may come after it.
        const closes = (name: string) => shape(state.events, `${name}:A`, 'ks').filter((x) => x.includes('/channel/:id/close')).length;
        for (let i = 0; i < 200 && devs.some(({ name }) => closes(name) % 2); i++) await sleep(25);
        skews.clear();
        const shapes = (to: 'ks' | 'mint') => Object.fromEntries(devs.map(({ name }) => [name, shape(state.events, `${name}:A`, to)]));
        const ks = shapes('ks');
        const mint = shapes('mint');
        const same = (a: string[] | undefined, b: string[] | undefined) => JSON.stringify(a) === JSON.stringify(b);
        const checks: [string, boolean][] = [
          ['two ordinary viewers look alike to the key server', same(ks.p2, ks.p1) && same(ks.p3, ks.p1)],
          ['and to the mint', same(mint.p2, mint.p1) && same(mint.p3, mint.p1)],
          ['a fast clock does not show in what the key server receives', same(ks.skewed, ks.p1)],
          ['nor in what the mint receives', same(mint.skewed, mint.p1)],
          ['signing ahead does not show the budget', same(ks.aheadLow, ks.aheadHigh)],
        ];
        const failed = checks.filter(([, ok]) => !ok).map(([what]) => what);
        const apart = Object.keys(kinds).filter((n) => !same(ks[n], ks.p1) || !same(mint[n], mint.p1));
        console.log(`    (set apart from ordinary viewers: ${apart.join(', ')})`);
        if (failed.length) {
          const diff = (a: string[] = [], b: string[] = []) => a.map((x, i) => (x === b[i] ? undefined : `${x.slice(0, 400)}\n   vs ${b[i]?.slice(0, 400)}`)).filter(Boolean).join('\n');
          console.log(`    skewed vs p1 (ks):\n${diff(ks.skewed, ks.p1)}\n    aheadLow vs aheadHigh (ks):\n${diff(ks.aheadLow, ks.aheadHigh)}`);
        }
        assert.deepEqual(failed, []);
        assert.deepEqual(apart.sort(), ['aheadHigh', 'aheadLow', 'short'], 'only signing ahead (an opt-in setting) sets a viewer apart from channel viewers; a wallet short of a channel pays per key, so it looks like an online viewer (amounts (c))');
      });

      it("a channel's size is the same for every viewer and every video (16 keys at the price), not the viewer's budget or the rest of the video (which would set viewers or videos apart)", async () => {
        state.events = [];
        const caps: number[] = [];
        for (const budget of [2, 100]) {
          const wallet = await ViewerWallet.open(MINT);
          await wallet.topUp(50);
          const payer = await ChannelPayer.load(wallet);
          const s = new KeySession(videos[0]!.signed.manifest, manifestUrl(videos[0]!), wallet, { budget, mode: 'channel', channels: payer, onEvent: () => undefined });
          await s.buyKey(0);
          caps.push(payer.list()[0]!.capacity);
          await s.settleChannels();
        }
        assert.deepEqual(caps, [CHANNEL_SEGMENTS, CHANNEL_SEGMENTS], '16 keys, for both, though the video has 4');
      });

      // ---------------------------------------------------------------- amounts (CHANNELS.md, independent review items 4 and 5)

      /** The mint's denominations and fee, as a channel's amounts use them (asked once). */
      let rulesP: Promise<AmountRules> | undefined;
      const mintRules = () =>
        (rulesP ??= ViewerWallet.open(MINT).then((w) => {
          const k = keysetInfoFromWallet(w.wallet);
          return new AmountRules(keysetAmounts(k.keys), 0, k.input_fee_ppk);
        }));
      /**
       * How the app sizes channels: CHANNEL_SEGMENTS keys each, whatever is left of the video ("fixed"; until
       * 2026-12-22, the rest of the video). The key server sweeps its part of each close later, at its own moment
       * (since 2026-12-23; its default delay, 10 minutes to 12 hours, outlasts these scenarios: none is swept here),
       * and so does the viewer its change (review 2026-12-23, item 6; the payer's default, the same window).
       */
      const appSizing = (): Sizing => ({ segments: CHANNEL_SEGMENTS, fixed: channelCapacity(1) === CHANNEL_SEGMENTS, sweepLater: true, changeLater: true });
      const videoOf = (v: PackageResult) => ({ segments: v.signed.manifest.segments.length, price: v.signed.manifest.segments[0]!.price });
      /**
       * The tab closes: every channel of the viewing with something left is given away (twice), and both copies are
       * answered before anything is analysed. A full channel is forgotten with nothing sent (audit F5): the key server
       * closes it later, at its capacity (`predictAmounts`).
       */
      async function giveAway(d: Device, tag: string, s: KeySession) {
        const ga = new GiveAway(s, directPrepare);
        await ga.arm();
        const n = s.viewingChannels().filter((c) => c.left > 0).length;
        await d.run(tag, async () => assert.equal(ga.fire(), n));
        const full = d.name === 'me' ? tag : `${d.name}:${tag}`;
        await until(() => state.events.filter((e) => e.tag === full && e.what.endsWith('/close')).length >= 2 * n, 30_000, () => `the give-away of ${full} was not answered; key server log:\n${ksTail.join('\n')}`);
      }

      it("amounts (a): what the mint sees of a viewing's payments is what the model predicts, in both modes and every ending", async () => {
        const rules = await mintRules();
        const sizing = appSizing();
        const D = videos[3]!; // 20 keys at 2 sat: two channels
        const plan: { tag: string; v: PackageResult; mode: 'online' | 'channel'; keys: number; end: Ending; seeded?: boolean }[] = [
          { tag: 'onA', v: videos[0]!, mode: 'online', keys: 4, end: 'end' },
          { tag: 'onD', v: D, mode: 'online', keys: 7, end: 'left' },
          // Every free mirror busy: each segment from the paid seeder (1 sat) for a token, beside each key's token.
          { tag: 'onSeedA', v: videos[0]!, mode: 'online', keys: 4, end: 'end', seeded: true },
          { tag: 'onSeedD', v: D, mode: 'online', keys: 7, end: 'left', seeded: true },
          { tag: 'endA', v: videos[0]!, mode: 'channel', keys: 4, end: 'end' },
          { tag: 'endD', v: D, mode: 'channel', keys: 20, end: 'end' },
          { tag: 'leftC', v: videos[2]!, mode: 'channel', keys: 3, end: 'left' },
          { tag: 'leftD', v: D, mode: 'channel', keys: 19, end: 'left' },
          { tag: 'givenC', v: videos[2]!, mode: 'channel', keys: 2, end: 'given' },
          // Its full channel is left to the key server (F5): watched at the one that closes channels on request
          // (closeExpiringChannels, below), so that its later close is recorded too. Only this viewing uses it here,
          // so its key server's own key ties it to nothing else.
          { tag: 'givenD', v: at(D, ksCloser), mode: 'channel', keys: 18, end: 'given' },
        ];
        let ended = 0;
        const { r, events: evs } = await scenario('amounts: recorded viewings', async (me) => {
          for (const p of plan) {
            const s = await watch(me, p.tag, p.v, { mode: p.mode, keys: p.keys, seeded: p.seeded });
            if (p.mode !== 'channel') continue;
            if (p.end === 'given') await giveAway(me, p.tag, s);
            else await me.run(p.tag, () => s.settleChannels());
          }
          // Later, the key server closes the full channels the give-aways left (F5), as it would before their expiry.
          ended = performance.now();
          await ksCloser.closeExpiringChannels();
        }, { topUp: 1000 });
        const whileEnding = evs.filter((e) => e.t <= ended);
        for (const p of plan) {
          const seen = viewingAmounts(whileEnding, p.tag);
          console.log(`    ${p.tag.padEnd(7)} ${seen.join(' | ')}`);
          const seeder = p.seeded ? { price: 1, segments: p.keys } : undefined;
          assert.deepEqual(seen, predictAmounts(p.mode, videoOf(p.v), p.keys, p.end, rules, sizing, { seeder }), `${p.tag}: what the mint saw while the viewing ended`);
          const eventually = viewingAmounts(evs, p.tag);
          if (p.end === 'given') console.log(`    ${''.padEnd(7)} with the key server's later closes: ${eventually.join(' | ')}`);
          assert.deepEqual(eventually, predictAmounts(p.mode, videoOf(p.v), p.keys, p.end, rules, sizing, { later: true, seeder }), `${p.tag}: what the mint saw, the key server's later closes included (what the catalogue counts)`);
        }
        assert.deepEqual(r, none, `links: ${JSON.stringify(r)}`);
      });

      if (kind === 'plain') {
        /** Over the synthetic catalogue (linkability-model.ts `catalogue`), per ending: channel against online, viewing by viewing. */
        /** Let the event loop run: the catalogue's sums block it for seconds, and a mint connection it closed meanwhile must be noticed before the next request. */
        const breathe = () => new Promise((r) => setTimeout(r, 50));
        /** The share of viewings (weighted, %) for which `worse(i)`. */
        const shareOf = (online: ReturnType<typeof anonymitySets>, worse: (i: number) => boolean) => {
          const total = online.weights.reduce((t, w) => t + w, 0);
          return Math.round((1000 * online.weights.reduce((t, w, i) => t + (worse(i) ? w : 0), 0)) / total) / 10;
        };
        const compare = async (sizing: Sizing) => {
          const rules = await mintRules();
          const cat = catalogue();
          await breathe();
          const out: Record<Ending, { online: ReturnType<typeof anonymitySets>; channel: ReturnType<typeof anonymitySets>; unitWorse: number; groupedWorse: number }> = {} as never;
          for (const end of ['end', 'left', 'given'] as const) {
            const online = anonymitySets(cat, 'online', end, rules, sizing);
            await breathe();
            const channel = anonymitySets(cat, 'channel', end, rules, sizing);
            await breathe();
            out[end] = { online, channel, unitWorse: shareOf(online, (i) => channel.perUnit[i]! < online.perUnit[i]!), groupedWorse: shareOf(online, (i) => channel.grouped[i]! < online.grouped[i]!) };
          }
          return out;
        };
        const row = (name: string, x: ReturnType<typeof anonymitySets>) => {
          const u = summarise(x.perUnit, x.weights);
          const g = summarise(x.grouped, x.weights);
          const extra = x.extra.reduce((t, e, i) => t + e * x.weights[i]!, 0) / x.weights.reduce((t, w) => t + w, 0);
          return `      ${name.padEnd(34)} per request: p10 ${String(u.p10).padStart(4)}, median ${String(u.median).padStart(4)}, ≤10 videos ${String(u.few).padStart(4)}%   grouped: p10 ${String(g.p10).padStart(4)}, median ${String(g.median).padStart(4)}, ≤10 videos ${String(g.few).padStart(4)}%   keys paid unbought ${extra.toFixed(2)}`;
        };
        let cmp: Awaited<ReturnType<typeof compare>>;
        /**
         * As both parties swept until 2026-12-23: at the close (request by request; endings with a close below
         * capacity). `ksOnly`: as e7fe3d5 built it, the key server later and the viewer at once (review 2026-12-23,
         * item 6: the model then counted only the key server's sweep, and measured 1,004 for it).
         */
        type SweptAtOnce = Record<'end' | 'left', { channel: ReturnType<typeof anonymitySets>; unitWorse: number; ksOnly: ReturnType<typeof anonymitySets> }>;
        let atOnce: SweptAtOnce | undefined;
        const sweptAtOnce = async () => {
          if (atOnce) return atOnce;
          cmp ??= await compare(appSizing());
          const rules = await mintRules();
          const cat = catalogue();
          const out = {} as SweptAtOnce;
          for (const end of ['end', 'left'] as const) {
            const channel = anonymitySets(cat, 'channel', end, rules, { ...appSizing(), sweepLater: false, changeLater: false });
            await breathe();
            const ksOnly = anonymitySets(cat, 'channel', end, rules, { ...appSizing(), sweepLater: true, changeLater: false });
            await breathe();
            const online = cmp[end].online;
            out[end] = { channel, unitWorse: shareOf(online, (i) => channel.perUnit[i]! < online.perUnit[i]!), ksOnly };
          }
          return (atOnce = out);
        };

        it('amounts (a): over a catalogue of 10,000 videos, what a viewing pays narrows the videos it could be no more in channel mode than in online mode (grouped by viewing; a viewing cut short, request by request)', async () => {
          cmp = await compare(appSizing());
          const lines: string[] = [];
          for (const [end, c] of Object.entries(cmp)) {
            lines.push(`    ${end}:`, row('online', c.online), row(`channel (${appSizing().fixed ? 'fixed size' : 'sized by the rest'})`, c.channel), `      channel narrower than online for ${c.unitWorse}% of viewings request by request, ${c.groupedWorse}% grouped`);
          }
          // What paying up the last channel would buy (not built: the viewer pays for keys it did not watch).
          const rules = await mintRules();
          const cat = catalogue();
          for (const roundUp of ['pow2', 'full'] as const)
            for (const end of ['end', 'left'] as const) {
              lines.push(row(`channel, fixed, paid up (${roundUp}), ${end}`, anonymitySets(cat, 'channel', end, rules, { segments: CHANNEL_SEGMENTS, fixed: true, roundUp })));
              await breathe();
            }
          // What sweeping at the close (as both parties did until 2026-12-23) gave: each sweep, right after the close,
          // shows the split exactly. And the key server alone sweeping later, as e7fe3d5 built it: the viewer's sweep
          // still shows the split. The rows above are both swept later (built).
          const once = await sweptAtOnce();
          for (const end of ['end', 'left'] as const) lines.push(row(`channel, fixed, swept at once (before), ${end}`, once[end].channel), `      swept at once: narrower than online for ${once[end].unitWorse}% of viewings request by request`, row(`channel, fixed, key server later only, ${end}`, once[end].ksOnly));
          console.log(`    anonymity sets (videos of 10,000 the mint cannot tell apart):\n${lines.join('\n')}`);
          assert.deepEqual(Object.fromEntries(Object.entries(cmp).map(([e, c]) => [e, c.groupedWorse])), { end: 0, left: 0, given: 0 }, 'grouped by viewing: no viewing narrower than online');
          // Both parties' later sweeps (built 2026-12-23): request by request, no viewing narrower than when they swept
          // at once, and the narrowest less narrow (what is left: the "open" todo below).
          for (const end of ['end', 'left'] as const) {
            assert.ok(cmp[end].channel.perUnit.every((n, i) => n >= once[end].channel.perUnit[i]!), `${end}: a viewing narrower swept later than at once`);
            assert.ok(summarise(cmp[end].channel.perUnit, cmp[end].channel.weights).p10 > summarise(once[end].channel.perUnit, once[end].channel.weights).p10, `${end}: p10 no larger swept later`);
          }
          assert.equal(cmp.given.unitWorse, 0, 'a viewing cut short (given away), request by request: no narrower than online');
        });

        /**
         * The crowd for following amounts: 16 wallets topped up with round amounts people pick
         * (a mix: most 500 to 2,000 sat, a few 200, 3,000, 5,000 and 10,000), all before any viewing,
         * as on a mint that is already in use. With 2 devices (the other scenarios' crowd) nearly every
         * denomination is held by one or two activities, so the measure is capped by the crowd, not by
         * the amounts; with 16, an amount every wallet makes (an 8, a 32) has a set of 8 to 17
         * activities, and one few wallets make (a 4,096) stands out at 1 or 2.
         */
        const CROWD_TOPUPS = [1000, 2000, 500, 5000, 1000, 200, 10000, 1000, 2000, 500, 1000, 3000, 1000, 2000, 500, 1000];
        for (const mode of ['channel', 'online'] as const)
          it(`amounts (b), (c), ${mode}: in a crowd of 16 wallets, a viewer's amounts neither follow its money from the top-up or one viewing to the next, nor show its wallet`, async () => {
            state.events = [];
            const crowd = await settled(CROWD_TOPUPS.map((t, i) => device(`c${i + 1}`, MINT, { topUp: t })));
            // The device under test holds one large proof (topped up with 4,096 sat): a denomination few hold.
            const me = await device('me', MINT, { topUp: 4096 });
            const all = [...crowd, me];
            for (const [tag, v] of [['A', videos[2]!], ['B', videos[0]!]] as const)
              await settled(all.map((d) => watch(d, tag, v, { mode, settle: mode === 'channel' })));
            const { events: evs } = await analyse(`amounts in a crowd, ${mode}`, all, []);
            const flow = amountFlow(evs);
            const tagOf = (d: Device, t: string) => (d.name === 'me' ? t : `${d.name}:${t}`);
            const setOf = (d: Device) => Math.min(...['A', 'B'].map((t) => flow.sets[tagOf(d, t)] ?? Infinity));
            const crowdSets = crowd.map(setOf).sort((a, b) => a - b);
            const median = crowdSets[Math.floor(crowdSets.length / 2)]!;
            const shapes = (t: string) => new Set(all.map((d) => JSON.stringify(amountShape(evs, tagOf(d, t))))).size;
            const mine = flow.links.filter((l) => l.split('-').some((x) => !x.includes(':')));
            console.log(`    ${mode}: follow sets (fewest activities that could have made a proof it spends): me A ${flow.sets.A}, B ${flow.sets.B} (joint ${flow.joint.A}, ${flow.joint.B}); crowd per device ${crowdSets.join(',')}, median ${median}; links ${flow.links.join(',') || 'none'}`);
            console.log(`    ${mode}: distinct amount shapes among 17 viewers of the same video: A ${shapes('A')}, B ${shapes('B')}`);
            for (const d of all.slice(0, 4).concat(me)) console.log(`      ${d.name} A: ${amountShape(evs, tagOf(d, 'A')).join(' ; ') || '(no request of its own)'}`);
            // Whole viewings: how many of the other 16 viewers' requests, in order, look the same.
            const seq = (d: Device, t: string) => JSON.stringify(amountShape(evs, tagOf(d, t)));
            const like = (d: Device, t: string) => all.filter((x) => x !== d && seq(x, t) === seq(d, t)).length;
            const leastAlike = (t: string) => Math.min(...crowd.map((d) => like(d, t)));
            // Request by request: does every request of the viewing look like some ordinary viewer's?
            const unmatched = (t: string) => amountShape(evs, t).filter((r) => !crowd.some((d) => amountShape(evs, tagOf(d, t)).includes(r)));
            console.log(`    ${mode}: viewers whose whole viewing looks like the device under test's: A ${like(me, 'A')}, B ${like(me, 'B')} of 16 (the crowd's least alike: A ${leastAlike('A')}, B ${leastAlike('B')}); its requests no ordinary viewer makes: ${[...unmatched('A'), ...unmatched('B')].join(' ; ') || 'none'}`);
            // (b) An ordinary wallet in this crowd is followed to 3 to 16 activities (measured); 4 is the floor asked of the device under test.
            assert.deepEqual(mine, [], 'the device under test is linked to nothing by amounts');
            assert.deepEqual(flow.links, [], 'nor is any wallet of the crowd (a top-up\'s odd amount, spent in pieces together, can show which top-up they came from)');
            assert.ok(setOf(me) >= 4, `(b) the device under test is followed to at least 4 activities (it was ${setOf(me)})`);
            // (c) Its wallet (topped up with 4,096 sat) does not set it apart: each request looks like an
            // ordinary viewer's, and its whole viewing is no less like the others' than an ordinary viewer's is.
            assert.deepEqual([...unmatched('A'), ...unmatched('B')], [], '(c) requests no ordinary viewer makes');
            for (const t of ['A', 'B']) assert.ok(like(me, t) >= leastAlike(t), `(c) ${t}: its whole viewing is less like the others' than any ordinary viewer's`);
          });

        it("amounts (a), token-paid seeders: over the catalogue, an online viewing that bought segments from a paid seeder with tokens is narrowed no more by what it pays than one served by free mirrors, even by a mint that tells the seeder's redemptions from the key server's", async () => {
          const rules = await mintRules();
          const cat = catalogue();
          const lines: string[] = [];
          const worse: Record<string, number> = {};
          for (const end of ['end', 'left', 'given'] as const) {
            const online = anonymitySets(cat, 'online', end, rules, appSizing());
            await breathe();
            lines.push(row(`online, free mirrors, ${end}`, online));
            const total = online.weights.reduce((t, w) => t + w, 0);
            for (const seeded of [{ price: 1, share: 1 }, { price: 1, share: 0.5 }, { price: 3, share: 1 }] satisfies Seeded[]) {
              const x = anonymitySets(cat, 'online', end, rules, appSizing(), seeded);
              await breathe();
              lines.push(row(`  + seeder at ${seeded.price} sat, ${seeded.share * 100}% of segments`, x));
              const share = (narrower: (i: number) => boolean) => Math.round((1000 * online.weights.reduce((t, w, i) => t + (narrower(i) ? w : 0), 0)) / total) / 10;
              worse[`${end}, ${seeded.price} sat, ${seeded.share}`] = Math.max(share((i) => x.perUnit[i]! < online.perUnit[i]!), share((i) => x.grouped[i]! < online.grouped[i]!));
            }
          }
          console.log(`    anonymity sets with token-paid seeders (videos of 10,000 the mint cannot tell apart):\n${lines.join('\n')}`);
          assert.deepEqual(Object.values(worse).filter((w) => w > 0), [], `narrower than online with free mirrors, % of viewings: ${JSON.stringify(worse)}`);
        });

        it(
          "amounts (a), open: request by request, a channel that ends below its capacity shows the mint something of how many keys it sold (its close; no longer either party's sweep)",
          { todo: 'inherent to closing at the balance: hidden only by paying up to the capacity, or by a mint that hides amounts. Since 2026-12-23 the key server sweeps its part later and the viewer its change, so only the close shows it, split into outputs' },
          async () => {
            cmp ??= await compare(appSizing());
            const once = await sweptAtOnce();
            // The improvement (built 2026-12-23: the key server sweeps its part later, at its own moment, and the viewer
            // its change, review item 6): the mint can no longer tie either sweep, which shows the split exactly, to
            // the close by timing. With the key server's alone (e7fe3d5), the viewer's sweep showed it all the same.
            const sets = (end: 'end' | 'left') => ({ later: summarise(cmp[end].channel.perUnit, cmp[end].channel.weights), now: summarise(once[end].channel.perUnit, once[end].channel.weights) });
            for (const end of ['end', 'left'] as const) {
              const { later, now } = sets(end);
              console.log(`    ${end}, request by request: swept later, median ${later.median}, p10 ${later.p10}, ${cmp[end].unitWorse}% narrower than online; swept at once, median ${now.median}, p10 ${now.p10}, ${once[end].unitWorse}%`);
              assert.ok(cmp[end].channel.perUnit.every((n, i) => n >= once[end].channel.perUnit[i]!), `${end}: no viewing narrower than when swept at once`);
              assert.ok(later.p10 > now.p10, `${end}: the narrowest viewings less narrow (p10 ${later.p10} against ${now.p10})`);
              assert.ok(cmp[end].unitWorse <= once[end].unitWorse, `${end}: no more viewings narrower than online`);
            }
            // Watched to the end: the median set over four times larger (measured 1,004 against 230; 305 with the key
            // server's sweep alone later), every viewing still narrower than online. Left in the app: the median is
            // unchanged (2,378), fewer viewings narrower than online (measured 84.9% against 91%; 88.1%).
            assert.ok(sets('end').later.median >= 3 * sets('end').now.median, `end: median ${sets('end').later.median} against ${sets('end').now.median}`);
            const ksOnly = summarise(once.end.ksOnly.perUnit, once.end.ksOnly.weights).median;
            console.log(`    end, request by request, the key server's sweep alone later (e7fe3d5): median ${ksOnly}`);
            assert.ok(sets('end').later.median >= 3 * ksOnly, `end: the viewer's later sweep is what makes the gain (median ${sets('end').later.median} against ${ksOnly} with the key server's alone)`);
            assert.ok(cmp.left.unitWorse < once.left.unitWorse, `left: ${cmp.left.unitWorse}% against ${once.left.unitWorse}%`);
            // What is left open: the close itself still narrows some viewings below online.
            assert.deepEqual({ end: cmp.end.unitWorse, left: cmp.left.unitWorse }, { end: 0, left: 0 });
          },
        );
      }
    } else {
      // ---------------------------------------------------------------- keyset games (a mint with two active keysets)

      const offered = async (server: string) => (await (await fetch(`${server}/channel/info`)).json()) as ChannelOffer;
      it("a key server offering a rare keyset to one viewer cannot mark that viewing's change: the viewer stays in its wallet's keyset", async () => {
        const own = (await ViewerWallet.open(MINT)).wallet.keysetId;
        const rare = twoKeysets.find((k) => k !== own)!;
        assert.ok((await offered(ks.url)).keyset_id === own, 'the key server offers the keyset every wallet uses');
        // The dishonest part: the offers A's viewer fetches name the other keyset.
        const game = {
          after: async (url: string, _i: RequestInit | undefined, tag: string | undefined, res: Response) => {
            if (tag !== 'A' || !/\/channel\/info/.test(url) || !res.ok) return res;
            const o = (await res.json()) as ChannelOffer;
            return Response.json({ ...o, keyset_id: rare, keyset_ids: [rare] });
          },
        };
        tampers.push(game);
        try {
          const { r, events: evs } = await scenario('keyset game', async (me) => {
            // A: the offer is refused (nothing spent), and the viewing is paid per key instead.
            const a = await watch(me, 'A', videos[0]!, { keys: 2 });
            assert.match(a.channelRefused ?? '', /keyset/);
            assert.equal(me.payer().list().length, 0, 'no channel opened');
            await watch(me, 'B', videos[1]!, { settle: true });
          });
          assert.equal(evs.filter((e) => e.tag && !e.tag.includes(':') && e.ids.includes(rare.toLowerCase())).length, 0, 'the rare keyset never appears in what the viewer sends or is sent');
          assert.deepEqual(r, none, `links: ${JSON.stringify(r)}`);
        } finally {
          tampers.splice(tampers.indexOf(game), 1);
        }
      });
    }

    if (kind === 'two keysets')
      it("a channel in another keyset (say, opened before the wallet moved to a new one): its change and its refund come back in the wallet's own keyset", async () => {
        const w = await ViewerWallet.open(MINT);
        const own = w.wallet.keysetId;
        const other = twoKeysets.find((k) => k !== own)!;
        const now = Math.floor(Date.now() / 1000);
        const sender = await SpilmanSender.create({
          receiverPubkey: newSecpKey().pk, mint: MINT, unit: 'sat', keyset: keysetInfoFromWallet(w.wallet, other), capacity: 4,
          expiry_timestamp: now + 3600, setup_timestamp: now, maximum_amount_for_one_output: 0,
        });
        assert.equal(outputKeysetId(w.wallet, sender.channel), own, 'swept and refunded into the keyset every wallet uses, not the channel’s');
      });

    after(() => {
      const rows = Object.entries(results).map(([k, r]) => `  ${k.padEnd(46)} ${Object.keys(r).map((v) => `${v}: ${(r[v] ?? []).join(',') || 'none'}`).join('; ')}`);
      console.log(`\n  ${MINT}${kind === 'plain' ? '' : ` (${kind})`}: cross-activity links per observer:\n${rows.join('\n')}`);
      if (Object.keys(loads).length) console.log(`\n  mint requests per viewing:\n${Object.entries(loads).filter(([, n]) => n.viewerSwaps + n.serviceSwaps + n.restores + n.checks > 0).map(([k, n]) => `  ${k.padEnd(48)} ${JSON.stringify(n)}`).join('\n')}`);
    });
  });
}

suite(MINT, 'plain');
suite(MINT_RR, 'rerandomized');
suite(MINT_2KS, 'two keysets');
