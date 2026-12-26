/**
 * Adversarial review of 5938476..HEAD (MAXREVIEW.md): seeders paid ahead for a live stream, and the OHTTP relay that
 * viewers and the creator's tests go through. Each test says what should hold. Needs a test mint (PPK_MINT) and ffmpeg.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { liveManifest, liveSegment, type LiveWindow } from '../src/lib/live.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { attachOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { defaultGateway, fetchGatewayPins, pinTags } from '../src/lib/ohttp.ts';
import { startBlossom } from '../src/tube/blossom.ts';
import { goLive } from '../src/tube/live.ts';
import { KIND, PPK_TAG, RelayPool, pubkeyOf, seedOfferEvent, type NostrEvent } from '../src/tube/nostr.ts';
import { creatorDir, loadOrCreateCreator } from '../src/tube/publish.ts';
import { startRelay } from '../src/tube/relay.ts';
import { ownStreams, startRetainerAgent, type RetainerPolicy } from '../src/tube/retainer.ts';
import { parseRetainerList, receiptEvent, retainerListEvent } from '../src/tube/retainer-events.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { setupNetworkPrivacy } from '../src/web/network-privacy.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { Cleanup, MINT, listen, newSk, noMint, now, until, wallet } from './reviewret-lib.ts';

/** A creator on air, and an honest seeder, everything at its defaults (so with an OHTTP gateway), that another creator, trusted here, retains. */
async function onAir(clean: Cleanup, port: number) {
  const root = await mkdtemp(join(tmpdir(), 'ppk-maxlive-'));
  clean.add(() => rm(root, { recursive: true, force: true }));
  const relay = await startRelay({ name: 'R' });
  clean.add(() => relay.close());
  const pool = new RelayPool([relay.url]);
  clean.add(() => pool.close());
  const mirror = await startBlossom({ name: 'M', dir: join(root, 'mirror') });
  clean.add(() => mirror.close());
  const { creator } = await loadOrCreateCreator(root, 'On Air', '', port);
  const dir = creatorDir(root, creator.slug);
  const ks = await startKeyServer({ outDir: dir, mintUrl: MINT, port: creator.keyServerPort, ticketSk: creator.lockSk });
  clean.add(() => ks.close());
  const seederSk = newSk();
  const seeder = await startSeeder({ name: 'Follower', dir: join(root, 's'), nostrSk: seederSk, channelSk: newSecpKey().sk, mintUrl: MINT, price: 1, relays: pool, seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000 });
  clean.add(() => seeder.close());
  const other = newSk();
  const theirs = { id: '00'.repeat(16), contentId: 'aa'.repeat(16), manifestSha256: 'cd'.repeat(32), creator: pubkeyOf(other), segments: 5, price: 1, unit: 'sat', until: now() + 3600 };
  await pool.publish(retainerListEvent({ contentId: theirs.contentId, manifestSha256: theirs.manifestSha256, ticketKey: 'ab'.repeat(96), retained: [{ seller: seeder.pubkey, url: seeder.url, since: now(), receipt: receiptEvent(theirs, seederSk) }] }, other));
  const live = await goLive(creator, { generate: { source: 'testsrc=size=160x90:rate=10' }, title: 'On air', summary: '', hashtags: [], pricePerSegment: 1, segmentSeconds: 1, mint: MINT, blossoms: [mirror.url], relays: pool, root });
  clean.add(() => live.stop());
  await live.announced;
  const log: string[] = [];
  const agent = async (policy: Partial<RetainerPolicy>) => {
    const a = await startRetainerAgent({
      nostrSk: creator.nostrSk, ticketSk: creator.lockSk, dbFile: join(root, `r-${newSk().slice(0, 8)}.db`), relays: pool, wallet: await wallet(200), checkMs: 0, log: (x) => void log.push(x), videos: () => ownStreams(dir, [mirror.url]),
      policy: { budgetPerDay: 150, maxSeeders: 1, trust: [pubkeyOf(other)], liveSegments: 60, testEverySec: 3600, recordEverySec: 3600, ...policy },
    });
    clean.add(() => a.close());
    return a;
  };
  const window = async (from?: number) => (await (await fetch(`${ks.url}/live/${live.streamId}${from === undefined ? '' : `?from=${from}`}`)).json()) as LiveWindow;
  const list = async () => (await pool.query([{ kinds: [KIND.retainers], authors: [pubkeyOf(creator.nostrSk)] }])).events.map((e) => parseRetainerList(e))[0];
  return { root, relay, pool, mirror, creator, ks, seeder, seederSk, live, agent, log, window, list };
}

