/**
 * What fake seeders can cost a viewer (docs/SEEDING.md, "Fake seeders").
 * Anyone may post an offer. Needs a test mint: PPK_MINT (default
 * http://127.0.0.1:3338).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startChannelReceiver } from '../src/lib/channel-receiver.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { DAY_LOSSES, SeederBook } from '../src/web/seeder-book.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

/** A seeder that takes channel payments as any does, and answers a paid request with `answer`. */
async function channelSeeder(answer: (res: ServerResponse, sha: string) => void) {
  const w = new Wallet(MINT, { unit: 'sat' });
  await w.loadMint();
  const db = new StateDb(':memory:');
  const stats = { channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintRedemptions: 0, rejected: 0 };
  const rcv = startChannelReceiver({ wallet: w, mintUrl: MINT, unit: 'sat', privkey: newSecpKey().sk, stats, db, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, collect: async () => 0, log: () => undefined });
  const seen = { paid: 0 };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const send = (status: number, body: string | Uint8Array, headers: Record<string, string> = {}) => void (res.writeHead(status, headers), res.end(body));
    if (path.startsWith('/channel/') && (await rcv.route(req, path, send))) return;
    const header = req.headers['x-ppk-channel'];
    if (typeof header !== 'string') return send(402, 'payment required');
    const paid = await rcv.pay(header, path, path.slice(1), 1);
    if (paid.error !== undefined) return send(400, paid.error);
    seen.paid++;
    answer(res, path.slice(1));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: async () => {
      await rcv.stop();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      db.close();
    },
  };
}

