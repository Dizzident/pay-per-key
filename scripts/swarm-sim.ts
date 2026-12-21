/**
 * A wave of demand for one video, to watch paid seeding grow and shrink.
 *
 *   npx tsx scripts/swarm-sim.ts [--mint http://127.0.0.1:3338] [--peak 3] [--seconds 40]
 *
 * One creator with a single free mirror that serves at most 4 segments a
 * second. Viewers arrive at a rate that rises to a peak and falls back to
 * zero; each watches the video in real time (one 2-second segment a second
 * of wall clock, sped up 2x). When the free mirror is busy a viewer posts a
 * "wanted" note; four independent seeders with different thresholds and
 * prices fetch the video once demand crosses their threshold, sell segments
 * per request over payment channels, and drop it when demand is gone.
 */
import { parseArgs } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { verifyManifest, type SignedManifest } from '../src/lib/manifest.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession } from '../src/web/session.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { KIND, RelayPool, parseSeedOffer, wantEvent, type SeedOffer } from '../src/tube/nostr.ts';
import { creatorDir, loadOrCreateCreator, publishProfile, publishVideo } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder } from '../src/tube/seeder.ts';

const { values: a } = parseArgs({ options: { mint: { type: 'string', default: 'http://127.0.0.1:3338' }, peak: { type: 'string', default: '3' }, seconds: { type: 'string', default: '40' }, 'price-ceiling': { type: 'string', default: '0' } } });
/** Seeders' price follows demand up to this many times their floor (0: fixed prices). */
const CEILING = Number(a['price-ceiling']);
const MINT = a.mint!;
const PEAK = Number(a.peak);
const WAVE = Number(a.seconds);
const SEGMENT_MS = 1000; // a 2 s segment played at 2x
const newSk = () => bytesToHex(generateSecretKey());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const root = await mkdtemp(join(tmpdir(), 'ppk-swarm-'));
const relay = await startRelay({ name: 'relay' });
const pool = new RelayPool([relay.url]);
const mirror = await startBlossom({ name: 'free mirror', dir: join(root, 'mirror'), perSecond: 4, replicationPerSecond: 2 });
const { creator } = await loadOrCreateCreator(root, 'Swarm Creator', '', 17501);
const ks = await startKeyServer({ outDir: creatorDir(root, creator.slug), mintUrl: MINT, port: creator.keyServerPort, locked: { privkey: creator.lockSk }, channels: { minLifetime: 1 } });
await publishProfile(creator, pool, [mirror.url]);
console.log('publishing a 16-second video (8 segments, 1 sat per key)…');
const pub = await publishVideo(creator, {
  generate: { source: 'testsrc2=size=160x90:rate=10', seconds: 16 }, segmentSeconds: 2, title: 'Viral clip', summary: '', hashtags: ['test'],
  pricePerSegment: 1, mint: MINT, blossoms: [mirror.url], relays: pool, root,
});
const check = verifyManifest((await (await fetch(`${mirror.url}/${pub.manifestSha256}.json`)).json()) as SignedManifest);
if (!check.ok) throw new Error(check.reason);
const m = check.manifest;

let t0 = Date.now();
// Each seeder uploads at most 6 segments a second; they join at different levels of demand.
const seederSpecs = [
  { name: 'Seeder A', threshold: 2, price: 1 },
  { name: 'Seeder B', threshold: 4, price: 1 },
  { name: 'Seeder C', threshold: 8, price: 2 },
  { name: 'Seeder D', threshold: 12, price: 1 },
  { name: 'Seeder E', threshold: 16, price: 1 },
  { name: 'Seeder F', threshold: 24, price: 1 },
];
const seeders = await Promise.all(
  seederSpecs.map(async (s) =>
    startSeeder({
      wallet: await ViewerWallet.open(MINT).then(async (w) => (await w.topUp(20), w)), // working capital
      name: s.name, dir: join(root, s.name), nostrSk: newSk(), channelSk: newSecpKey().sk, mintUrl: MINT, price: s.price,
      relays: new RelayPool([relay.url]), perSecond: 6, wantThreshold: s.threshold, wantWindowSec: 10, idleSec: 6, checkMs: 1000,
      ...(CEILING ? { priceCeiling: s.price * CEILING } : {}),
      log: (msg) => console.log(`  [${((Date.now() - t0) / 1000).toFixed(0).padStart(3)} s] ${msg}`),
    }),
  ),
);

// Live offers, as a viewer's app would see them.
const offers = new Map<string, SeedOffer>();
pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [pub.manifestSha256] }], (ev) => {
  const o = parseSeedOffer(ev);
  if (o) offers.set(o.seller, o);
  else offers.delete(ev.pubkey);
});
// Cheapest first; equal prices in random order, so viewers spread over seeders.
const liveOffers = () =>
  [...offers.values()]
    .filter((o) => o.expires > Date.now() / 1000)
    .map((o) => ({ o, r: Math.random() }))
    .sort((x, y) => x.o.price - y.o.price || x.r - y.r)
    .map((x) => x.o);

interface ViewerResult { cost: number; bandwidth: number; stalls: number; fromSeeders: number; ok: boolean }
const results: ViewerResult[] = [];
let active = 0;
const stage = new Map<number, string>();
const payers = new Map<number, { payer: ChannelPayer; wallet: ViewerWallet }>();
let nextId = 0;

async function viewer(): Promise<void> {
  active++;
  const id = nextId++;
  try {
    await watch(id);
  } catch (e) {
    results.push({ cost: 0, bandwidth: 0, stalls: 0, fromSeeders: 0, ok: false });
    const p = payers.get(id);
    console.log(`  viewer ${id} gave up: ${(e as Error).message}; wallet ${p?.wallet.balance}, channels ${JSON.stringify(p?.payer.list().map((c) => [c.keyServer.slice(-5), c.state, c.capacity, c.balance]))}`);
  } finally {
    stage.delete(id);
    active--;
  }
}

