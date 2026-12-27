/**
 * Token-paid seeders (docs/SEEDING.md, "Paying a seeder per segment with
 * tokens"): a paid seeder (src/tube/seeder.ts) also takes a fresh ecash token
 * per segment, NUT-24 style, redeemed at the mint before it serves; and a
 * viewer in the default mode (`online`, a fresh token per key) whose free
 * mirrors are busy buys the segment from it that way, through the same
 * session code as the app (KeySession), without ever opening a channel.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { PaymentRequest, decodePaymentRequest, getDecodedToken, getEncodedToken, type Proof } from '@cashu/cashu-ts';
import { bytesToHex, sha256Hex } from '../src/lib/iso.ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder as startFiles } from '../src/lib/seeder.ts';
import { ViewerWallet, type ProofStore } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { proofY } from '../src/lib/spilman/index.ts';
import { KeySession, type SessionEvent } from '../src/web/session.ts';
import { GiveAway, directPrepare } from '../src/web/give-away.ts';
import { KIND, RelayPool, parseSeedOffer, wantEvent, type SeedOffer } from '../src/tube/nostr.ts';
import { startRelay } from '../src/tube/relay.ts';
import { startSeeder } from '../src/tube/seeder.ts';
import { gatewayPins } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH, installOhttp } from '../src/lib/ohttp.ts';
import { createServer } from 'node:http';
import { blobHost, busyMirror } from './lib/blobs.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
/** Another mint (fee-free): a token from it is from the wrong mint. */
const OTHER_MINT = process.env.PPK_MINT_NOFEE ?? 'http://127.0.0.1:3339';
const up = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);
const otherUp = await fetch(`${OTHER_MINT}/v1/info`).then((r) => r.ok, () => false);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(100);
  }
}
const keysetsOf = (mint: string) => fetch(`${mint}/v1/keysets`).then(async (r) => ((await r.json()) as { keysets: { id: string }[] }).keysets.map((k) => k.id), () => [] as string[]);
const keysets = [...(await keysetsOf(MINT)), ...(await keysetsOf(OTHER_MINT))];
const proofsOf = (token: string) => getDecodedToken(token, keysets).proofs as Proof[];

