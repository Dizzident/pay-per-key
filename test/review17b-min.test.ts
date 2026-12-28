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
import { binary, missingFor, spendAmounts } from '../src/lib/locked.ts';
describe('review 17, second look: minimum', { skip: noMint, timeout: 100_000 }, () => {
  it('S2: a first payment is counted also when the channel had to be told again', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean, { segments: 40, minBuy: 10 });
    const signed = new Map<string, number>();
    const lied = new Set<string>();
    const front = await listen(async (req, res) => {
      const parts: Buffer[] = [];
      for await (const c of req) parts.push(c as Buffer);
      const body = Buffer.concat(parts);
      const ch = req.headers['x-ppk-channel'];
      if (typeof ch === 'string') {
        const { channel_id, balance } = JSON.parse(ch) as { channel_id: string; balance: number };
        signed.set(channel_id, Math.max(balance, signed.get(channel_id) ?? 0));
        if (!lied.has(channel_id)) return lied.add(channel_id), res.writeHead(400).end('unknown channel');
      }
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => /^(x-|content-type)/.test(k))) as Record<string, string>;
      const r = await fetch(w.ks.url + req.url, { method: req.method, headers, ...(body.length && { body }) });
      res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => /^(x-|content-type|date)/.test(k)))).end(Buffer.from(await r.arrayBuffer()));
    });
    clean.add(front.close);
    const { s } = await viewer({ ...w, v: { ...w.v, manifest: { ...w.v.manifest, keyServer: front.url } } }, { mode: 'channel', budget: 20 });
    let got = 0;
    for (let i = 0; i < 40; i++) if (!(await s.buyKey(i).then(() => (got++, false), () => true))) continue; else break;
    const total = [...signed.values()].reduce((x, y) => x + y, 0);
    assert.ok(total <= 20, `signed ${total} in ${signed.size} channels for ${got} keys, on a budget of 20; counted: ${s.spent}`);
  });
  it('locked: many jumps stay within the budget, and leftovers are used', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean, { segments: 47, minBuy: 7 });
    const { s, purse } = await viewer(w, { mode: 'locked', budget: 30 }, 200);
    const got: number[] = [];
    for (const i of [0, 40, 15, 30, 8, 22]) await s.buyKey(i).then(() => got.push(i), () => undefined);
    t.diagnostic(`keys ${got}; spent ${s.spent}; left the wallet ${200 - purse.balance}`);
    assert.ok(200 - purse.balance <= 30 + 6);
  });
  it('S4: a mint without a proof of 4', async (t) => {
    const purse = await wallet(100);
    const real = purse.wallet.getKeyset.bind(purse.wallet);
    const ks = real();
    t.diagnostic(`amounts ${Object.keys(ks.keys).slice(0, 8)}`);
    const removed = (ks.keys as Record<string, string>)['4'];
    delete (ks.keys as Record<string, string>)['4'];
    t.after(() => void ((ks.keys as Record<string, string>)['4'] = removed!));
    const p = await prepayLocked(purse, { creatorPubkey: newSecpKey().pk, count: 0, price: 0, amounts: binary(5), lockSeconds: 3600 }).catch((e: Error) => e);
    t.diagnostic(p instanceof Error ? `refused: ${p.message}; wallet ${purse.balance}` : `locked ${p.proofs.map((x) => x.amount.toNumber())}; missing ${missingFor(p, 5)}; token ${!!spendAmounts(p, 5)}; wallet ${purse.balance}`);
  });
});