/** Viewings of it in the app's default setting, with an OHTTP relay: the app's own fetch wrapper, and the records the app reads for a stream (and `more`). */
async function viewer(clean: Cleanup, c: Awaited<ReturnType<typeof onAir>>) {
  await (await c.agent({})).tick();
  const l = (await c.list())!;
  assert.deepEqual(l.retained.map((r) => r.url), [c.seeder.url], 'control: paid ahead for the stream, and listed');
  const ohttp = await startOhttpRelay({});
  clean.add(() => ohttp.close());
  const busy = await listen((_, res) => void res.writeHead(503).end());
  clean.add(busy.close);
  return async (more: NostrEvent[]) => {
    // (Reached directly here, to keep to the point: all but the seeder.)
    const np = setupNetworkPrivacy({ relay: ohttp.url }, [MINT, c.ks.url, c.mirror.url, busy.url, c.relay.url.replace(/^ws/, 'http')]);
    const pool = Object.assign(new RelayPool([c.relay.url]), { onVerified: np.learn });
    try {
      assert.equal(np.mode, 'require', 'control: the default');
      // src/web/tube/app.ts: loadLive, loadProfiles, askRetainers, useRetainers. (No offers: "Not for a stream".)
      const pk = pubkeyOf(c.creator.nostrSk);
      for (const f of [{ kinds: [KIND.live], '#t': [PPK_TAG], limit: 50 }, { kinds: [KIND.profile, KIND.blossomServers], authors: [pk] }, { kinds: [KIND.retainers], authors: [pk] }, { kinds: [KIND.deliveryRecord], authors: [pk] }]) await pool.query([f]);
      np.focus(pk); // (as the page does for the creator of what is watched)
      for (const ev of more) np.learn(ev);
      const purse = await wallet(40);
      const first = await c.window();
      const m = liveManifest(first.start.body);
      const events: SessionEvent[] = [];
      let free = true;
      const s = new KeySession(m, `${c.mirror.url}/${l.manifestSha256}.json`, purse, {
        live: true, budget: 30, mode: 'online', patienceMs: 3000, onEvent: (e) => void events.push(e), relayed: true,
        sources: (i) => [`${free ? c.mirror.url : busy.url}/${m.segments[i]!.cipherSha256}`],
        retained: { creator: pk, ticketKey: l.ticketKey, sellers: l.retained },
      });
      let next = first.entries[0]!.body.index;
      let bought = 0;
      await until(async () => {
        for (const e of (await c.window(next)).entries) {
          if (e.body.index !== next || bought >= 5 || s.stopped) continue;
          s.extend(liveSegment(e.body, first.start.body));
          await s.buyKey(next++).then(() => bought++, () => undefined);
          free = false; // the mirrors are busy from the second segment on
        }
        return bought >= 5 || !!s.stopped;
      }, 25_000);
      return { bought, tickets: events.filter((e) => e.type === 'mirror' && e.ok && e.how === 'ticket').length, why: events.flatMap((e) => (e.type === 'mirror' && !e.ok && e.how === 'ticket' ? [e.detail] : []))[0], stopped: s.stopped };
    } finally {
      pool.close();
      np.uninstall();
    }
  };
}
const offerOf = (c: { seeder: { url: string } }, sk: string, pins: string[][]) => seedOfferEvent({ name: 'F', manifestSha256: 'ef'.repeat(32), url: c.seeder.url, price: 1, unit: 'sat', mint: MINT, expires: now() + 3600 }, sk, pins);

describe('viewers in the app’s default setting (network privacy: Required)', { skip: noMint, timeout: 120_000 }, () => {
  it('reach the seeder that a live stream’s creator paid ahead', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await onAir(clean, 17561);
    const watch = await viewer(clean, c);
    // Control: with an offer of the seeder's read (for some video), which pins its key, all is well.
    const offer = offerOf(c, c.seederSk, pinTags(c.seeder.url, await fetchGatewayPins(defaultGateway(c.seeder.url))));
    const withPins = await watch([offer]);
    assert.deepEqual([withPins.bought, withPins.tickets], [5, 4], `control: with its key pinned by some offer: ${JSON.stringify(withPins)}`);
    const got = await watch([]);
    t.diagnostic(`as the page reads it: ${got.bought} of 5 segments, ${got.tickets} for tickets; ${got.why}; stopped: ${got.stopped}`);
    assert.equal(got.tickets, 4, 'nothing the page reads for a stream pins the seeder’s OHTTP key, so it is not contacted: what the creator paid ahead serves nobody');
  });

  it('go on reaching it when a stranger signs an offer with its address and another key', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await onAir(clean, 17562);
    const watch = await viewer(clean, c);
    const own = offerOf(c, c.seederSk, pinTags(c.seeder.url, await fetchGatewayPins(defaultGateway(c.seeder.url))));
    const other = await listen((_, res) => void res.end());
    clean.add(other.close);
    const stranger = offerOf(c, newSk(), pinTags(c.seeder.url, await (await attachOhttpGateway(other.server, {})).pins()));
    const got = await watch([own, stranger]);
    t.diagnostic(`${got.bought} of 5 segments, ${got.tickets} for tickets; ${got.why}`);
    assert.equal(got.tickets, 4, 'one free event, and no viewer uses the seeder that the creator paid; the agent, which goes by the seeder’s own offer, sees nothing wrong');
  });
});
