/**
 * Review round 3 of item 6 (2026-12-24): the round-2 fixes of the viewer's
 * later change sweep (800534e). Each test asserts what should hold, so it
 * fails on the finding it is named after.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { deserializeProofs, OutputData } from '@cashu/cashu-ts';
import { sweepOutputsFor, sweepWithKeys } from '../src/lib/spilman/index.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { Quota } from './quota-store.ts';
import { createServer } from 'node:http';
import { PaymentRequest } from '@cashu/cashu-ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { QUIET_MS, ViewingActivity } from '../src/web/viewing-activity.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('review-dec3: the viewer’s later change sweep, round-2 fixes (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let v: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-review-dec3-change-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    v = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'review-dec3-change' });
  });
  after(async () => {
    await ks.close();
    await rm(root, { recursive: true, force: true });
  });

  /** One viewing of 3 keys on a 16-sat channel, settled at its end (its change kept for later). */
  async function view(payer: ChannelPayer, scope: string) {
    for (let i = 0; i < 3; i++) {
      const url = `${ks.url}/content/${v.contentId}/key/${i}`;
      const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope }, new URL(url).pathname);
      assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
    return payer.settle(undefined, { scope });
  }

  it('change swept while the wallet could not store it (storage full) is not lost when the page goes: the record kept for it is found again at the next visit (by "Close all" at least), as a channel’s was before the record went bare', async () => {
    // The wallet and the channels each over a quota of its own (test/quota-store.ts): the wallet's full, the channels' not.
    const qw = new Quota();
    const qc = new Quota();
    const ws = qw.store();
    const cs = qc.store();
    const w = await ViewerWallet.open(MINT, { store: ws });
    await w.topUp(60);
    const payer = await ChannelPayer.load(w, cs, { sweepsBy: 'caller' });
    const r = await view(payer, 'v');
    assert.equal(r.later, 13, '(precondition) the change waits for its own moment');
    const id = payer.list().find((c) => c.state === 'change')!.channelId;

    // Its moment: the sweep goes to the mint, which signs; the wallet has no room to write the proofs down.
    qw.full(0);
    const s = await payer.sweepChange(id);
    assert.equal(s.done, true, '(precondition) swept at the mint');
    const held = w.unsavedBalance;
    assert.ok(held > 0, `(precondition) the swept change is held in the tab only (unsaved ${held})`);
    const rec = JSON.parse([...cs.m.values()][0] ?? '{}') as Record<string, unknown>;
    assert.equal(rec.state, 'closed', '(precondition) the record is kept, closed, for the wallet (retire: unstored)');
    assert.ok(rec.unstored !== undefined && Array.isArray(rec.sweep_outputs), '(precondition) with the sweep’s outputs, to fetch the money from the mint again');

    // The page goes before there is room. The next visit, with room again.
    w.pageGone();
    payer.pageGone();
    qw.limit = Infinity;
    const w2 = await ViewerWallet.open(MINT, { store: ws });
    const p2 = await ChannelPayer.load(w2, cs, { sweepsBy: 'caller' });
    const before = w2.balance + w2.unsavedBalance;
    const listed = p2.list().length;
    const leftOver = p2.leftOver;
    await p2.settleOnLoad();
    await p2.settle(); // "Close all": fetches change a page could not store (recoverUnstored(true))
    const gained = w2.balance + w2.unsavedBalance - before;
    // (Round 4, chan: what is fetched again is taken in by a swap (adopt), never added as it is, since it may have been
    // stored and spent since (finding 4): less that swap's input fee.)
    const fee = w2.wallet.getFeesForKeyset((rec.sweep_outputs as unknown[]).length, w2.wallet.keysetId).toNumber();
    assert.ok(
      gained >= held - fee,
      `the swept change (${held} sat, signed at the mint, its outputs in the stored record) came back ${gained} sat at the next visit, "Close all" included. The record (state "closed", no sender_secret_key) is not isCurrent (channel-payer.ts:218-219: only a record with sender_secret_key, or one in state "change"), so ChannelPayer.load skips it: listed ${listed}, left over ${leftOver}. Still in storage, never read again: ${[...cs.m.keys()].length} entr${[...cs.m.keys()].length === 1 ? 'y' : 'ies'}`,
    );
  });
  it('a seeder token taken back by a later retry (2, 10, 30, 60, 120 s after) is a request to the mint the app keeps sweeps 10 minutes away from, as top-ups and "Take it back" are (ViewingActivity.during)', { timeout: 60_000 }, async () => {
    const m = v.signed.manifest;
    // The mint through a proxy that can stop answering (no NUT-19 in its info, so the wallet does not retry by itself).
    let down = false;
    const proxy = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        if (down) return void req.socket.destroy();
        const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks);
        const r = await fetch(`${MINT}${req.url}`, { method: req.method, headers: { 'Content-Type': 'application/json' }, body }).catch(() => undefined);
        if (!r) return void res.writeHead(502).end();
        let out = Buffer.from(await r.arrayBuffer());
        if (req.url === '/v1/info') {
          const info = JSON.parse(out.toString());
          delete info.nuts['19'];
          out = Buffer.from(JSON.stringify(info));
        }
        res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(out);
      });
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const mint = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    // A seeder that asks for a token, then turns the paid request away (503) as the mint goes quiet: the take-back waits.
    const seederSrv = createServer((req, res) => {
      if (typeof req.headers['x-cashu'] !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [mint], undefined, true).toEncodedCreqA() }).end('payment required');
      down = true;
      res.writeHead(503, { 'X-Reason': 'busy' }).end('busy');
    });
    await new Promise<void>((r) => seederSrv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(seederSrv.address() as { port: number }).port}`;
    try {
      const wallet = await ViewerWallet.open(mint, { store: new Quota().store() });
      await wallet.topUp(20);
      // The app's wiring (app.ts:929 and :1081-1082): the viewing is active from its start and on each of its payments,
      // and ends with its settle; nothing else of a viewing's session stamps activity.
      const activity = new ViewingActivity(undefined, { enabled: () => true });
      const viewingId = crypto.randomUUID();
      const events: SessionEvent[] = [];
      let tookBackAt = 0;
      const onEvent = (e: SessionEvent) => {
        events.push(e);
        if ((e.type === 'segment' && (e.state === 'paying' || e.state === 'verified')) || e.type === 'channel' || e.type === 'prepaid' || (e.type === 'mirror' && e.paid)) activity.active(viewingId);
        if (e.type === 'mirror' && /token taken back after all/.test(e.detail ?? '')) tookBackAt ||= Date.now();
      };
      activity.active(viewingId);
      const s = new KeySession(m, 'http://127.0.0.1:1/manifest.json', wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 0, onEvent,
        sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`], seeders: () => [{ url, price: 1 }],
      });
      await assert.rejects(s.fetchCipher(0));
      assert.match(events.map((e) => (e.type === 'mirror' ? e.detail : '')).join('; '), /trying again/, '(precondition) the take-back waits for a retry');
      // The viewer leaves the video: it settles (nothing to settle here), and its 10 minutes start now.
      await activity.ended(viewingId);
      const endedAt = Date.now();
      down = false;
      const deadline = Date.now() + 20_000;
      while (!tookBackAt && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      assert.ok(tookBackAt, '(precondition) the retry took the token back at the mint');
      const gap = tookBackAt - endedAt;
      // 10 minutes after that request (less a second), a scheduled sweep or check must still wait.
      const busy = await activity.busy(tookBackAt + QUIET_MS - 1000);
      assert.equal(
        busy,
        true,
        `a swap at the mint (the token taken back) ${(gap / 1000).toFixed(1)} s after the viewing ended stamps nothing (session.ts takeBackLater: its event has no 'paid', and it is not run through activity.during): a sweep may run ${Math.round((QUIET_MS - gap) / 1000)} s after it, not ${QUIET_MS / 1000} s. With the mint quiet longer, the later retries (10, 30, 60, 120 s apart) come up to ~3.7 min after the failure, whatever page is open then, and cut the 10 minutes by as much`,
      );
    } finally {
      down = false;
      await new Promise<void>((r) => seederSrv.close(() => r()));
      await new Promise<void>((r) => proxy.close(() => r()));
    }
  });

  /** The channel records in a quota store (not its own bookkeeping keys), by key. */
  const records = (m: Map<string, string>) => new Map([...m].filter(([, d]) => d.includes('"channel_id"')).map(([k, d]) => [k, JSON.parse(d) as Record<string, unknown>]));

  /**
   * A record in the shape before item 12 (f639f59 to 5142da8): the whole channel kept, in state 'change', with its
   * change and moment (and, mid-sweep, its sweep's outputs). Made from this code's own records: the channel's as
   * stored just before its close, and the bare one the close then wrote. Returns the store holding only it.
   */
  async function oldShape(midSweep: 'no' | 'at the mint' | 'stored in the wallet') {
    const qc = new Quota();
    const cs = qc.store();
    const w = await ViewerWallet.open(MINT);
    await w.topUp(60);
    const payer = await ChannelPayer.load(w, cs, { sweepsBy: 'caller' });
    for (let i = 0; i < 3; i++) {
      const url = `${ks.url}/content/${v.contentId}/key/${i}`;
      const p = await payer.pay(ks.url, 1, { capacity: 16, lifetime: 3600, scope: 'v' }, new URL(url).pathname);
      assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    }
    const [chId, channel] = [...records(cs.m)][0]!;
    const r = await payer.settle(undefined, { scope: 'v' });
    assert.equal(r.later, 13, '(precondition) the change waits');
    const [bareId, bare] = [...records(cs.m)][0]!;
    const old: Record<string, unknown> = { ...channel, status: 'closed', state: 'change', change: bare.change, sweepAfter: bare.sweepAfter };
    let swept = 0;
    if (midSweep !== 'no') {
      const proofs = deserializeProofs(bare.change as Parameters<typeof deserializeProofs>[0]);
      const outs = sweepOutputsFor(w.wallet, undefined, proofs);
      old.sweep_outputs = outs.map((o) => OutputData.serialize(o));
      const got = await sweepWithKeys(w.wallet, proofs, bare.changeKeys as string[], outs); // the old code's swap, its answer lost...
      if (midSweep === 'stored in the wallet') await w.add(got); // ...or taken in, and the page killed before the record went
      swept = got.reduce((t, p) => t + p.amount.toNumber(), 0);
    }
    cs.entries!.remove(bareId);
    cs.entries!.set(chId, JSON.stringify(old));
    payer.pageGone();
    return { w, cs, chId, swept };
  }

  it('holds: a record in the shape before item 12 is made bare at load (a new id, nothing of its channel) and its change swept once', async () => {
    const { w, cs, chId } = await oldShape('no');
    const p2 = await ChannelPayer.load(w, cs, { sweepsBy: 'caller' });
    const recs = records(cs.m);
    assert.equal(recs.size, 1);
    const [k, rec] = [...recs][0]!;
    assert.notEqual(k, chId, 'a new id');
    assert.deepEqual(['params', 'sender_secret_key', 'keyServer', 'scope', 'funding'].filter((f) => f in rec), [], 'nothing of its channel');
    const before = w.balance;
    const id = p2.list().find((c) => c.state === 'change')!.channelId;
    assert.deepEqual(await p2.sweepChange(id), { returned: 12, done: true });
    assert.equal(w.balance - before, 12);
    assert.equal(records(cs.m).size, 0, 'forgotten once swept');
  });

  for (const mid of ['at the mint', 'stored in the wallet'] as const) {
    it(`holds: an old-shape record whose sweep was already done (${mid}) is made bare with its sweep’s outputs, and the change is counted once, never as spent proofs`, async () => {
      const { w, cs, swept } = await oldShape(mid);
      assert.equal(swept, 12, '(precondition) the old sweep went through at the mint');
      const start = w.balance;
      const p2 = await ChannelPayer.load(w, cs, { sweepsBy: 'caller' });
      const id = p2.list().find((c) => c.state === 'change')!.channelId;
      const r = await p2.sweepChange(id);
      assert.equal(r.done, true);
      const held = (w as unknown as { proofs: { amount: { toNumber(): number }; secret: string; C: string; id: string }[] }).proofs;
      const states = await w.wallet.checkProofsStates(held as never);
      const spentHeld = held.filter((_, i) => states[i]?.state !== 'UNSPENT').reduce((t, p) => t + p.amount.toNumber(), 0);
      const gained = w.balance - start;
      // Taken in by adopt (a swap of its own: one input fee at most), never twice, never spent proofs.
      assert.ok(spentHeld === 0 && (mid === 'at the mint' ? gained >= 10 && gained <= 12 : gained <= 0 && gained >= -2), `gained ${gained}, spent proofs held ${spentHeld}`);
      assert.equal(records(cs.m).size, 0);
    });
  }
});
