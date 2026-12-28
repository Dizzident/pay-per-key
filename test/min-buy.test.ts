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

describe('bundles', () => {
  it('each key is in exactly one, each reaches the minimum, and a short rest joins the one before', () => {
    assert.deepEqual(bundlesOf(Array(12).fill(1), 5), [{ from: 0, to: 5, price: 5 }, { from: 5, to: 12, price: 7 }]);
    assert.deepEqual(bundlesOf(Array(3).fill(1), 5), [{ from: 0, to: 3, price: 3 }], 'never more than the video');
    assert.deepEqual(bundlesOf([3, 3, 3, 3], 5), [{ from: 0, to: 2, price: 6 }, { from: 2, to: 4, price: 6 }]);
    for (let n = 1; n < 40; n++)
      for (const min of [1, 2, 7, 100]) {
        const prices = Array.from({ length: n }, (_, i) => (i % 3) + 1);
        const b = bundlesOf(prices, min);
        assert.deepEqual(b.flatMap((x) => Array.from({ length: x.to - x.from }, (_, i) => x.from + i)), prices.map((_, i) => i));
        assert.equal(b.reduce((t, x) => t + x.price, 0), prices.reduce((x, y) => x + y));
        assert.ok(b.length === 1 || b.every((x) => x.price >= min));
      }
  });
  it('a video without a minimum has none; a stream starts at whole keys', () => {
    assert.equal(channelStart(makeVideo().manifest, 0), undefined);
    assert.equal(channelStart(makeVideo({ minBuy: 0 }).manifest, 0), undefined);
    assert.equal(liveStartPrice(10, 3), 12);
    const m = makeVideo({ segments: 40, minBuy: 5 }).manifest;
    assert.deepEqual(bundleAt(m, 7), { from: 5, to: 10, price: 5 });
    assert.equal(startCapacity(m, channelStart(m, 7)!, 16), 20, 'whole bundles');
  });
  it('it is signed: another amount, or one that is not a whole number, is refused', () => {
    const creator = generateCreatorKeys();
    const { manifest } = makeVideo({ creator, minBuy: 5 });
    const signed = signManifest(manifest, creator.privateKeyPem);
    assert.ok(verifyManifest(signed).ok);
    assert.equal(verifyManifest({ ...signed, manifest: { ...manifest, minBuy: 50 } }).ok, false);
    for (const minBuy of [-1, 1.5, '5' as never]) assert.equal(verifyManifest(signManifest({ ...manifest, minBuy }, creator.privateKeyPem)).ok, false);
  });
});

describe('the question before a start (start-gate.ts)', () => {
  const gate = (auto: number, budget = 40) => {
    const shown: unknown[] = [];
    return { g: new StartGate(() => ({ auto, budget }), (q) => shown.push(q)), shown };
  };
  it('under and at the setting: at once; over it, or over the budget: only after a yes to that amount', async () => {
    for (const amount of [9, 10]) {
      const { g, shown } = gate(10);
      assert.equal(await g.approve(amount), true);
      assert.deepEqual(shown, []);
    }
    for (const { g, shown } of [gate(10), gate(100, 10)]) {
      let answer: boolean | undefined;
      const asked = g.approve(11).then((x) => (answer = x));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(answer, undefined, 'it waits');
      assert.deepEqual(shown, [{ amount: 11, byChannel: false }]);
      g.yes(11);
      await asked;
      assert.equal(answer, true);
      assert.equal(g.asks(11), false);
      assert.equal(g.asks(12), true, 'the yes was to 11');
    }
  });
  it('a channel for a viewer who pays another way is asked about whatever it costs; leaving is no yes', async () => {
    const { g } = gate(10);
    const asked = g.approve(1, true);
    g.close();
    assert.equal(await asked, false);
    assert.equal(g.asks(1, true), true);
    g.yes(1, true);
    assert.equal(await g.approve(1, true), true);
  });
});

