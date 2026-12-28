/** A creator's minimum to start (src/lib/min-buy.ts, docs/CHANNELS.md "A minimum to start"). The second half needs PPK_MINT. */
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { decodePaymentRequest, getDecodedToken } from '@cashu/cashu-ts';
import { bundleAt, bundlesOf, channelStart, liveStartPrice, startCapacity } from '../src/lib/min-buy.ts';
import { signManifest, generateCreatorKeys } from '../src/lib/crypto.ts';
import { verifyManifest } from '../src/lib/manifest.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey, prepayLocked, spendFromPurse } from '../src/lib/locked.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { play } from '../src/lib/player.ts';
import { startLive } from '../src/lib/live-packager.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { liveManifest, liveSegment, verifyLiveStart, type LiveEntry, type LiveWindow, type Signed } from '../src/lib/live.ts';
import { KeySession, type SessionOptions } from '../src/web/session.ts';
import { StartGate } from '../src/web/start-gate.ts';
import { SITES } from '../src/tube/demo-content.ts';
import { RelayPool, sign, videoEvent } from '../src/tube/nostr.ts';
import { startSite } from '../src/tube/site-server.ts';
import { Cleanup, MINT, challenge, host, listen, makeVideo, newSk, noMint, wallet, type Video } from './reviewret-lib.ts';
import { dirFor } from './maxreview3-lib.ts';
import { putVideo } from './maxreview-lib.ts';

let keyset = '';
async function world(clean: Cleanup, o: { segments?: number; minBuy?: number; stateFile?: string; plain?: boolean } = {}) {
  const outDir = await dirFor(clean);
  const [sk, lockSk] = [newSecpKey().sk, newSecpKey().sk];
  const log: string[] = [];
  const start = (port?: number) =>
    startKeyServer({ outDir, port, mintUrl: MINT, stateFile: o.stateFile ? join(outDir, o.stateFile) : ':memory:', log: (m) => void log.push(m), locked: { privkey: lockSk }, channels: { privkey: sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000, sweepDelaySec: [0, 0] } });
  const ks = await start();
  clean.add(() => ks.close());
  const v = makeVideo({ segments: o.segments ?? 12, bytes: 64, keyServer: ks.url, minBuy: o.minBuy ?? 5 });
  await putVideo(outDir, v);
  if (o.plain) await putVideo(outDir, makeVideo({ segments: 3, bytes: 64, keyServer: ks.url }));
  const mirror = await host([v]);
  clean.add(mirror.close);
  return { ks, v, log, mirror, start, keyUrl: (i: number) => `${ks.url}/content/${v.manifest.contentId}/key/${i}` };
}
async function viewer(w: { v: Video; mirror: { url: string } }, o: Partial<SessionOptions> = {}, sats = 200) {
  const purse = await wallet(sats);
  keyset = purse.wallet.keysetId;
  const channels = await ChannelPayer.load(purse, undefined, { changeDelaySec: [0, 0] });
  const events: string[] = [];
  const s = new KeySession(w.v.manifest, `${w.mirror.url}/m.json`, purse, {
    budget: 100, mode: 'online', channels, onEvent: (e) => void (e.type === 'segment' && events.push(`${e.index} ${e.state} ${e.detail ?? ''}`)), sources: (i) => [`${w.mirror.url}/${w.v.manifest.segments[i]!.cipherSha256}`], ...o,
  });
  return { s, purse, channels, events };
}

