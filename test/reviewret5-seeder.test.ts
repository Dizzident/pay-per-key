/**
 * REVIEWRET5.md, the seeder's side: a relay that is started again, and a
 * folder that somebody else uses too. Each test says what should hold. Needs a
 * test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { startBlossom } from '../src/tube/blossom.ts';
import { KIND, RelayPool, uploadBlob, wantEvent } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { Cleanup, host, makeVideo, newSk, noMint, seeder, setup, sha, sleep, until, type Video } from './reviewret-lib.ts';

describe('a seeder left alone', { skip: noMint, timeout: 120_000 }, () => {
  /** A seeder that copies what viewers ask for, as by default. `away`: its relay is not there yet when it starts. */
  const alone = async (clean: Cleanup, away: boolean) => {
    const { root } = await setup(clean);
    let relay = await startRelay({ name: 'R' });
    const [url, port] = [relay.url, Number(new URL(relay.url).port)];
    clean.add(() => relay.close());
    const stop = () => relay.close();
    const start = async () => void (relay = await startRelay({ name: 'R', port }));
    const videos = [makeVideo({ title: 'the first' }), makeVideo({ title: 'the second' })] as const;
    const mirror = await host([...videos]);
    clean.add(mirror.close);
    if (away) await stop();
    const pools = [new RelayPool([url]), new RelayPool([url])] as const;
    for (const p of pools) clean.add(() => p.close());
    const s = await seeder(root, pools[0], { seedOnDemand: true, wantPow: 8, checkMs: 1000, offerTtlSec: 10 });
    clean.add(() => s.close());
    const has = (v: Video) => s.seeding().some((x) => x.manifestSha256 === v.manifestSha256);
    /** Viewers want it, one more each second, for as long as this. True once the seeder has it. */
    const wanted = (v: Video, ms: number) => until(async () => (await pools[1].publish(wantEvent(v.manifestSha256, [mirror.url], newSk(), 8)), has(v)), ms, 1000);
    /** Its own offers, on the relay now. */
    const offers = async () => (await pools[1].query([{ kinds: [KIND.seedOffer], authors: [s.pubkey], since: Math.floor(Date.now() / 1000) - 10 }])).events.length;
    return { videos, wanted, offers, stop, start, heard: () => s.stats.wantsSeen };
  };

  it('still hears what viewers want after its relay was started again', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { videos, wanted, offers, stop, start, heard } = await alone(clean, false);
    assert.ok(await wanted(videos[0], 20_000), 'control: it copies the first that viewers want');
    await stop();
    await sleep(1000);
    await start();
    assert.ok(await until(async () => (await offers()) > 0, 20_000, 500), 'control: it has found the relay again, and offers there what it has');
    const before = heard();
    const got = await wanted(videos[1], 25_000);
    t.diagnostic(`the relay was away for a second. Afterwards some 20 viewers, one each second, wanted the second video: the seeder heard ${heard() - before} of them${got ? ', and has it' : ', and does not have it'}`);
    assert.ok(got, 'RelayPool.subscribe asks each relay once, when the program starts: after the first break in the line the seeder hears no "wanted" note any more, until somebody starts it again');
  });

  it('hears what viewers want if its relay came up after it did', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { videos, wanted, stop, start, heard } = await alone(clean, true);
    await sleep(1000);
    await start();
    const got = await wanted(videos[0], 25_000);
    t.diagnostic(`the relay came up a second after the seeder. Some 20 viewers, one each second, wanted a video: the seeder heard ${heard()} of them${got ? ', and has it' : ', and does not have it'}`);
    await stop();
    assert.ok(got, 'after a power cut all start at once: the mint is waited for, the relay is not');
  });
});

describe('a folder that is a mirror', { skip: noMint, timeout: 60_000 }, () => {
  it('keeps its files when a seeder is given it too, also at the seeder’s second start', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { root, pool } = await setup(clean);
    const dir = join(root, 'files');
    const mirror = await startBlossom({ name: 'M', dir, ohttp: false });
    clean.add(() => mirror.close());
    const files = Array.from({ length: 5 }, () => randomBytes(3000));
    for (const b of files) await uploadBlob(mirror.url, b, 'video/mp2t', sha(b), newSk(), 'a segment');
    const there = async () => (await Promise.all(files.map((b) => fetch(`${mirror.url}/${sha(b)}`).then((r) => (void r.body?.cancel(), r.status))))).filter((x) => x === 200).length;
    assert.equal(await there(), 5, 'control: the mirror has them');
    const keys = { nostrSk: newSk(), dir };
    const run = async () => (await seeder(root, pool, keys)).close();
    await run();
    const first = await there();
    await run();
    const second = await there();
    t.diagnostic(`files the mirror serves: 5; after the seeder's first start ${first}; after its second ${second}`);
    assert.equal(first, 5, 'control: the first start leaves them alone');
    assert.equal(second, 5, 'the first start leaves its state.db there, so at the second the folder counts as the seeder’s own, and everything it did not copy itself is deleted');
  });
});