/** Every request, in order, as whoever is asked sees it (what is random in it left out). */
function record(t: TestContext) {
  const real = globalThis.fetch;
  const seen: { url: string; method: string; headers: string; body?: string; paid?: number }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    const ch = headers.get('x-ppk-channel');
    const tok = headers.get('x-cashu');
    seen.push({
      url: url.replace(/[0-9a-f]{64}/g, '#'), method: init?.method ?? 'GET', headers: [...headers.keys()].sort().join(), ...(typeof init?.body === 'string' && { body: init.body }),
      ...(ch && { paid: (JSON.parse(ch) as { balance: number }).balance }), ...(tok && { paid: getDecodedToken(tok, [getKeyset(tok)]).proofs.reduce((x, p) => x + p.amount.toNumber(), 0) }),
    });
    return real(input, init);
  }) as typeof fetch;
  t.after(() => void (globalThis.fetch = real));
  return seen;
}
let keyset = '';
const getKeyset = (_: string) => keyset;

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

describe('a minimum to start, bought', { skip: noMint, timeout: 100_000 }, () => {
  for (const mode of ['online', 'locked'] as const)
    it(`${mode}: whole bundles, every key once, each checked`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const w = await world(clean);
      const { s, events } = await viewer(w, { mode });
      const seen = record(t);
      for (let i = 0; i < 12; i++) await s.buyKey(i);
      const paid = seen.filter((x) => x.headers.includes('x-cashu'));
      // (A token carries the mint's fee for taking it in, as ever.)
      assert.deepEqual(paid.map((x) => x.paid), mode === 'online' ? [6, 8] : [5, 7]);
      assert.equal(s.spent, 12);
      assert.equal(w.ks.stats.keysSold, 12);
      for (const [i, k] of w.v.keys.entries()) assert.deepEqual(Buffer.from(s.keys.get(i)!), k);
      assert.equal(events.filter((e) => /already paid/.test(e)).length, 10);
    });
  it('begun in the middle: that bundle, and going back into it costs nothing more', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const { s } = await viewer(await world(clean));
    await s.buyKey(3);
    await s.buyKey(0);
    assert.equal(s.spent, 5);
  });
  it('a token below the bundle’s price buys nothing', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean);
    const purse = await wallet(20);
    const r = await fetch(w.keyUrl(0), { headers: { 'X-Cashu': (await purse.pay(4)).token } });
    assert.equal(r.status, 400);
    assert.match(await r.text(), /insufficient/);
    const to = decodePaymentRequest(r.headers.get('X-Cashu') ?? (await fetch(w.keyUrl(0))).headers.get('X-Cashu')!).nut10!.data;
    const locked = await prepayLocked(purse, { creatorPubkey: to, count: 1, price: 4, lockSeconds: 3600 });
    const l = await fetch(w.keyUrl(0), { headers: { 'X-Cashu': spendFromPurse(locked, 4)! } });
    assert.match(`${l.status} ${await l.text()}`, /^400 .*insufficient/);
    assert.equal(w.ks.stats.keysSold, 0);
  });
  it('a key server that asks for more than was signed gets nothing', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean);
    const greedy = await listen((_req, res) => res.writeHead(402, { 'X-Cashu': challenge(6) }).end());
    clean.add(greedy.close);
    const { s, purse } = await viewer({ ...w, v: { ...w.v, manifest: { ...w.v.manifest, keyServer: greedy.url } } });
    await assert.rejects(s.buyKey(0), /asked 6 sat, manifest says 5/);
    assert.equal(purse.balance, 200);
  });
  it('a wrong key in a bundle stops the viewing when it is needed', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean);
    const till = await wallet(0);
    let tokens = 0;
    const cheat = await listen(async (req, res) => {
      if (typeof req.headers['x-cashu'] !== 'string') return res.writeHead(402, { 'X-Cashu': challenge(5) }).end();
      tokens++;
      await till.receive(req.headers['x-cashu']);
      res.writeHead(200).end(Buffer.concat([w.v.keys[0]!, w.v.keys[1]!, Buffer.alloc(48)]));
    });
    clean.add(cheat.close);
    const { s } = await viewer({ ...w, v: { ...w.v, manifest: { ...w.v.manifest, keyServer: cheat.url } } });
    await s.buyKey(0);
    await s.buyKey(1);
    await assert.rejects(s.buyKey(2), /is wrong/);
    await assert.rejects(s.buyKey(5));
    assert.equal(tokens, 1, 'paid once');
    assert.equal(s.spent, 5);
  });
  it('the command-line player pays the same', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean);
    const files = await listen((req, res) => {
      const f = (req.url ?? '').slice(1);
      const seg = w.v.manifest.segments.find((x) => x.uri === f);
      res.end(w.v.blobs.get(seg ? seg.cipherSha256 : w.v.manifestSha256));
    });
    clean.add(files.close);
    for (const byChannel of [false, true]) {
      const purse = await wallet(200);
      const channels = byChannel ? { payer: await ChannelPayer.load(purse, undefined, { changeDelaySec: [0, 0] }), capacity: 16, lifetime: 3600 } : undefined;
      const r = await play({ manifestUrl: `${files.url}/manifest.json`, wallet: purse, budget: 12, channels });
      assert.deepEqual([r.played, r.spent, r.stopped], [12, 12, undefined], `by channel: ${byChannel}`);
    }
  });
});

