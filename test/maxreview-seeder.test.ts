/**
 * Adversarial review of 5938476..HEAD (MAXREVIEW.md): the seeder (src/tube/seeder.ts). Each test says what should
 * hold. Needs a test mint (PPK_MINT).
 */
import { pubkeyOf } from '../src/tube/nostr.ts';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { authHeader } from '../src/lib/http-auth.ts';
import { ownTicket, ticketHeader, ticketPublic, ticketSecret } from '../src/lib/tickets.ts';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson } from '../src/lib/canonical.ts';
import { signEd25519 } from '../src/lib/crypto.ts';
import type { LiveEntry } from '../src/lib/live.ts';
import { Cleanup, buyCapacity, host, listen, makeVideo, newSk, noMint, now, seeder, sellerAt, setup, sha, sleep, until, wallet } from './reviewret-lib.ts';
import { liveStart } from './maxreview-lib.ts';

/** From here on time runs `by` times as fast, for the clock and for the requests' time limits alike. */
function faster(clean: Cleanup, by: number) {
  const [realNow, realTimeout, start] = [Date.now, AbortSignal.timeout, Date.now()];
  Date.now = () => start + (realNow() - start) * by;
  AbortSignal.timeout = (ms) => realTimeout.call(AbortSignal, Math.ceil(ms / by));
  clean.add(() => void ((Date.now = realNow), (AbortSignal.timeout = realTimeout)));
}

/** Buy capacity for a live stream (1 sat is enough for a day). */
async function orderStream(url: string, sk: string, s: ReturnType<typeof liveStart>, sources: string[], token: string, segments: number) {
  const body = JSON.stringify({ id: randomBytes(16).toString('hex'), seller: await sellerAt(url), contentId: s.body.streamId, manifestSha256: s.sha256, sources, ticketKey: ticketPublic(ticketSecret(sk, s.body.streamId)), segments, price: 1, until: now() + 86_400, token });
  const res = await fetch(`${url}/capacity`, { method: 'POST', body, headers: { Authorization: authHeader('POST', `${url}/capacity`, sk, [['payload', sha(body)]]) } });
  return { status: res.status, text: await res.text() };
}

describe('an order for a live stream', { skip: noMint, timeout: 60_000 }, () => {
  it('makes the seeder ask no address that it would refuse as a source', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    // Something on the seeder's own network that acts on a GET.
    const asked: string[] = [];
    const inside = await listen((req, res) => (asked.push(req.url!), res.writeHead(200).end('ok')));
    clean.add(inside.close);
    const s = await seeder(c.root, c.pool);
    clean.add(() => s.close());
    const evil = newSk();
    const w = await wallet(20);
    const target = `${inside.url}/admin/reboot?now=1&x=`;
    const start = liveStart({ keyServer: target, segmentSeconds: 0.001 });
    const own = await listen((req, res) => (req.url!.startsWith(`/${start.sha256}`) ? res.writeHead(200).end(start.raw) : res.writeHead(404).end()));
    clean.add(own.close);

    assert.equal((await orderStream(s.url, evil, start, [target], (await w.pay(2)).token, 2)).status, 400, 'control: as a source, this address is refused');
    const got = await orderStream(s.url, evil, start, [own.url], (await w.pay(2)).token, 2);
    assert.equal(got.status, 200, got.text);
    await until(() => asked.length > 0, 5000);
    const at = asked.length;
    await sleep(3000);
    t.diagnostic(`requests to it: ${asked.length}, ${((asked.length - at) / 3).toFixed(1)} a second; the first: GET ${asked[0]}`);
    assert.deepEqual(asked, [], 'the key server named in the start record is asked without any of the checks made on sources');
  });
});