describe('token-paid seeders (needs the test mint)', { skip: !up && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startFiles>>;
  let blobs: Awaited<ReturnType<typeof blobHost>>;
  let seeder: Awaited<ReturnType<typeof startSeeder>>;
  /** A seeder with an upload capacity of one segment a second (busy past it). */
  let small: Awaited<ReturnType<typeof startSeeder>>;
  let video: PackageResult;
  let manifestUrl: string;
  let mintFee: (proofs: Proof[]) => number;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-tseed-'));
    // As the demo's key servers: channels offered, so the app's channel payer is there in every mode.
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startFiles({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 12, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'tseed' });
    manifestUrl = `${files.url}/content/${video.contentId}/manifest.json`;
    blobs = await blobHost([video]);
    const common = { mintUrl: MINT, price: 1, relays: new RelayPool([]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000 };
    // (It serves its OHTTP gateway, as every seeder does by default: the last test buys through it.)
    seeder = await startSeeder({ ...common, name: 'Seeder', dir: join(root, 'seeder'), nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk });
    small = await startSeeder({ ...common, name: 'Small', dir: join(root, 'small'), nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, perSecond: 1, ohttp: false });
    for (const s of [seeder, small]) await s.seed(blobs.manifestSha(video), [blobs.url]);
    await until(() => seeder.stats.fetched === 1 && small.stats.fetched === 1);
    const w = await ViewerWallet.open(MINT);
    mintFee = (proofs) => w.wallet.getFeesForProofs(proofs).toNumber();
  });
  after(async () => {
    await seeder?.close();
    await small?.close();
    await blobs?.close();
    await files?.close();
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  const segUrl = (i: number, at = seeder.url) => `${at}/${video.signed.manifest.segments[i]!.cipherSha256}`;
  const pay = (url: string, token: string) => fetch(url, { headers: { 'X-Cashu': token } });
  const unspent = async (w: ViewerWallet, token: string) => (await w.wallet.checkProofsStates(proofsOf(token))).every((s) => s.state === 'UNSPENT');

  it('an online viewing whose free mirrors are busy finishes, paid by a fresh token per segment, and opens no channel', { timeout: 120_000 }, async () => {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(60);
    const payer = await ChannelPayer.load(wallet);
    const m = video.signed.manifest;
    const events: SessionEvent[] = [];
    const soldBefore = seeder.stats.segmentsSold;
    const earnedBefore = seeder.stats.earned;
    const balance = wallet.balance;
    // As app.ts builds every session: the channel payer is there in every mode; seeders as offered.
    const s = new KeySession(m, manifestUrl, wallet, {
      budget: 100, mode: 'online', channels: payer, seedPayer: payer, seedTokens: true, onEvent: (e) => events.push(e),
      sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`],
      seeders: () => [{ url: seeder.url, price: 1 }],
    });
    const give = new GiveAway(s, directPrepare);
    await give.arm();
    for (let i = 0; i < m.segments.length; i++) await s.buyKey(i);
    const given = give.fire();
    s.pageGone();
    const n = m.segments.length;
    assert.equal(s.keys.size, n, 'every key bought and checked');
    assert.equal(s.bandwidth, n, 'paid the seeder its price for every segment');
    assert.deepEqual({ opened: payer.list().length, given }, { opened: 0, given: 0 }, 'no payment channel opened, none given away');
    assert.equal(seeder.stats.channelsOpened, 0, 'the seeder saw no channel');
    assert.equal(seeder.stats.segmentsSold - soldBefore, n, "the seeder's own count agrees");
    assert.equal(seeder.stats.earned - earnedBefore, n, 'and it earned its price for each, after its redemption fee');
    const paidEvents = events.filter((e) => e.type === 'mirror' && e.ok && e.paid);
    assert.equal(paidEvents.length, n);
    assert.ok(paidEvents.every((e) => e.type === 'mirror' && e.how === 'token'), 'each bought with a token');
    const cost = balance - wallet.balance;
    assert.ok(cost <= 6 * n, `fees bounded: ${cost} sat for ${n} keys and ${n} segments`);
  });

  it('in channel mode, a seeder that has no channel for now is paid with tokens if the viewer allows those, and with nothing if not', { timeout: 120_000 }, async (t) => {
    const m = video.signed.manifest;
    // The seeder, but for the longest channel it takes: none (what a full one says).
    const front = createServer((req, res) => {
      void (async () => {
        const r = await fetch(seeder.url + req.url, { headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => k.startsWith('x-'))) as Record<string, string> });
        const body = req.url!.startsWith('/channel/info') ? Buffer.from(JSON.stringify({ ...((await r.json()) as object), max_lifetime: 0, long_lifetimes: undefined })) : Buffer.from(await r.arrayBuffer());
        res.writeHead(r.status, Object.fromEntries([...r.headers].filter(([k]) => k.startsWith('x-')))).end(body);
      })().catch(() => res.destroy());
    });
    await new Promise<void>((done) => front.listen(0, '127.0.0.1', done));
    t.after(() => front.close());
    const url = `http://127.0.0.1:${(front.address() as { port: number }).port}`;
    for (const seedTokens of [true, false]) {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(300);
      const payer = await ChannelPayer.load(wallet);
      const events: SessionEvent[] = [];
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'channel', channels: payer, seedPayer: payer, seedTokens, patienceMs: 3000, onEvent: (e) => events.push(e),
        sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`],
        seeders: () => [{ url, price: 1 }],
      });
      if (seedTokens) for (let i = 0; i < m.segments.length; i++) await s.buyKey(i);
      else await assert.rejects(s.buyKey(0));
      const paid = events.filter((e) => e.type === 'mirror' && e.ok && e.paid);
      assert.equal(paid.length, seedTokens ? m.segments.length : 0);
      assert.ok(paid.every((e) => e.type === 'mirror' && e.how === 'token'));
    }
  });

  it('what a segment bought from a seeder with a token costs the viewer, against one from a free mirror (mint fees: 1 sat per redemption on this mint)', { timeout: 120_000 }, async () => {
    const m = video.signed.manifest;
    const n = m.segments.length;
    const viewing = async (seeded: boolean) => {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(60);
      const before = wallet.balance;
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', seedTokens: true, onEvent: () => undefined,
        ...(seeded && { sources: (i: number) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`], seeders: () => [{ url: seeder.url, price: 1 }] }),
      });
      for (let i = 0; i < n; i++) await s.buyKey(i);
      return before - wallet.balance;
    };
    const runs = 4;
    let free = 0;
    let seeded = 0;
    for (let r = 0; r < runs; r++) {
      free += await viewing(false);
      seeded += await viewing(true);
    }
    const perKey = free / (runs * n);
    const perSegment = (seeded - free) / (runs * n);
    console.log(`    online, ${runs} viewings of ${n} segments each way: a key costs ${perKey.toFixed(2)} sat (1 sat and fees); a segment from the seeder adds ${perSegment.toFixed(2)} sat (1 sat and fees); free mirrors add nothing`);
    assert.ok(perSegment >= 2 && perSegment <= 3, `a 1-sat seeder segment costs 2 to 3 sat with the mint's fees (${perSegment.toFixed(2)})`);
  });

  it("the seeder's 402 asks for a token at its price and mint; it refuses a wrong mint, a wrong unit, an underpayment, a double spend and a replay", { timeout: 60_000 }, async () => {
    const w = await ViewerWallet.open(MINT);
    await w.topUp(40);
    const url = segUrl(0);
    // The challenge: a NUT-18 request for the price, at its mint, in its unit (as the key server's in online mode).
    const probe = await fetch(url);
    assert.equal(probe.status, 402);
    const pr = decodePaymentRequest(probe.headers.get('X-Cashu') ?? '');
    assert.deepEqual({ amount: pr.amount?.toNumber(), unit: pr.unit, mints: pr.mints }, { amount: 1, unit: 'sat', mints: [MINT] });
    assert.equal(probe.headers.get('X-PPK-Channels'), '/channel/info', 'channels still offered');
    const sold = seeder.stats.segmentsSold;

    // A wrong unit (the same proofs, labelled msat): refused before the mint is asked.
    const good = (await w.pay(1)).token;
    const relabelled = getEncodedToken({ mint: MINT, unit: 'msat', proofs: proofsOf(good) });
    const r1 = await pay(url, relabelled);
    assert.equal(r1.status, 400, await r1.text());
    assert.ok(await unspent(w, good), 'not redeemed');

    // Underpaid: a 1-sat token for a 1-sat segment leaves the seeder nothing after the mint's fee.
    const one = await w.withdraw(1);
    assert.equal(mintFee(proofsOf(one)), 1);
    const r2 = await pay(url, one);
    assert.equal(r2.status, 400);
    assert.match(await r2.text(), /insufficient/);
    assert.ok(await unspent(w, one), 'not redeemed');

    // Malformed.
    const r3 = await pay(url, 'cashuBnotatoken');
    assert.equal(r3.status, 400);

    // A wrong mint.
    if (otherUp) {
      const o = await ViewerWallet.open(OTHER_MINT);
      await o.topUp(4);
      const foreign = (await o.pay(2)).token;
      const r4 = await pay(url, foreign);
      assert.equal(r4.status, 400);
      assert.match(await r4.text(), /mint/);
      assert.ok(await unspent(o, foreign), 'not redeemed');
    }

    // A double spend: the same token in two requests at once. The mint lets one redemption through.
    const both = await Promise.all([pay(url, good), pay(segUrl(1), good)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 400], `statuses: ${both.map((r) => r.status)}`);
    for (const r of both) await r.arrayBuffer();
    // A replay of a token already redeemed.
    const r5 = await pay(segUrl(2), good);
    assert.equal(r5.status, 400);
    assert.match(await r5.text(), /rejected/);
    assert.equal(seeder.stats.segmentsSold - sold, 1, 'one sale in all');
  });

  it('busy, or a segment it does not hold: refused before the token is redeemed, so the viewer can take it back', { timeout: 60_000 }, async () => {
    const w = await ViewerWallet.open(MINT);
    await w.topUp(30);
    const tokens = await Promise.all([1, 2, 3].map(async () => (await w.pay(1)).token));
    // Not held: 404, token untouched.
    const missing = await pay(`${seeder.url}/${'ab'.repeat(32)}`, tokens[0]!);
    assert.equal(missing.status, 404);
    assert.ok(await unspent(w, tokens[0]!), 'not redeemed');
    // One segment a second: the second and third paid request in the same second are turned away before payment.
    await sleep(1000 - (Date.now() % 1000) + 20);
    const rs = await Promise.all(tokens.map((t, i) => pay(segUrl(i, small.url), t)));
    const statuses = rs.map((r) => r.status);
    for (const r of rs) await r.arrayBuffer();
    assert.ok(statuses.filter((s) => s === 503).length >= 1, `busy past capacity: ${statuses}`);
    for (const [i, st] of statuses.entries()) if (st === 503) assert.ok(await unspent(w, tokens[i]!), `the token of a request turned away busy is not redeemed (${i})`);
    // The free check says busy too, while it is: no token need be made for a seeder that would turn it away.
    const probe = await fetch(segUrl(0, small.url));
    void probe.body?.cancel();
    assert.ok([402, 503].includes(probe.status));
  });

  it('the seeder keeps nothing of a token: no secret, Y or signature of one it redeemed is on its disk', { timeout: 60_000 }, async () => {
    const w = await ViewerWallet.open(MINT);
    await w.topUp(20);
    const { token } = await w.pay(1);
    const r = await pay(segUrl(2), token);
    assert.equal(r.status, 200);
    await r.arrayBuffer();
    await sleep(200);
    const marks = proofsOf(token).flatMap((p) => [p.secret, proofY(p.secret), p.C]);
    const found: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else {
          const text = (await readFile(p)).toString('latin1');
          for (const mark of marks) if (text.includes(mark)) found.push(`${e.name}: ${mark.slice(0, 12)}…`);
        }
      }
    };
    await walk(join(root, 'seeder'));
    assert.deepEqual(found, []);
  });

  it('a seeder that takes only channels (an older one) gets nothing from an online viewer: no channel, no token, and the segment waits', { timeout: 60_000 }, async () => {
    const m = video.signed.manifest;
    // Its 402 offers a channel and no token, as seeders did before.
    const old = createServer((_req, res) => void res.writeHead(402, { 'X-PPK-Channels': '/channel/info', 'X-PPK-Price': '1 sat' }).end('payment required: 1 sat per segment, by payment channel'));
    await new Promise<void>((r) => old.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(old.address() as { port: number }).port}`;
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(20);
      const payer = await ChannelPayer.load(wallet);
      const balance = wallet.balance;
      const events: SessionEvent[] = [];
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', channels: payer, seedPayer: payer, seedTokens: true, onEvent: (e) => events.push(e), patienceMs: 0,
        sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`], seeders: () => [{ url, price: 1 }],
      });
      await assert.rejects(s.buyKey(0), /no mirror could serve segment 0/);
      assert.equal(payer.list().length, 0, 'no channel');
      assert.equal(wallet.balance, balance, 'nothing spent: no token made');
      assert.ok(events.some((e) => e.type === 'mirror' && /takes only payment channels/.test(e.detail ?? '')));
    } finally {
      await new Promise<void>((r) => old.close(() => r()));
    }
  });

  it('through the OHTTP relay, as the app sends it: the token and the bytes go through the seeder\'s own gateway', { timeout: 60_000 }, async () => {
    const m = video.signed.manifest;
    let relayed = 0;
    const relay = await startOhttpRelay({ inspect: (e) => void (e.gateway.startsWith(seeder.url) && relayed++) });
    // From here this process routes the seeder's requests through the relay, with the gateway key its offer would pin
    // (read from its key file); the key server, the mint and the free host directly (they are not under test here).
    const inst = installOhttp({ relay: relay.url, mode: 'require', keys: { [`${seeder.url}${GATEWAY_PATH}`]: await gatewayPins(join(root, 'seeder', 'ohttp-gateway.key')) }, direct: [ks.url, MINT, files.url, 'http://127.0.0.1:1'], check: 'off' });
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(30);
      const sold = seeder.stats.tokenPayments;
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', seedTokens: true, onEvent: () => undefined,
        sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`], seeders: () => [{ url: seeder.url, price: 1 }],
      });
      for (let i = 0; i < m.segments.length; i++) await s.buyKey(i);
      assert.equal(s.bandwidth, m.segments.length);
      assert.equal(seeder.stats.tokenPayments - sold, m.segments.length, 'sold for tokens');
      assert.equal(relayed, 2 * m.segments.length, 'every request to the seeder (the free check and the paid request) went through the relay');
    } finally {
      inst.uninstall();
      await relay.close();
    }
  });

  it('a seeder that turns the paid request away takes nothing (the token comes back); one that keeps the token and serves nothing costs its price; either way the next seeder serves', { timeout: 60_000 }, async () => {
    const m = video.signed.manifest;
    const thief = await ViewerWallet.open(MINT);
    // Its free check asks for a token like any seeder's; the paid request is then turned away (busy) or kept (redeemed, then a 500).
    const make = (keep: boolean) =>
      createServer((req, res) => {
        const token = req.headers['x-cashu'];
        if (typeof token !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [MINT], undefined, true).toEncodedCreqA() }).end('payment required');
        if (!keep) return void res.writeHead(503, { 'X-Reason': 'busy' }).end('busy');
        void thief.receive(token).then(() => res.writeHead(500).end('oops'), () => res.writeHead(400).end('no'));
      });
    for (const keep of [false, true]) {
      const bad = make(keep);
      await new Promise<void>((r) => bad.listen(0, '127.0.0.1', r));
      const badUrl = `http://127.0.0.1:${(bad.address() as { port: number }).port}`;
      try {
        const wallet = await ViewerWallet.open(MINT);
        await wallet.topUp(30);
        const events: SessionEvent[] = [];
        const s = new KeySession(m, manifestUrl, wallet, {
          budget: 100, mode: 'online', seedTokens: true, onEvent: (e) => events.push(e),
          sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`], seeders: () => [{ url: badUrl, price: 1 }, { url: seeder.url, price: 1 }],
        });
        await s.buyKey(0);
        const told = events.filter((e) => e.type === 'mirror' && e.url.startsWith(badUrl)).map((e) => (e.type === 'mirror' ? e.detail : '')).join('; ');
        // `spent`: the key at its price, and everything the seeders cost, mint fees included (review-dec 15);
        // what else left the wallet is the key's token (1 sat, the fee it carries, perhaps a swap).
        assert.equal(s.spent, 1 + s.bandwidth + s.seedFees, 'spent: the key, and the seeders with their fees');
        const keyCost = s.cost - s.bandwidth - s.seedFees;
        assert.ok(keyCost >= 2 && keyCost <= 3, `the rest of what left the wallet is the key's token: ${keyCost} sat`);
        assert.ok(s.seedFees >= 2, `mint fees for the seeders counted: ${s.seedFees} sat`);
        if (keep) {
          assert.match(told, /kept the token \(lost 1 sat\); not paying it again in this viewing/);
          assert.equal(s.bandwidth, 2, 'the kept token counts as paid (to the seeder that kept it), then the next seeder');
        } else {
          assert.match(told, /503 busy; token taken back \(\d sat in mint fees\); not sending it another for this segment/);
          assert.equal(s.bandwidth, 1, 'nothing paid to the seeder that turned it away');
        }
      } finally {
        await new Promise<void>((r) => bad.close(() => r()));
      }
    }
  });

  it('end to end, as the app: busy free mirrors, a "wanted" note brings a seeder in, and an online viewer finishes on segments bought from it with tokens; the seeder\'s count and the viewer\'s ledger agree', { timeout: 120_000 }, async () => {
    const m = video.signed.manifest;
    const relay = await startRelay({ name: 'R' });
    const pool = new RelayPool([relay.url]);
    const busy = await busyMirror();
    // A seeder that copies what is wanted (one note with 8 bits of work is enough here), from the free source the note names.
    const s1 = await startSeeder({
      name: 'On demand', dir: join(root, 'demand'), nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, mintUrl: MINT, price: 1,
      relays: new RelayPool([relay.url]), wantThreshold: 1, wantPow: 8, idleSec: 3600, checkMs: 3_600_000, ohttp: false,
    });
    const offers = new Map<string, SeedOffer>();
    const stop = pool.subscribe([{ kinds: [KIND.seedOffer], '#d': [blobs.manifestSha(video)] }], (ev) => {
      const o = parseSeedOffer(ev);
      if (o && o.mint === MINT && o.unit === 'sat') offers.set(o.seller, o);
    });
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(40);
      const payer = await ChannelPayer.load(wallet);
      let noted = 0;
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', channels: payer, seedPayer: payer, seedTokens: true,
        // As the app: every free mirror busy; on "busy", an anonymous wanted note (here naming the replication source).
        onEvent: (e) => {
          if (e.type === 'busy' && !noted++) void pool.publish(wantEvent(blobs.manifestSha(video), [blobs.url], bytesToHex(generateSecretKey()), 8));
        },
        sources: (i) => [`${busy.url}/${m.segments[i]!.cipherSha256}`],
        seeders: () => [...offers.values()].filter((o) => o.expires > Date.now() / 1000).map((o) => ({ url: o.url, price: o.price })),
      });
      for (let i = 0; i < m.segments.length; i++) await s.buyKey(i);
      assert.equal(noted > 0, true, 'a wanted note was posted');
      assert.equal(s.keys.size, m.segments.length, 'finished');
      assert.equal(s.bandwidth, m.segments.length, 'every segment bought from the seeder, 1 sat each');
      assert.deepEqual({ sold: s1.stats.segmentsSold, tokens: s1.stats.tokenPayments, channels: s1.stats.channelsOpened }, { sold: m.segments.length, tokens: m.segments.length, channels: 0 }, "the seeder's own count agrees: all for tokens, no channel");
      assert.equal(payer.list().length, 0, 'the viewer opened no channel');
    } finally {
      stop();
      await s1.close();
      await busy.close();
      pool.close();
      await relay.close();
    }
  });

  /** A seeder whose 402 asks for a token like any other, and which then keeps it and answers 503, or takes it and serves wrong bytes. */
  async function cheat(how: 'keep' | 'garbage') {
    const thief = await ViewerWallet.open(MINT);
    const seen = { paid: 0, redeemed: 0 };
    const server = createServer((req, res) => {
      const token = req.headers['x-cashu'];
      if (typeof token !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [MINT], undefined, true).toEncodedCreqA() }).end('payment required');
      seen.paid++;
      void thief.receive(token).then(
        () => (seen.redeemed++, how === 'keep' ? res.writeHead(503, { 'X-Reason': 'busy' }).end('busy') : res.writeHead(200).end(Buffer.alloc(1000, 7))),
        () => res.writeHead(400).end('no'),
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  it('a seeder is paid by token at most once per viewing for nothing: two segments asked for at once wait for the first outcome; one that served wrong bytes is not paid again', { timeout: 60_000 }, async () => {
    const m = video.signed.manifest;
    for (const how of ['keep', 'garbage'] as const) {
      const bad = await cheat(how);
      try {
        const wallet = await ViewerWallet.open(MINT);
        await wallet.topUp(30);
        const s = new KeySession(m, manifestUrl, wallet, {
          budget: 100, mode: 'online', seedTokens: true, patienceMs: 0, onEvent: () => undefined,
          sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`], seeders: () => [{ url: bad.url, price: 1 }],
        });
        // As a player prefetching: three segments at once, then each again.
        await Promise.allSettled([0, 1, 2].map((i) => s.fetchCipher(i)));
        await Promise.allSettled([0, 1, 2].map((i) => s.fetchCipher(i)));
        assert.equal(bad.seen.redeemed, 1, `${how}: paid once, for nothing (${bad.seen.redeemed} tokens redeemed)`);
        assert.equal(s.bandwidth, 1);
      } finally {
        await bad.close();
      }
    }
  });

  it('at most two seeders may cost a viewing money for nothing (as channel mode opens at most two seeder channels): a third is not paid', { timeout: 60_000 }, async () => {
    const m = video.signed.manifest;
    const bad = [await cheat('keep'), await cheat('keep'), await cheat('keep')];
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(30);
      const sold = seeder.stats.tokenPayments;
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 0, onEvent: () => undefined,
        sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`], seeders: () => [...bad.map((b) => ({ url: b.url, price: 1 })), { url: seeder.url, price: 1 }],
      });
      await assert.rejects(s.fetchCipher(0), /two seeders took money for nothing in this viewing/);
      await assert.rejects(s.fetchCipher(1), /two seeders took money for nothing in this viewing/);
      assert.deepEqual(bad.map((b) => b.seen.redeemed), [1, 1, 0], 'two paid once each, the third not at all');
      assert.equal(seeder.stats.tokenPayments - sold, 0, 'nor any seeder after them, in this viewing');
      assert.equal(s.bandwidth, 2);
    } finally {
      for (const b of bad) await b.close();
    }
  });

  it("a seeder whose swap answer is lost on the way (a mint without NUT-19 retries) finds the mint took the token in, and serves: the viewer, who can no longer take it back, is not left paying for nothing", { timeout: 120_000 }, async () => {
    // The mint, through a proxy that hides its NUT-19 (so cashu-ts does not retry) and can lose the answer to the next swap after the mint did it.
    let loseNext = false;
    const proxy = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks);
        const r = await fetch(`${MINT}${req.url}`, { method: req.method, headers: { 'Content-Type': 'application/json' }, body }).catch(() => undefined);
        if (!r) return void res.writeHead(502).end();
        let out = Buffer.from(await r.arrayBuffer());
        if (req.url === '/v1/info') {
          const info = JSON.parse(out.toString());
          delete info.nuts['19'];
          out = Buffer.from(JSON.stringify(info));
        }
        if (loseNext && req.url === '/v1/swap') {
          loseNext = false;
          return void req.socket.destroy();
        }
        res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(out);
      });
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const mint = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const s3 = await startSeeder({ name: 'Lossy', dir: join(root, 'lossy'), nostrSk: bytesToHex(generateSecretKey()), channelSk: newSecpKey().sk, mintUrl: mint, price: 1, relays: new RelayPool([]), seedOnDemand: false, idleSec: 3600, checkMs: 3_600_000, ohttp: false });
    try {
      await s3.seed(blobs.manifestSha(video), [blobs.url]);
      await until(() => s3.stats.fetched === 1);
      const wallet = await ViewerWallet.open(mint);
      await wallet.topUp(10);
      const { token } = await wallet.pay(1);
      loseNext = true;
      const r = await pay(segUrl(0, s3.url), token);
      const body = Buffer.from(await r.arrayBuffer());
      assert.equal(loseNext, false, 'the answer to the seeder\'s swap was lost');
      assert.equal(r.status, 200, `served: ${r.status} ${r.status === 200 ? '' : body.toString()}`);
      assert.equal(sha256Hex(body), video.signed.manifest.segments[0]!.cipherSha256);
      assert.equal(s3.stats.tokenPayments, 1);
      assert.equal(s3.stats.earned, 1, 'and it holds what the mint gave for it');
    } finally {
      await s3.close();
      await new Promise<void>((r) => proxy.close(() => r()));
    }
  });

  /** A wallet store with entries, as the app's (localStorage): an operation the mint could not settle is held aside in it. */
  const entriesStore = (): ProofStore => {
    const items = new Map<string, string>();
    let single: string | null = null;
    return {
      load: async () => single,
      save: async (d) => void (single = d || null),
      entries: { all: () => new Map(items), get: (id) => items.get(id) ?? null, set: (id, d) => void items.set(id, d), remove: (id) => void items.delete(id) },
    };
  };

  it("a token the viewer cannot take back because the mint does not answer is tried again, and the seeder that turned it away is not blamed for it", { timeout: 60_000 }, async () => {
    const m = video.signed.manifest;
    // The mint through a proxy (no NUT-19, so no retry) that can stop answering everything sent to it.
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
    // A seeder that asks for a token and turns the paid request away (503) without redeeming it, just as the mint goes quiet.
    const seederSrv = createServer((req, res) => {
      if (typeof req.headers['x-cashu'] !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [mint], undefined, true).toEncodedCreqA() }).end('payment required');
      down = true;
      res.writeHead(503, { 'X-Reason': 'busy' }).end('busy');
    });
    await new Promise<void>((r) => seederSrv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(seederSrv.address() as { port: number }).port}`;
    try {
      const wallet = await ViewerWallet.open(mint, { store: entriesStore() });
      await wallet.topUp(20);
      const before = wallet.balance;
      const events: SessionEvent[] = [];
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 0, onEvent: (e) => events.push(e),
        sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`], seeders: () => [{ url, price: 1 }],
      });
      await assert.rejects(s.fetchCipher(0));
      const told = events.filter((e) => e.type === 'mirror' && e.url.startsWith(url)).map((e) => (e.type === 'mirror' ? e.detail : '')).join('; ');
      assert.match(told, /503 busy; the token could not be taken back yet \(the mint did not answer\): trying again/);
      assert.doesNotMatch(told, /not paying it again/, 'not blamed on the seeder');
      assert.equal(s.spent, before - wallet.balance, 'counted in the budget meanwhile, as what left the wallet');
      down = false;
      await until(() => events.some((e) => e.type === 'mirror' && /token taken back after all/.test(e.detail ?? '')), 15_000);
      assert.equal(s.bandwidth, 0, 'nothing paid to the seeder in the end');
      assert.equal(s.spent, before - wallet.balance, 'only the fees of making and taking it back');
      assert.ok(s.spent <= 3, `${s.spent} sat`);
    } finally {
      down = false;
      await new Promise<void>((r) => seederSrv.close(() => r()));
      await new Promise<void>((r) => proxy.close(() => r()));
    }
  });

  it('a seeder that never answers the paid request holds the segment for its time limit (15 s, plus the segment at 1 Mbit/s: 35 s here), not undici\'s 300 s; its token comes back', { timeout: 90_000 }, async () => {
    const m = video.signed.manifest;
    const silent = createServer((req, res) => {
      if (typeof req.headers['x-cashu'] !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [MINT], undefined, true).toEncodedCreqA() }).end('payment required');
      // ...and never a word for the paid request.
    });
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(silent.address() as { port: number }).port}`;
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(20);
      const events: SessionEvent[] = [];
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 0, onEvent: (e) => events.push(e),
        sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`], seeders: () => [{ url, price: 1 }],
      });
      const t0 = Date.now();
      await assert.rejects(s.fetchCipher(0));
      const took = Date.now() - t0;
      assert.ok(took >= 34_000 && took < 50_000, `gave up after ${took} ms`);
      const told = events.filter((e) => e.type === 'mirror' && e.url.startsWith(url)).map((e) => (e.type === 'mirror' ? e.detail : '')).join('; ');
      assert.match(told, /no answer \(no answer in 35 s\); token taken back/);
      assert.doesNotMatch(told, /not paying it again/, 'not blamed: it took nothing');
      assert.equal(s.bandwidth, 0, 'nothing paid to it');
    } finally {
      silent.closeAllConnections();
      await new Promise<void>((r) => silent.close(() => r()));
    }
  });

  it('a take-back the mint holds without an answer holds the viewing no longer than 30 s: the token is held for later and taken back once the mint answers', { timeout: 120_000 }, async () => {
    const m = video.signed.manifest;
    // The mint through a proxy that, once `hold` is set, keeps each swap unanswered (and unforwarded) until released.
    let hold = false;
    const held: (() => void)[] = [];
    const proxy = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        if (hold && req.url === '/v1/swap') await new Promise<void>((r) => held.push(r));
        const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks);
        const r = await fetch(`${MINT}${req.url}`, { method: req.method, headers: { 'Content-Type': 'application/json' }, body }).catch(() => undefined);
        if (!r) return void res.writeHead(502).end();
        res.writeHead(r.status, { 'Content-Type': 'application/json' }).end(Buffer.from(await r.arrayBuffer()));
      });
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const mint = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const release = () => (hold = false, held.splice(0).forEach((r) => r()));
    // A seeder that turns the paid request away without redeeming it, as the mint stops answering swaps.
    const seederSrv = createServer((req, res) => {
      if (typeof req.headers['x-cashu'] !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [mint], undefined, true).toEncodedCreqA() }).end('payment required');
      hold = true;
      res.writeHead(503, { 'X-Reason': 'busy' }).end('busy');
    });
    await new Promise<void>((r) => seederSrv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(seederSrv.address() as { port: number }).port}`;
    try {
      const wallet = await ViewerWallet.open(mint);
      await wallet.topUp(20);
      const before = wallet.balance;
      const events: SessionEvent[] = [];
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 0, onEvent: (e) => events.push(e),
        sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`], seeders: () => [{ url, price: 1 }],
      });
      const t0 = Date.now();
      const outcome = await Promise.race([s.fetchCipher(0).then(() => 'got it', () => 'gave up'), new Promise((r) => setTimeout(() => r('still waiting'), 50_000))]);
      const took = Date.now() - t0;
      const told = () => events.filter((e) => e.type === 'mirror' && e.url.startsWith(url)).map((e) => (e.type === 'mirror' ? e.detail : '')).join('; ');
      assert.equal(outcome, 'gave up', `the segment was held ${took} ms by a take-back the mint never answered (${held.length} swaps held)`);
      assert.ok(took >= 29_000 && took < 50_000, `gave up after ${took} ms`);
      assert.match(told(), /503 busy; the token could not be taken back yet \(the mint did not answer\): trying again/);
      assert.doesNotMatch(told(), /not paying it again/, 'not blamed on the seeder');
      release();
      await until(() => /token taken back after all/.test(told()), 30_000);
      assert.equal(s.bandwidth, 0, 'nothing paid to the seeder in the end');
      assert.equal(s.spent, before - wallet.balance, 'only the fees of making and taking it back');
    } finally {
      release();
      await new Promise<void>((r) => seederSrv.close(() => r()));
      proxy.closeAllConnections();
      await new Promise<void>((r) => proxy.close(() => r()));
    }
  });

  it('a seeder that takes the token, answers 200 and drips the bytes (1 KiB/s) is given up within 20 s, not held for the whole time limit (35 s here); the first time it is backed off, not blamed', { timeout: 90_000 }, async () => {
    const m = video.signed.manifest;
    const collector = await ViewerWallet.open(MINT);
    let drips = 0;
    const drip = createServer(async (req, res) => {
      const token = req.headers['x-cashu'];
      if (typeof token !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [MINT], undefined, true).toEncodedCreqA() }).end('payment required');
      await collector.receive(token).catch(() => 0); // redeemed, as a seeder does before it serves
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(2_000_000) });
      const timer = setInterval(() => (drips++, res.write(Buffer.alloc(1024))), 1_000);
      res.on('close', () => clearInterval(timer));
    });
    await new Promise<void>((r) => drip.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(drip.address() as { port: number }).port}`;
    try {
      const wallet = await ViewerWallet.open(MINT);
      await wallet.topUp(20);
      const events: SessionEvent[] = [];
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 0, onEvent: (e) => events.push(e),
        sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`], seeders: () => [{ url, price: 1 }],
      });
      const t0 = Date.now();
      await assert.rejects(s.fetchCipher(0));
      const took = Date.now() - t0;
      const told = events.filter((e) => e.type === 'mirror' && e.url.startsWith(url)).map((e) => (e.type === 'mirror' ? e.detail : '')).join('; ');
      assert.ok(took < 30_000, `held ${took} ms by a seeder that sent ${drips} KiB (${told})`);
      assert.match(told, /200, but the bytes came too slowly/);
      assert.match(told, /the seeder kept the token \(lost 1 sat\); not sending it another for this segment/, 'backed off the first time (its bytes may have been coming), not blamed');
    } finally {
      drip.closeAllConnections();
      await new Promise<void>((r) => drip.close(() => r()));
    }
  });

  it('a take-back that finds no room to write itself down says so (the token kept in this page only), and the token comes back once there is room', { timeout: 60_000 }, async () => {
    const m = video.signed.manifest;
    const quota = new Quota();
    const seederSrv = createServer((req, res) => {
      if (typeof req.headers['x-cashu'] !== 'string') return void res.writeHead(402, { 'X-Cashu': new PaymentRequest(undefined, undefined, 1, 'sat', [MINT], undefined, true).toEncodedCreqA() }).end('payment required');
      quota.full(); // the device's storage fills up while the paid request is out
      res.writeHead(503, { 'X-Reason': 'busy' }).end('busy');
    });
    await new Promise<void>((r) => seederSrv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(seederSrv.address() as { port: number }).port}`;
    try {
      const wallet = await ViewerWallet.open(MINT, { store: quota.store() });
      await wallet.topUp(20);
      const before = wallet.balance;
      const events: SessionEvent[] = [];
      const s = new KeySession(m, manifestUrl, wallet, {
        budget: 100, mode: 'online', seedTokens: true, patienceMs: 0, onEvent: (e) => events.push(e),
        sources: (i) => [`http://127.0.0.1:1/${m.segments[i]!.cipherSha256}`], seeders: () => [{ url, price: 1 }],
      });
      await assert.rejects(s.fetchCipher(0));
      const told = () => events.filter((e) => e.type === 'mirror' && e.url.startsWith(url)).map((e) => (e.type === 'mirror' ? e.detail : '')).join('; ');
      assert.match(told(), /no room on this device to write the take-back down: kept in this page only, so closing it loses it/);
      assert.doesNotMatch(told(), /not paying it again/, 'not blamed on the seeder');
      quota.limit = Infinity; // room again
      await until(() => /token taken back after all/.test(told()), 20_000);
      assert.equal(s.bandwidth, 0, 'nothing paid to the seeder in the end');
      assert.equal(s.spent, before - wallet.balance, 'only the fees of making and taking it back');
    } finally {
      await new Promise<void>((r) => seederSrv.close(() => r()));
    }
  });
});