describe('a minimum to start, by channel', { skip: noMint, timeout: 100_000 }, () => {
  it('the first payment comes with the opening and covers it; the keys are then taken from it', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean);
    const { s, channels, purse } = await viewer(w, { mode: 'channel' });
    const seen = record(t);
    await s.buyKey(0);
    const open = JSON.parse(seen.find((x) => x.url.endsWith('/channel/open'))!.body!) as { start: { content: string; index: number; payment: { balance: number } } };
    assert.deepEqual([open.start.content, open.start.index, open.start.payment.balance], [w.v.manifest.contentId, 0, 5]);
    assert.equal(s.spent, 5);
    for (let i = 1; i < 5; i++) await s.buyKey(i);
    assert.equal(s.spent, 5, 'taken from the first payment');
    await s.buyKey(5);
    assert.equal(s.spent, 6);
    assert.equal(channels.list().length, 1);
    await s.settleChannels();
    assert.equal(w.ks.stats.keysSold, 6);
    assert.match(w.log.join('\n'), /closed channel .*: 6 sat over 6 keys/);
    assert.ok(purse.balance >= 200 - 6 - 4, `the rest is back: ${purse.balance}`);
  });
  for (const how of ['honest', 'a payer that asks for all of it back', 'after a restart of the key server'] as const)
    it(`it does not come back (${how})`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const w = await world(clean, { stateFile: 'ks.db' });
      const { s, channels } = await viewer(w, { mode: 'channel' });
      await s.buyKey(0);
      if (how !== 'honest') delete (channels as unknown as { channels: { floor?: number }[] }).channels[0]!.floor;
      if (how.startsWith('after')) {
        const port = Number(new URL(w.ks.url).port);
        await w.ks.close();
        const again = await w.start(port);
        clean.add(() => again.close());
      }
      await s.settleChannels();
      assert.match(w.log.join('\n'), /closed channel .*: 5 sat over 1 keys/);
    });
  it('an opening without its payment, or with less, or not signed, is refused and holds no place', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean);
    const { s } = await viewer(w, { mode: 'channel' });
    const real = globalThis.fetch;
    t.after(() => void (globalThis.fetch = real));
    let body = '';
    globalThis.fetch = (async (u: string, init?: RequestInit) => (String(u).endsWith('/channel/open') ? ((body = String(init!.body)), new Response('{"error":"held back by the test"}', { status: 400 })) : real(u, init))) as typeof fetch;
    await assert.rejects(s.buyKey(0));
    globalThis.fetch = real;
    const open = JSON.parse(body) as { start: { payment: { channel_id: string; balance: number; signature: string } } };
    const send = async (b: object) => {
      const r = await fetch(`${w.ks.url}/channel/open`, { method: 'POST', body: JSON.stringify(b) });
      return `${r.status} ${await r.text()}`;
    };
    const place = async () => (await fetch(`${w.ks.url}/channel/${open.start.payment.channel_id}`)).status;
    const { start, ...bare } = open;
    assert.match(await send(bare), /^400 .*with its first payment/);
    assert.match(await send({ ...bare, start: { ...start, payment: { ...start.payment, balance: 4 } } }), /^400 .*must be 5 sat/);
    assert.match(await send({ ...bare, start: { ...start, payment: { ...start.payment, balance: 6 } } }), /^400 .*signature/);
    assert.match(await send({ ...bare, start: { ...start, content: 'ab'.repeat(16) } }), /^400 /);
    assert.equal(await place(), 404);
    assert.equal(w.ks.stats.channelsOpened, 0);
    assert.match(await send(open), /^200 /, 'control: with it, it opens');
    assert.match(await send(open), /^200 /, 'told twice');
    assert.equal(w.ks.stats.channelsOpened, 1);
    assert.equal(await place(), 200);
  });
  it('beside a video without a minimum, a channel opens for nothing as before, but buys no key of this one', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean, { plain: true });
    const purse = await wallet(100);
    const payer = await ChannelPayer.load(purse, undefined, { changeDelaySec: [0, 0] });
    const { res } = await payer.buy(w.ks.url, w.keyUrl(0), 1, { capacity: 16, lifetime: 3600 });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /balance must cover 5 sat/);
    assert.equal(w.ks.stats.channelsOpened, 1);
  });
  it('without a minimum nothing is new in what is sent', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean, { minBuy: 0 });
    const { s } = await viewer(w, { mode: 'channel', approveStart: async () => assert.fail('asked about nothing') });
    const seen = record(t);
    await s.buyKey(0);
    await s.buyKey(1);
    assert.deepEqual(Object.keys(JSON.parse(seen.find((x) => x.url.endsWith('/channel/open'))!.body!) as object).sort(), ['funding', 'params']);
    assert.deepEqual(seen.filter((x) => x.headers.includes('x-ppk-channel')).map((x) => x.paid), [1, 2]);
    assert.equal(s.spent, 2);
  });
  it('a long video goes on in channels that begin with a bundle: no key is paid for twice', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean, { segments: 43, minBuy: 5 });
    const { s, channels } = await viewer(w, { mode: 'channel' }, 400);
    for (let i = 0; i < 43; i++) await s.buyKey(i);
    assert.equal(s.spent, 43);
    assert.ok(channels.list().length > 1);
  });
});