describe('capacity paid ahead', { skip: noMint, timeout: 90_000 }, () => {
  /** Two seconds for each segment (of the clock), which runs 50 times as fast. */
  const copied = async (clean: Cleanup, segments: number, minutes: number) => {
    const video = makeVideo({ segments });
    const c = await setup(clean, { video });
    let asked = 0;
    const slow = await listen(async (req, res) => {
      const b = video.blobs.get(/^\/([0-9a-f]{64})/.exec(req.url!)?.[1] ?? '');
      if (!b) return res.writeHead(404).end();
      asked++;
      await sleep(40);
      res.writeHead(200).end(b);
    });
    clean.add(slow.close);
    const log: string[] = [];
    const s = await seeder(c.root, c.pool, { log: (x) => void log.push(x) }); // (everything at its defaults)
    clean.add(() => s.close());
    const w = await wallet(120);
    faster(clean, 50);
    const got = await buyCapacity(s.url, c.nostrSk, video, w, { segments: 20, sources: [slow.url] });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    const end = Date.now() + minutes * 60_000;
    while (Date.now() < end && !s.stats.fetched) await sleep(50), await s.tick();
    return { s, asked, log: log.filter((x) => /could not seed|now seeding/.test(x)) };
  };

  it('for a long video gets it held: what has been copied when the time is up is not thrown away', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const short = await copied(clean, 15, 3);
    assert.equal(short.s.stats.fetched, 1, `control: a video that takes half a minute to copy: ${short.log.join('; ')}`);
    await clean.run();
    // (4 s segments: 40 of them are under three minutes of video. At 2 s for each, as here, it takes 80 s; a film at 5 Mbit/s over a line of 100 takes minutes.)
    const long = await copied(clean, 40, 15);
    t.diagnostic(`15 minutes: ${long.asked} blobs copied for a video of 41; held: ${long.s.seeding().length}; ${long.log.map((x) => x.replace(/^Honest: /, '')).join('; ')}`);
    assert.equal(long.s.stats.fetched, 1, 'paid for, and never held: each try has 60 s for the whole video, then starts again from nothing');
  });

  it('is not sold to two creators at once when the seeder has room for one video more', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const videos = [makeVideo(), makeVideo()];
    const free = await host(videos);
    clean.add(free.close);
    const log: string[] = [];
    const s = await seeder(c.root, c.pool, { maxVideos: 1, log: (x) => void log.push(x) });
    clean.add(() => s.close());
    const wallets = [await wallet(40), await wallet(40)];
    const got = await Promise.all(videos.map((v, i) => buyCapacity(s.url, newSk(), v, wallets[i]!, { segments: 20, sources: [free.url] })));
    await until(() => s.stats.fetched > 0);
    for (let i = 0; i < 5; i++) await s.tick(), await sleep(200);
    t.diagnostic(`orders for two videos, room for one: ${got.map((x) => x.status).join(', ')}; held: ${s.seeding().length}; ${log.filter((x) => /could not/.test(x)).join('; ')}`);
    assert.deepEqual(got.map((x) => x.status).sort(), [200, 409], 'both were paid; the second creator’s video is never held');
  });
});

describe('a live stream that stalls and goes on', { skip: noMint, timeout: 60_000 }, () => {
  it('is followed again by the seeder that was paid for it', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const c = await setup(clean);
    const entries: { body: LiveEntry; signature: string }[] = [];
    let down = false;
    let start: ReturnType<typeof liveStart>;
    const blobs = new Map<string, Buffer>();
    // The creator's key server and its mirror in one.
    const creator = await listen((req, res) => {
      const u = new URL(req.url!, 'http://x');
      if (down) return res.destroy();
      if (u.pathname.startsWith('/live/')) {
        const from = u.searchParams.get('from');
        return res.writeHead(200).end(JSON.stringify({ start: null, entries: from === null ? entries.slice(-4) : entries.filter((e) => e.body.index >= Number(from)).slice(0, 30) }));
      }
      const b = blobs.get(u.pathname.slice(1, 65));
      return b ? res.writeHead(200).end(b) : res.writeHead(404).end();
    });
    clean.add(creator.close);
    start = liveStart({ keyServer: creator.url, segmentSeconds: 2 });
    blobs.set(start.sha256, start.raw);
    const make = () => {
      const bytes = randomBytes(1000);
      blobs.set(sha(bytes), bytes);
      const body: LiveEntry = { type: 'live-entry', streamId: start.body.streamId, index: entries.length, duration: 2, iv: randomBytes(16).toString('hex'), cipherSha256: sha(bytes), plainSha256: sha(randomBytes(8)), madeAt: now() } as LiveEntry;
      entries.push({ body, signature: signEd25519(canonicalJson(body), start.creator.privateKeyPem) });
    };
    // (Private addresses are fine here: the seeder is on one too.)
    const log: string[] = [];
    const s = await seeder(c.root, c.pool, { log: (x) => void log.push(x) });
    clean.add(() => s.close());
    make();
    const sk = newSk();
    const got = await orderStream(s.url, sk, start, [creator.url], (await (await wallet(80)).pay(60)).token, 60);
    assert.equal(got.status, 200, got.text);
    const holds = async (i: number) => (await fetch(`${s.url}/${entries[i]!.body.cipherSha256}`)).status !== 404;
    assert.ok(await until(() => holds(0)), 'control: it follows the stream');
    faster(clean, 20);
    // The creator's line is down for a minute and a half; the encoder goes on, and so does the stream afterwards.
    down = true;
    await sleep(90_000 / 20);
    down = false;
    let back = false;
    for (let i = 0; i < 60 && !back; i++) {
      make();
      await sleep(100); // 2 s of the clock
      await s.tick();
      back = await holds(entries.length - 1);
    }
    t.diagnostic(`two minutes after the line came back: the newest segment is ${back ? '' : 'not '}held; capacity left ${((await (await fetch(`${s.url}/capacity`)).json()) as { room: number }).room === 100_000 ? 'none' : 'yes'}; ${log.filter((x) => /air|without saying/.test(x)).join('; ')}`);
    assert.ok(back, 'the stream goes on, the capacity is paid for, and the seeder never looks at it again');
  });
});

