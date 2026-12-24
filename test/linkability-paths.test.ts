/**
 * Linkability (test/linkability-model.ts) on the paths the main test does
 * not take: paid seeders (with a real seeder), release agents, several mints,
 * and a sponsorship that ends mid-viewing. Each scenario runs a crowd of
 * ordinary devices next to the one under test, and asks whether the key
 * server, a seeder, release agents, the mints, or any of them together, can
 * link two activities of that device.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder as startFiles } from '../src/lib/seeder.ts';
import { verifyManifest, type Manifest, type SignedManifest } from '../src/lib/manifest.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { splitKeys, type ReleaseTerms } from '../src/lib/release.ts';
import { CHANNEL_SEGMENTS, KeySession, type SessionOptions } from '../src/web/session.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { RelayPool, keyReleaseEvent } from '../src/tube/nostr.ts';
import { creatorDir, loadOrCreateCreator, publishProfile, publishVideo } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { startReleaseAgent } from '../src/tube/release-agent.ts';
import { analyse, device, learnKeysets, observe, skews, state, trueNow, type Device, type View } from './linkability-model.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
/** A second mint (fee-free), for viewers paying a creator at two mints. */
const MINT2 = process.env.PPK_MINT_NOFEE ?? 'http://127.0.0.1:3339';
const up = (await learnKeysets(MINT)).length > 0;
const up2 = (await learnKeysets(MINT2)).length > 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(100);
  }
};
const results: Record<string, Record<View, string[]>> = {};
const report = () => {
  console.log(`\n  cross-activity links per observer:\n${Object.entries(results).map(([k, r]) => `  ${k.padEnd(44)} ${Object.entries(r).map(([v, l]) => `${v}: ${l.join(',') || 'none'}`).join('; ')}`).join('\n')}`);
  for (const k of Object.keys(results)) delete results[k];
};

/** Spend everything left in the device's wallets (if the mint had seen these proofs before, this would link). */
async function spendAll(me: Device[]) {
  for (const d of me)
    if (d.wallet.balance > 0)
      await d.run('spend', async () => {
        const payee = await ViewerWallet.open(d.wallet.mintUrl);
        await payee.receive(await d.wallet.withdraw());
      });
}

describe('linkability with paid seeders (a real seeder; needs a local test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  let relay: Awaited<ReturnType<typeof startRelay>>;
  let pool: RelayPool;
  let mirror: Awaited<ReturnType<typeof startBlossom>>;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let seeder: Awaited<ReturnType<typeof startSeeder>>;
  const videos: { m: Manifest; url: string }[] = [];

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-linkseed-'));
    relay = await startRelay({ name: 'R' });
    pool = new RelayPool([relay.url]);
    mirror = await startBlossom({ name: 'mirror', dir: join(root, 'mirror') });
    const { creator } = await loadOrCreateCreator(root, 'Link Seed', '', 17611);
    ks = await startKeyServer({
      outDir: creatorDir(root, creator.slug), mintUrl: MINT, port: creator.keyServerPort, stateFile: ':memory:',
      channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 },
    });
    await publishProfile(creator, pool, [mirror.url]);
    for (const title of ['A', 'B']) {
      const pub = await publishVideo(creator, {
        generate: { source: 'testsrc2=size=160x90:rate=10', seconds: 12 }, title, summary: '', hashtags: [],
        pricePerSegment: 1, mint: MINT, blossoms: [mirror.url], relays: pool, root,
      });
      const signed = (await (await fetch(`${mirror.url}/${pub.manifestSha256}.json`)).json()) as SignedManifest;
      const check = verifyManifest(signed);
      assert.ok(check.ok);
      videos.push({ m: check.manifest, url: `${mirror.url}/${pub.manifestSha256}.json` });
    }
    seeder = await startSeeder({
      name: 'Seeder', dir: join(root, 'seeder'), nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, mintUrl: MINT,
      price: 1, relays: pool, wantThreshold: 100, wantPow: 0, idleSec: 3600, checkMs: 3_600_000,
    });
    for (const v of videos) await seeder.seed(v.url.split('/').pop()!.replace('.json', ''), [mirror.url]);
    await until(() => seeder.seeding().length === 2);
    observe(MINT, 'mint');
    observe(ks.url, 'ks');
    observe(seeder.url, 'seeder');
  });
  after(async () => {
    await seeder.close();
    await ks.close();
    await mirror.close();
    pool.close();
    await relay.close();
    await rm(root, { recursive: true, force: true });
    report();
  });

  /** Watch through the seeder (the free mirror is out of reach); `offered()` is the seeder offers the app holds right now. */
  async function viaSeeder(d: Device, tag: string, v: { m: Manifest; url: string }, keys: number, offered: () => { url: string; price: number }[], end = true) {
    return d.run(tag, async () => {
      const s = new KeySession(v.m, v.url, d.wallet, {
        budget: 100, mode: 'channel', channels: d.payer(), seedPayer: d.payer(), onEvent: () => undefined,
        sources: (i) => [`http://127.0.0.1:1/${v.m.segments[i]!.cipherSha256}`], seeders: offered,
      });
      for (let i = 0; i < keys; i++) await s.buyKey(i);
      assert.ok(s.bandwidth > 0, 'paid the seeder');
      if (end) await s.settleChannels();
      return s;
    });
  }

  it("a seeder whose offer is dropped mid-viewing: the viewing's channel to it is still closed at its end; nothing links", async () => {
    state.events = [];
    const offer = [{ url: seeder.url, price: 1 }];
    const crowd = [await device('c1', MINT), await device('c2', MINT)];
    for (const c of crowd) await viaSeeder(c, 'A', videos[0]!, 3, () => offer);
    const me = await device('me', MINT);
    let offers = offer;
    const a = await viaSeeder(me, 'A', videos[0]!, 2, () => offers, false);
    offers = []; // the seeder's offer lapses (or is replaced by one for another mint): the app drops it
    await me.run('A', () => a.settleChannels());
    // (Closed: forgotten, or kept only for its change's later sweep, review 2026-12-23, item 6.)
    assert.deepEqual(me.payer().list().filter((c) => c.state !== 'closed' && c.state !== 'change').map((c) => c.keyServer), [], "every channel of the viewing closed, the seeder's too");
    await viaSeeder(me, 'B', videos[1]!, 3, () => offer);
    await spendAll([me]);
    const { r } = await analyse('seeder offer dropped', [...crowd, me], ['ks', 'seeder', 'mint', 'ks+seeder', 'seeder+mint', 'ks+seeder+mint']);
    results['seeder offer dropped mid-viewing'] = r;
    for (const [v, l] of Object.entries(r)) assert.deepEqual(l, [], `${v}: ${l.join(',')}`);
  });
});