describe('the viewer’s setting', { skip: noMint, timeout: 100_000 }, () => {
  for (const mode of ['online', 'channel'] as const)
    it(`${mode}: over it nothing is asked of the key server before the yes, and then the same as without a question`, async (t) => {
      const clean = new Cleanup();
      t.after(clean.run);
      const w = await world(clean);
      const seen = record(t);
      const sent: string[][] = [];
      for (const auto of [10, 5, 4, 0]) {
        const g = new StartGate(() => ({ auto, budget: 100 }), () => undefined);
        const { s, purse } = await viewer(w, { mode, approveStart: (n, c) => g.approve(n, c) });
        seen.length = 0;
        const key = s.buyKey(0);
        if (auto < 5) {
          await new Promise((r) => setTimeout(r, 300));
          assert.ok(!seen.some((x) => x.url.startsWith(w.ks.url)), 'asked before the yes');
          assert.equal(purse.balance, 200);
          g.yes(5);
        }
        await key;
        const strip = (b: string) => b.replace(/"[0-9a-f]{32,}"/g, '"#"').replace(/\d{10}/g, '0');
        sent.push(seen.filter((x) => x.url.startsWith(w.ks.url)).map((x) => `${x.method} ${x.url} ${x.headers} ${x.paid ?? ''} ${x.body ? Object.keys(JSON.parse(strip(x.body)) as object).join() : ''}`));
      }
      for (const x of sent) assert.deepEqual(x, sent[0]);
    });
  it('a yes to more than the budget raises it for this viewing, by no more than that', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const w = await world(clean);
    const { s } = await viewer(w, { budget: 3, approveStart: async () => true });
    for (let i = 0; i < 5; i++) await s.buyKey(i);
    await assert.rejects(s.buyKey(5), /budget of 5 sat reached/);
  });
});