async function watch(id: number): Promise<void> {
  stage.set(id, 'funding');
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(40);
  const payer = await ChannelPayer.load(wallet);
  payers.set(id, { payer, wallet });
  let wanted = 0;
  let stalls = 0;
  let fromSeeders = 0;
  const s = new KeySession(m, `${mirror.url}/${pub.manifestSha256}.json`, wallet, {
    budget: 30, mode: 'channel', channels: payer, seedPayer: payer,
    sources: (i) => [`${mirror.url}/${m.segments[i]!.cipherSha256}`],
    seeders: liveOffers,
    onEvent: (e) => {
      if (e.type === 'busy' && Date.now() - wanted > 10_000) {
        wanted = Date.now(); // at most one note per viewer per 10 s, from a throwaway key
        void pool.publish(wantEvent(pub.manifestSha256, [mirror.url], newSk()));
      }
      if (e.type === 'mirror' && e.ok && e.paid) fromSeeders++;
      if (e.type === 'segment' && e.state === 'fetching' && e.detail) stalls++; // buffering: every source busy
      if (e.type === 'segment' || e.type === 'channel') stage.set(id, `${stage.get(id)?.split(' (')[0]} (${JSON.stringify(e)})`);
    },
  });
  let ok = true;
  for (let i = 0; i < m.segments.length; i++) {
    const t = Date.now();
    stage.set(id, `fetching ${i}`);
    for (let tries = 0; ; tries++) {
      try {
        await s.fetchCipher(i);
        break;
      } catch {
        stalls++; // buffering: nobody could serve it yet
        if (tries > 12) {
          ok = false;
          break;
        }
        await sleep(Math.min(4000, 250 * 2 ** Math.min(tries, 4)) * (0.5 + Math.random())); // back off, with jitter
      }
    }
    if (!ok) break;
    stage.set(id, `key ${i}`);
    await s.buyKey(i);
    await sleep(Math.max(0, SEGMENT_MS - (Date.now() - t)));
  }
  stage.set(id, 'settling');
  await payer.settle();
  results.push({ cost: s.cost, bandwidth: s.bandwidth, stalls, fromSeeders, ok });
}

const rate = (t: number) => (t < 0 || t > WAVE ? 0 : PEAK * Math.sin((Math.PI * t) / WAVE)); // viewers arriving per second
t0 = Date.now();
const viewers: Promise<void>[] = [];
const rows: string[] = [];
let carry = 0;
const mirrorBase = { ...mirror.stats };
for (let sec = 0; sec < WAVE + 30; sec++) {
  carry += rate(sec);
  while (carry >= 1) {
    carry -= 1;
    viewers.push(viewer());
  }
  await sleep(1000);
  if (sec % 3 === 2) {
    const seeding = seeders.filter((x) => x.seeding().length > 0).map((x) => x.stats);
    rows.push(
      `| ${String(sec + 1).padStart(3)} s | ${rate(sec).toFixed(1).padStart(4)} | ${String(active).padStart(3)} | ${String(mirror.stats.served - mirrorBase.served).padStart(4)} | ${String(mirror.stats.busy - mirrorBase.busy).padStart(4)} | ${seeding.length} | ${seeders.map((x) => x.stats.segmentsSold).join(' / ')} |`,
    );
    console.log(rows.at(-1));
  }
  if (sec > WAVE && active === 0 && seeders.every((x) => x.seeding().length === 0)) break;
}
if (stage.size) console.log('still running:\n ', [...stage.values()].join('\n  '));
await Promise.race([Promise.all(viewers), sleep(20_000)]);

const done = results.filter((r) => r.ok);
const avg = (f: (r: ViewerResult) => number) => (done.reduce((t, r) => t + f(r), 0) / Math.max(1, done.length)).toFixed(2);
console.log(`\n| time | arrivals/s | watching | free mirror served | free mirror busy | seeders holding it | segments sold (A / B / C / D / E / F) |`);
console.log('|---|---|---|---|---|---|---|');
for (const r of rows) console.log(r);
console.log(`\n${results.length} viewers, ${done.length} watched to the end; per viewer: ${avg((r) => r.cost)} sat in all, ${avg((r) => r.bandwidth)} sat for bandwidth, ${avg((r) => r.fromSeeders)} of ${m.segments.length} segments from seeders, ${avg((r) => r.stalls)} waits while every source was busy (0.3-4 s each, with backoff)`);
console.log(`free mirror: ${mirror.stats.served} segments served (${mirror.stats.replicated} of them to seeders through the replication lane), ${mirror.stats.busy} busy replies`);
for (const [i, x] of seeders.entries()) {
  const balance = await x.cashOut();
  console.log(`${seederSpecs[i]!.name} (joins at ${seederSpecs[i]!.threshold} wants, ${seederSpecs[i]!.price} sat/segment): earned ${x.stats.earned}, fetched ${x.stats.fetched}×, bought ${x.stats.segmentsBought} segments from other seeders (${x.stats.spentUpstream} sat), sold ${x.stats.segmentsSold} over ${x.stats.channelsOpened} channels, ${balance - 20 >= 0 ? '+' : ''}${balance - 20} sat net after fees, dropped ${x.stats.dropped}×`);
}
console.log(`creator: ${ks.stats.channelPayments} keys sold`);

for (const x of seeders) await x.close();
await ks.close();
await mirror.close();
pool.close();
await relay.close();
await rm(root, { recursive: true, force: true });
process.exit(0);