/** Each asserts what should hold; each failed at 9852b10 (REVIEW17.md). */
describe('review 17: minimum', { skip: noMint, timeout: 100_000 }, () => {
  for (const n of [15, 20, 25, 30, 60]) it(`F6: ${n} locked proofs for one bundle reach the key server`, async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean, { segments: n, minBuy: n });
    const { s, purse } = await viewer(w, { mode: 'locked' });
    const e = await s.buyKey(0).then(() => undefined, (x: Error) => x);
    assert.equal(e, undefined, `${e?.message}; the wallet went from 200 to ${purse.balance}`);
  });

  it('F7: a bundle of 200 keys can be bought with tickets asked for', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean, { segments: 200, minBuy: 200 });
    const { ticketPublic, ticketSecret } = await import('../src/lib/tickets.ts');
    const { newSecpKey: k } = await import('../src/lib/locked.ts');
    const [creator, seller] = [k().pk.slice(2), k().pk.slice(2)];
    const { s } = await viewer(w, { budget: 300, retained: { creator, ticketKey: ticketPublic(ticketSecret(k().sk, w.v.manifest.contentId)), sellers: [{ seller, url: 'http://127.0.0.1:1' }] } as never }, 400);
    const e = await s.buyKey(0).then(() => undefined, (x: Error) => x);
    assert.equal(e, undefined, e?.message);
  });

  it('F8: prepaid proofs are not dropped, nor the budget passed, by a jump to a longer last bundle', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean, { segments: 33, minBuy: 10 });
    const { s, purse, events } = await viewer(w, { mode: 'locked', budget: 25 }, 100);
    await s.buyKey(0);
    await s.buyKey(25).catch(() => undefined);
    assert.ok(100 - purse.balance <= 25 + 4, `${100 - purse.balance} left the wallet, of a budget of 25; counted as spent: ${s.spent}; ${events.at(-1)}`);
  });

  it('F9: a key server that says "channel closed" after the first payment does not get the minimum twice', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean, { segments: 20, minBuy: 10 });
    const signed = new Map<string, number>();
    let lied = false;
    const front = await listen(async (req, res) => {
      const parts: Buffer[] = [];
      for await (const c of req) parts.push(c as Buffer);
      const body = Buffer.concat(parts);
      if (req.url === '/channel/open') {
        const { payment } = (JSON.parse(body.toString()) as { start: { payment: { channel_id: string; balance: number } } }).start;
        signed.set(payment.channel_id, payment.balance);
      }
      if (req.headers['x-ppk-channel'] && !lied) return (lied = true), res.writeHead(400).end('channel closed');
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => /^(x-|content-type)/.test(k))) as Record<string, string>;
      const r = await fetch(w.ks.url + req.url, { method: req.method, headers, ...(body.length && { body }) });
      res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => /^(x-|content-type|date)/.test(k)))).end(Buffer.from(await r.arrayBuffer()));
    });
    clean.add(front.close);
    const asked: number[] = [];
    const { s } = await viewer({ ...w, v: { ...w.v, manifest: { ...w.v.manifest, keyServer: front.url } } }, { mode: 'channel', budget: 10, approveStart: async (n) => (asked.push(n), true) });
    await s.buyKey(0).catch(() => undefined);
    const total = [...signed.values()].reduce((x, y) => x + y, 0);
    assert.deepEqual(asked, [10], 'control: one yes, to 10');
    assert.ok(total <= 10, `signed over for good: ${total}, counted as spent: ${s.spent}`);
  });

  it('F10: opening the same channel again and again keeps nothing new', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean);
    const { s } = await viewer(w, { mode: 'channel' });
    const real = globalThis.fetch;
    let body = '';
    globalThis.fetch = (async (i: string | URL | Request, o?: RequestInit) => (String(i).endsWith('/channel/open') && (body = String(o?.body)), real(i, o))) as typeof fetch;
    await s.buyKey(0);
    globalThis.fetch = real;
    assert.equal(w.ks.stats.channelsOpened, 1);
    const b = JSON.parse(body) as { start: { payment: { channel_id: string } } };
    const heap = () => ((globalThis as { gc?: () => void }).gc?.(), process.memoryUsage().heapUsed);
    const before = heap();
    for (let i = 0; i < 50; i++) {
      b.start.payment.channel_id = `${i}`.padEnd(500_000, 'x');
      const r = await fetch(`${w.ks.url}/channel/open`, { method: 'POST', body: JSON.stringify(b) });
      await r.text();
    }
    const grew = Math.round((heap() - before) / 2 ** 20);
    assert.equal(w.ks.stats.channelsOpened, 1, `counted as new channels, each kept in memory for good (heap grew ${grew} MB)`);
  });
});