it('a stream with a minimum: by channel only, and never switched without a yes', { skip: noMint, timeout: 100_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const w = await world(clean);
  const root = await dirFor(clean);
  const ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
  clean.add(() => ks.close());
  const files = await startSeeder({ roots: { '/content': join(root, 'public') } });
  clean.add(() => files.close());
  const creator = generateCreatorKeys();
  const live = await startLive({ generateSeconds: 4, segmentSeconds: 1, title: 'on air', pricePerSegment: 2, minBuy: 5, unit: 'sat', keyServer: ks.url, mints: [MINT], creator, outDir: root });
  await live.done;
  const win = (await (await fetch(`${ks.url}/live/${live.streamId}?from=0`)).json()) as LiveWindow;
  const start = verifyLiveStart(win.start, creator.publicKey);
  assert.ok(start.ok && start.value.minBuy === 5);
  const watch = async (o: Partial<SessionOptions>) => {
    const x = await viewer(w, { live: true, sources: (i) => [`${files.url}/content/${live.streamId}/seg${String(i).padStart(5, '0')}.ts`], ...o });
    const s = new KeySession(liveManifest(start.value), `${files.url}/m.json`, x.purse, x.s.opts);
    for (const e of win.entries as Signed<LiveEntry>[]) s.extend(liveSegment(e.body, start.value));
    return { ...x, s };
  };
  const token = await (await wallet(20)).pay(6);
  const refused = await fetch(`${ks.url}/content/${live.streamId}/key/0`, { headers: { 'X-Cashu': token.token } });
  assert.match(`${refused.status} ${await refused.text()}`, /^400 .*channel only/);
  const no = await watch({});
  await assert.rejects(no.s.buyKey(0), /by payment channel only/);
  assert.equal(no.purse.balance, 200);
  const asked: unknown[] = [];
  const yes = await watch({ approveStart: async (...x) => (asked.push(x), true) });
  await yes.s.buyKey(0);
  await yes.s.buyKey(1);
  assert.deepEqual(asked, [[6, true]]);
  assert.equal(yes.s.spent, 6);
  await yes.s.buyKey(3);
  assert.equal(yes.s.spent, 6);
});

it('a site that pays for its viewers counts the minimum, and stays within its limits', { skip: noMint, timeout: 100_000 }, async (t) => {
  const clean = new Cleanup();
  t.after(clean.run);
  const w = await world(clean);
  const root = await dirFor(clean);
  const port = async () => {
    const s = await listen(() => undefined);
    s.close();
    return Number(new URL(s.url).port);
  };
  for (const [maxPerView, statuses, spent] of [[4, [402], 0], [6, [200, 200, 200, 200, 200, 200, 402], 6]] as const) {
    const site = await startSite({
      dir: join(root, `site${maxPerView}`), appDir: root, port: await port(), relayPort: await port(), mirrors: [], mint: MINT, claimEveryMs: 1e9,
      initialPolicy: { ...SITES.find((s) => s.id === 'gamehub')!.policy(() => ''), sponsor: { enabled: true, maxPerView, dailyBudget: 10 } },
    });
    clean.add(() => site.close());
    const pool = new RelayPool([site.relayUrl!]);
    clean.add(() => pool.close());
    const ev = sign(videoEvent({
      contentId: w.v.manifest.contentId, title: 'Speedrun', summary: '', hashtags: ['gaming'], duration: 60, manifestSha256: w.v.manifestSha256, manifestUrls: [`${w.mirror.url}/${w.v.manifestSha256}.json`],
      thumbnailUrls: [], dim: '2x2', price: { amount: 1, unit: 'sat', perSeconds: 2 }, keyServer: w.ks.url, mint: MINT,
    }), newSk());
    assert.ok([...(await pool.publish(ev)).values()].every((x) => x.ok));
    const counted = async () => ((await (await fetch(`${site.url}/api/stats`)).json()) as { sponsoredSpent: number }).sponsoredSpent;
    const got: number[] = [];
    for (let i = 0; i < statuses.length; i++) {
      const r = await fetch(`${site.url}/api/sponsor`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: `${ev.kind}:${ev.pubkey}:${w.v.manifest.contentId}`, index: i }) });
      got.push(r.status);
      await r.text();
      if (i === 0) assert.equal(await counted(), Math.min(spent, 5), 'all of the minimum, at the first key');
    }
    assert.deepEqual(got, statuses);
    assert.equal(await counted(), spent);
  }
});