describe('a seeder that restarts', { skip: noMint, timeout: 60_000 }, () => {
  /** An honest seeder with a video that a creator paid ahead for, and one that nobody paid for; then started again. */
  const restarted = async (clean: Cleanup, mirrorGone: boolean) => {
    const c = await setup(clean);
    const other = makeVideo({ segments: 6 });
    const free = await host([c.video, other]);
    clean.add(free.close);
    const dir = join(c.root, 'seeder');
    const opts = { dir, nostrSk: newSk(), channelSk: newSk(), fetchTimeoutSec: 6 }; // (so that the test ends soon: stopping waits for a copy under way)
    let s = await seeder(c.root, c.pool, opts);
    clean.add(() => s.close());
    const creator = newSk();
    await buyCapacity(s.url, creator, c.video, await wallet(60), { segments: 30, sources: [free.url] });
    await s.seed(other.manifestSha256, [free.url]);
    assert.ok(await until(() => s.stats.fetched === 2), 'control: both are held');
    await s.close();
    if (mirrorGone) free.close();
    s = await seeder(c.root, c.pool, opts);
    await s.tick();
    return { c, s, dir, other, creator };
  };
  const ticketFor = async (x: Awaited<ReturnType<typeof restarted>>, i: number) => {
    const sk = ticketSecret(x.creator, x.c.video.manifest.contentId);
    const r = await fetch(`${x.s.url}/${x.c.video.manifest.segments[i]!.cipherSha256}`, { headers: { 'X-PPK-Ticket': ticketHeader(ownTicket(sk, { creator: pubkeyOf(x.creator), seller: await sellerAt(x.s.url) }), ticketPublic(sk), pubkeyOf(x.creator)) } });
    return `${r.status} ${r.status === 200 ? '' : await r.text()}`.trim();
  };

  it('still serves what a creator paid it ahead for, also when the mirror it copied from is gone', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const there = await restarted(clean, false);
    assert.ok(await until(() => there.s.stats.fetched === 1), 'control: with the mirror there, it copies the video again');
    assert.equal(await ticketFor(there, 0), '200', 'control');
    const gone = await restarted(clean, true);
    await sleep(3000);
    const onDisk = (await Promise.all([...gone.c.video.blobs.keys()].map((b) => stat(join(gone.dir, b)).then(() => 1, () => 0)))).reduce((a: number, b) => a + b, 0);
    const got = await ticketFor(gone, 0);
    t.diagnostic(`all ${onDisk} of the video's ${gone.c.video.blobs.size} files are in its folder; a viewer's ticket: ${got}`);
    assert.equal(onDisk, gone.c.video.blobs.size, 'control');
    assert.equal(got, '200', 'it was paid for 30 segments and holds every byte of them, but does not look at its own folder');
  });

  it('does not keep for ever the files of videos it no longer seeds', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const x = await restarted(clean, false);
    assert.ok(await until(() => x.s.stats.fetched === 1), 'control');
    await x.s.tick();
    const served = (await fetch(`${x.s.url}/${x.other.manifestSha256}`)).status;
    const left = (await Promise.all([...x.other.blobs.keys()].map((b) => stat(join(x.dir, b)).then((f) => f.size, () => 0)))).reduce((a, b) => a + b, 0);
    t.diagnostic(`the video nobody paid for: its manifest answers ${served}; ${left} bytes of it are still on the disk`);
    assert.equal(served, 404, 'control: it is not seeded any more');
    assert.equal(left, 0, 'nothing ever removes them: every restart leaves up to `maxVideos` videos behind');
  });
});
