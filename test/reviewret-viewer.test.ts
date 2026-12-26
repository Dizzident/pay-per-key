/**
 * What fake seeders cost by payment channel when they never answer
 * (docs/SEEDING.md "Fake seeders"). Needs a test mint (PPK_MINT).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { Wallet } from '@cashu/cashu-ts';
import { startChannelReceiver } from '../src/lib/channel-receiver.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { StateDb } from '../src/lib/state-db.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import type { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { DAY_LOSSES, SeederBook } from '../src/web/seeder-book.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { MINT, Cleanup, listen, makeVideo, noMint, sleep, wallet, type Video } from './reviewret-lib.ts';

/** From here on time runs `by` times as fast, for the clock and for the requests' time limits alike. */
function faster(clean: Cleanup, by: number) {
  const [realNow, realTimeout, start] = [Date.now, AbortSignal.timeout, Date.now()];
  Date.now = () => start + (realNow() - start) * by;
  AbortSignal.timeout = (ms) => realTimeout.call(AbortSignal, Math.ceil(ms / by));
  clean.add(() => void ((Date.now = realNow), (AbortSignal.timeout = realTimeout)));
}

/** A seeder that takes channel payments as any does, and answers a paid request with `answer` (as in test/fake-seeders.test.ts). */
async function channelSeeder(clean: Cleanup, answer: (res: ServerResponse, sha: string) => void) {
  const w = new Wallet(MINT, { unit: 'sat' });
  await w.loadMint();
  const db = new StateDb(':memory:');
  const stats = { channelsOpened: 0, channelPayments: 0, channelSignatures: 0, channelsClosed: 0, channelsBlocked: 0, mintRedemptions: 0, rejected: 0 };
  const rcv = startChannelReceiver({ wallet: w, mintUrl: MINT, unit: 'sat', privkey: newSecpKey().sk, stats, db, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, collect: async () => 0, log: () => undefined });
  const seen = { paid: 0 };
  const s = await listen(async (req, res) => {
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
  clean.add(async () => {
    await rcv.stop();
    s.close();
    db.close();
  });
  return { url: s.url, seen };
}
const viewing = async (v: Video, w: ViewerWallet, sellers: { url: string; price: number }[], seederBook?: SeederBook, budget = 100, events: SessionEvent[] = []) => {
  const payer = await ChannelPayer.load(w);
  return new KeySession(v.manifest, 'http://127.0.0.1:1/manifest.json', w, {
    budget, mode: 'channel', channels: payer, seedPayer: payer, patienceMs: 0, onEvent: (e) => void events.push(e),
    sources: (i) => [`http://127.0.0.1:1/${v.manifest.segments[i]!.cipherSha256}`], seeders: () => sellers, seederBook,
  });
};
const device = () => {
  let kept: unknown;
  return () => new SeederBook({ get: () => kept, set: (d) => void (kept = JSON.parse(JSON.stringify(d))) });
};

describe('fake seeders by payment channel (a7c544b)', { skip: noMint, timeout: 240_000 }, () => {
  it('one that hangs up on a paid request is not paid for every segment', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const v = makeVideo({ segments: 12 });
    const fake = await channelSeeder(clean, (res) => res.destroy());
    const book = device();
    const s = await viewing(v, await wallet(100), [{ url: fake.url, price: 1 }], book(), 5);
    for (let i = 0; i < 12; i++) await assert.rejects(s.fetchCipher(i));
    t.diagnostic(`a budget of 5 sat, 12 segments wanted: paid ${fake.seen.paid} times for nothing; the viewing counts ${s.spent} spent, the device's record ${book().summary().lostToday} losses`);
    assert.ok(fake.seen.paid <= 2, `SEEDING.md: "one whose bytes stop … is backed off and then not paid again"; paid ${fake.seen.paid} times`);
  });

  it('nor is one that takes the payment and never answers paid again and again', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const v = makeVideo({ segments: 150 });
    const fake = await channelSeeder(clean, () => undefined);
    const book = device();
    const s = await viewing(v, await wallet(100), [{ url: fake.url, price: 1 }], book());
    faster(clean, 50);
    // Ten minutes of a video, a segment of 4 s wanted every 4 s, as a player asks.
    for (let i = 0; i < 150; i++) {
      void s.fetchCipher(i).catch(() => undefined);
      await sleep(4000 / 50);
    }
    t.diagnostic(`ten minutes: paid ${fake.seen.paid} times for nothing; the viewing counts ${s.spent} spent, the device's record ${book().summary().lostToday} losses`);
    assert.ok(fake.seen.paid <= 2 && book().summary().lostToday >= 1, `SEEDING.md: "one whose bytes stop or drip is backed off and then not paid again"; paid ${fake.seen.paid} times, ${book().summary().lostToday} written down`);
  });

  it('nor do any number of them cost a device more than four prices a day', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const v = makeVideo({ segments: 4 });
    const fakes = await Promise.all(Array.from({ length: 4 }, () => channelSeeder(clean, (res) => res.destroy())));
    const book = device();
    const w = await wallet(400);
    for (let i = 0; i < 4; i++) {
      const s = await viewing(v, w, [{ url: fakes[i]!.url, price: 1 }], book());
      for (let k = 0; k < 4; k++) await assert.rejects(s.fetchCipher(k));
    }
    const paid = fakes.reduce((x, f) => x + f.seen.paid, 0);
    t.diagnostic(`four viewings: ${paid} prices lost, ${book().summary().lostToday} of them in the device's record`);
    assert.ok(paid <= DAY_LOSSES, `SEEDING.md: "four prices a day for each device"; ${paid} were lost, and none was written down`);
  });
});