describe('fake seeders (needs the test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-fake-seeders-'));
    video = await packageContent({ generateSeconds: 24, segmentSeconds: 4, unit: 'sat', keyServer: 'http://127.0.0.1:1', mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'fakes' });
  });
  after(() => rm(root, { recursive: true, force: true }));

  const session = async (sellers: { url: string; price: number }[], seederBook?: SeederBook, given?: ViewerWallet, events: SessionEvent[] = []) => {
    const wallet = given ?? (await ViewerWallet.open(MINT));
    if (!given) await wallet.topUp(100);
    const payer = await ChannelPayer.load(wallet);
    const m = video.signed.manifest;
    return new KeySession(m, 'http://127.0.0.1:1/manifest.json', wallet, {
      budget: 100, mode: 'channel', channels: payer, seedPayer: payer, patienceMs: 0, onEvent: (e) => void events.push(e),
      sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`],
      seeders: () => sellers, seederBook,
    });
  };

  it('by channel, a seeder that serves wrong bytes is paid for one segment in a viewing, not for each', { timeout: 60_000 }, async () => {
    const fake = await channelSeeder((res) => res.end('not the video'));
    try {
      const s = await session([{ url: fake.url, price: 1 }]);
      for (let i = 0; i < 6; i++) await assert.rejects(s.fetchCipher(i));
      await assert.rejects(s.fetchCipher(0)); // the player tries again
      assert.equal(fake.seen.paid, 1, `paid ${fake.seen.paid} times for nothing`);
    } finally {
      await fake.close();
    }
  });

  it('by channel, a seeder that answers 200 and then stops neither holds the viewing nor is paid again', { timeout: 60_000 }, async () => {
    const fake = await channelSeeder((res) => void (res.writeHead(200), res.write('x')));
    try {
      const s = await session([{ url: fake.url, price: 1 }]);
      const t0 = Date.now();
      const first = await Promise.race([s.fetchCipher(0).then(() => 'served', () => 'given up'), new Promise((r) => setTimeout(() => r('still waiting'), 25_000).unref())]);
      assert.equal(first, 'given up', `after ${Date.now() - t0} ms`);
      await assert.rejects(s.fetchCipher(1));
      assert.equal(fake.seen.paid, 1);
    } finally {
      await fake.close();
    }
  });

  it('by channel, a fake is paid for one segment though many are wanted at once', { timeout: 60_000 }, async () => {
    const fake = await channelSeeder((res) => setTimeout(() => res.end('not the video'), 200));
    try {
      const s = await session([{ url: fake.url, price: 1 }]);
      const got = await Promise.allSettled([0, 1, 2, 3, 4, 5].map((i) => s.fetchCipher(i)));
      assert.ok(got.every((g) => g.status === 'rejected'));
      assert.equal(fake.seen.paid, 1);
    } finally {
      await fake.close();
    }
  });

  it('over many viewings, any number of fakes together cost the limit a day, and a seeder that served before is still paid', { timeout: 120_000 }, async () => {
    const m = video.signed.manifest;
    const fakes = await Promise.all(Array.from({ length: 7 }, () => channelSeeder((res) => res.end('not the video'))));
    const honest = await channelSeeder(async (res, sha) => {
      const i = m.segments.findIndex((x) => x.cipherSha256 === sha);
      res.end(await readFile(join(root, 'public', video.contentId, m.segments[i]!.uri)));
    });
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(400);
    const paid = () => fakes.reduce((t, f) => t + f.seen.paid, 0);
    const offer = (x: { url: string }) => ({ url: x.url, price: 1 });
    try {
      let kept: unknown; // the device's storage, shared by its viewings
      const book = () => new SeederBook({ get: () => kept, set: (d) => void (kept = JSON.parse(JSON.stringify(d))) });
      // A first viewing, with the honest one alone: it has served this device before.
      const first = await session([offer(honest)], book(), wallet);
      for (const i of [0, 1, 2]) await first.fetchCipher(i);
      // The fakes, at the same price and listed before it, are not even tried while it serves.
      const second = await session([...fakes, honest].map(offer), book(), wallet);
      await second.fetchCipher(0);
      assert.equal(paid(), 0, 'one that has served comes first');
      // Six viewings that meet only fakes, two new ones each time as far as they go.
      for (let v = 0; v < 6; v++) {
        const s = await session([...fakes.slice(v), ...fakes.slice(0, v)].map(offer), book(), wallet);
        for (const i of [0, 1]) await assert.rejects(s.fetchCipher(i));
      }
      assert.equal(paid(), DAY_LOSSES, `${paid()} payments for nothing in six viewings`);
      const last = await session([...fakes, honest].map(offer), book(), wallet);
      await last.fetchCipher(3);
      assert.equal(paid(), DAY_LOSSES);
      assert.ok(!JSON.stringify(kept).includes(m.contentId) && !JSON.stringify(kept).includes(m.segments[0]!.cipherSha256), 'no video is written down');
    } finally {
      await Promise.all([...fakes, honest].map((f) => f.close()));
    }
  });
});

describe('the record of seeders', () => {
  const setup = () => {
    let kept: unknown;
    let now = Date.UTC(2026, 11, 25, 10, 20);
    let writes = 0;
    const book = new SeederBook({ get: () => kept, set: (d) => (writes++, void (kept = JSON.parse(JSON.stringify(d)))) }, () => now);
    return { book, later: (ms: number) => void (now += ms), kept: () => JSON.stringify(kept), put: (d: unknown) => void (kept = d), writes: () => writes };
  };
  const HOUR = 3_600_000;

  it('a blamed seeder is refused for a day, then two; one only slow is not; losses count for 24 hours', () => {
    const { book, later } = setup();
    book.lost('http://a', true);
    book.lost('http://slow', false);
    assert.ok(book.refuses('http://a'));
    assert.equal(book.refuses('http://slow'), undefined);
    later(25 * HOUR);
    assert.equal(book.refuses('http://a'), undefined);
    book.lost('http://a', true);
    later(25 * HOUR);
    assert.ok(book.refuses('http://a'));
    assert.equal(book.summary().lostToday, 0);
  });

  it('one that served and then took money is no longer proven', () => {
    const { book, later } = setup();
    for (let i = 0; i < 3; i++) book.served('http://a');
    assert.equal(book.summary().proven, 1);
    assert.deepEqual(book.order([{ url: 'http://new', price: 1 }, { url: 'http://a', price: 2 }, { url: 'http://a', price: 1 }]).map((o) => `${o.url} ${o.price}`), ['http://a 1', 'http://new 1', 'http://a 2']);
    book.lost('http://a', true);
    assert.equal(book.summary().proven, 0);
    later(25 * HOUR);
    for (let i = 0; i < DAY_LOSSES; i++) book.lost(`http://f${i}`, true);
    assert.ok(book.refuses('http://a'), 'and falls under the limit for the unproven');
  });

  it('writes little, forgets after 30 days, and does not trip over a damaged record', () => {
    const { book, later, kept, put, writes } = setup();
    for (let i = 0; i < 50; i++) book.served('http://a');
    assert.equal(writes(), 3);
    assert.ok(!kept().includes(String(Date.UTC(2026, 11, 25, 10, 20))), 'no exact time');
    later(31 * 24 * HOUR);
    assert.equal(book.summary().proven, 0);
    for (const bad of [null, 'x', { seeders: { 'http://a': null }, losses: 'no' }, { seeders: [], losses: [null] }]) {
      put(bad);
      assert.deepEqual(book.summary(), { proven: 0, refused: 0, lostToday: 0 });
      book.served('http://a');
    }
  });
});