describe('linkability with release agents, two mints, and a sponsor (needs local test mints)', { skip: !(up && up2) && `no mints at ${MINT} and ${MINT2}` }, () => {
  let root: string;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let agents: Awaited<ReturnType<typeof startReleaseAgent>>[];
  let videos: PackageResult[];
  const terms = new Map<string, { terms: ReleaseTerms; author: string }>();

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-linkpaths-'));
    ks = await startKeyServer({
      outDir: root, mintUrl: MINT, mints: [MINT2], stateFile: ':memory:',
      channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 },
    });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    const keys = generateCreatorKeys();
    const common = { generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT, MINT2], creator: keys, outDir: root, pricePerSegment: 1 };
    videos = [await packageContent({ ...common, title: 'A' }), await packageContent({ ...common, title: 'B' })];
    // Release agents hold shares of both videos' keys (2 of 2), from terms the author signed.
    agents = await Promise.all([0, 1].map((i) => startReleaseAgent({ name: `agent ${i}`, dir: join(root, `agent${i}`), mintUrl: MINT, sk: newSecpKey().sk, fee: i, flushMs: 3_600_000 })));
    const nostrSk = generateSecretKey();
    const author = getPublicKey(nostrSk);
    const creatorLock = newSecpKey();
    for (const v of videos) {
      const t: ReleaseTerms = { contentId: v.contentId, threshold: 2, sharePrice: 1, creatorPubkey: creatorLock.pk, mint: MINT, unit: 'sat', agents: agents.map((a, i) => ({ url: a.url, pubkey: a.pubkey, fee: i })) };
      const segKeys = (JSON.parse(await readFile(join(v.privateDir, 'keys.json'), 'utf8')) as { keys: string[] }).keys;
      const shares = await splitKeys(segKeys, 2, 2);
      const ev = keyReleaseEvent(t, bytesToHex(nostrSk));
      for (const [i, a] of agents.entries()) {
        const r = await fetch(`${a.url}/release/${author}/${t.contentId}`, { method: 'PUT', body: JSON.stringify({ terms: ev, shares: shares[i] }) });
        assert.equal(r.status, 200, await r.text());
      }
      terms.set(v.contentId, { terms: t, author });
    }
    observe(MINT, 'mint');
    observe(MINT2, 'mint');
    observe(ks.url, 'ks');
    for (const a of agents) observe(a.url, 'agent');
  });
  after(async () => {
    for (const a of agents) await a.close();
    await ks.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
    report();
  });

  const manifestUrl = (v: PackageResult) => `${files.url}/content/${v.contentId}/manifest.json`;
  async function watch(d: Device, tag: string, v: PackageResult, keys: number, o: Partial<SessionOptions> = {}) {
    return d.run(tag, async () => {
      const s = new KeySession(v.signed.manifest, manifestUrl(v), d.wallet, { budget: 100, mode: 'channel', channels: d.payer(), onEvent: () => undefined, ...o });
      for (let i = 0; i < keys; i++) await s.buyKey(i);
      assert.equal(s.keys.size, keys);
      await s.settleChannels();
      return s;
    });
  }

  it('release agents (keys bought as shares, prepaid locked proofs per viewing): nothing links two viewings', async () => {
    state.events = [];
    const viaAgents = (v: PackageResult) => ({ mode: 'online' as const, release: { ...terms.get(v.contentId)!, prefer: true } });
    const crowd = [await device('c1', MINT), await device('c2', MINT)];
    for (const c of crowd) await watch(c, 'A', videos[0]!, 4, viaAgents(videos[0]!));
    const me = await device('me', MINT);
    await watch(me, 'A', videos[0]!, 2, viaAgents(videos[0]!));
    await watch(me, 'B', videos[1]!, 2, viaAgents(videos[1]!));
    await spendAll([me]);
    const { r } = await analyse('release agents', [...crowd, me], ['agent', 'mint', 'agent+mint']);
    results['release agents'] = r;
    for (const [v, l] of Object.entries(r)) assert.deepEqual(l, [], `${v}: ${l.join(',')}`);
  });

  it('release agents, the crowd prepaying just before an hour and the device just after: nothing links (each prepay\'s locktime counts from the agent\'s clock, not this hour)', async () => {
    // Deterministic form of a flake: refund locktimes rounded up to the hour on the device's clock are shared by every
    // prepay in that hour, so a device whose two viewings fall in the hour after the crowd's has a value no one else has.
    // The crowd's clocks read 10 minutes before the nearest hour boundary, the device's 1 s after it (both within an hour of the agents').
    state.events = [];
    const viaAgents = (v: PackageResult) => ({ mode: 'online' as const, release: { ...terms.get(v.contentId)!, prefer: true } });
    const boundary = Math.round(trueNow() / 3_600_000) * 3_600_000;
    try {
      const crowd = [await device('c1', MINT, { skew: boundary - 600_000 - trueNow() }), await device('c2', MINT, { skew: boundary - 600_000 - trueNow() })];
      for (const c of crowd) await watch(c, 'A', videos[0]!, 4, viaAgents(videos[0]!));
      const me = await device('me', MINT, { skew: boundary + 1_000 - trueNow() });
      await watch(me, 'A', videos[0]!, 2, viaAgents(videos[0]!));
      await watch(me, 'B', videos[1]!, 2, viaAgents(videos[1]!));
      await spendAll([me]);
      const { r } = await analyse('release agents, hour boundary', [...crowd, me], ['agent', 'mint', 'agent+mint']);
      results['release agents, hour boundary'] = r;
      for (const [v, l] of Object.entries(r)) assert.deepEqual(l, [], `${v}: ${l.join(',')}`);
    } finally {
      skews.clear();
    }
  });

  it('two mints (A paid at one, B at the other, channels at both): nothing links', async () => {
    state.events = [];
    const crowd = [await device('c1', MINT), await device('c2', MINT2)];
    for (const c of crowd) await watch(c, 'A', videos[0]!, 4);
    const at1 = await device('me', MINT);
    const at2 = await device('me', MINT2);
    await watch(at1, 'A', videos[0]!, 2);
    await watch(at2, 'B', videos[1]!, 4);
    const atB = [...at2.store.ever.values()];
    assert.equal(atB.length, 1, 'B paid by a channel');
    assert.equal(new URL(atB[0]!.params.mint).port, new URL(MINT2).port, 'at the second mint');
    assert.deepEqual(at2.payer().list().filter((c) => c.state !== 'change'), [], 'closed, then forgotten (audit Q1), or kept only for its change’s later sweep (review 2026-12-23, item 6)');
    await spendAll([at1, at2]);
    const { r } = await analyse('two mints', [...crowd, at1, at2], ['ks', 'mint', 'ks+mint']);
    results['two mints'] = r;
    for (const [v, l] of Object.entries(r)) assert.deepEqual(l, [], `${v}: ${l.join(',')}`);
  });

  it('a sponsorship that ends mid-viewing (the site pays two keys, then declines; the viewer pays the rest by channel): nothing links', async () => {
    state.events = [];
    const site = await device('site', MINT);
    const sponsor = (v: PackageResult) => async (index: number) =>
      site.run('A', async () => {
        if (index >= 2) return { refused: 'this video’s sponsorship budget is spent' };
        const url = `${ks.url}/content/${v.contentId}/key/${index}`;
        await fetch(url).then((r) => r.body?.cancel());
        const { token } = await site.wallet.pay(1);
        const r = await fetch(url, { headers: { 'X-Cashu': token } });
        assert.equal(r.status, 200);
        return { key: await r.arrayBuffer(), paid: 1, credited: 0 };
      });
    const crowd = [await device('c1', MINT), await device('c2', MINT)];
    for (const c of crowd) await watch(c, 'A', videos[0]!, 4);
    const me = await device('me', MINT);
    const a = await watch(me, 'A', videos[0]!, 4, { sponsor: sponsor(videos[0]!) });
    assert.equal(a.sponsored, 2);
    assert.equal([...me.store.ever.values()][0]?.params.capacity, CHANNEL_SEGMENTS, 'the channel opened when the sponsor declined: 16 keys, as any channel');
    await watch(me, 'B', videos[1]!, 4);
    await spendAll([me]);
    const { r } = await analyse('sponsor ends', [...crowd, me, site], ['ks', 'mint', 'ks+mint']);
    results['sponsorship ends mid-viewing'] = r;
    for (const [v, l] of Object.entries(r)) assert.deepEqual(l, [], `${v}: ${l.join(',')}`);
  });
});
