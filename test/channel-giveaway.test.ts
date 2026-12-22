/**
 * Leftover channels (docs/CHANNELS.md, "Leftover channels"): a viewing's
 * channel holds at most CHANNEL_SEGMENTS keys, and a viewing cut short gives
 * what is left in it to the creator at pagehide, through the same OHTTP path
 * as all key-server traffic (prepared in advance: nothing async can run as
 * the page goes).
 */
import { describe, it, before, after } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { startSeeder } from '../src/lib/seeder.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { KeySession } from '../src/web/session.ts';
import { GiveAway, directPrepare, type Prepare } from '../src/web/give-away.ts';
import { memoryStore } from './linkability-model.ts';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { attachOhttpGateway } from '../src/lib/ohttp-gateway.ts';
import { startOhttpRelay } from '../src/lib/ohttp-relay.ts';
import { GATEWAY_PATH, installOhttp } from '../src/lib/ohttp.ts';
import { CHANNEL_SEGMENTS, channelCapacity } from '../src/web/session.ts';

describe('leftover channels', () => {
  it('a channel holds at most 16 keys, so a tab closed mid-video leaves at most 16 keys’ worth (scripts/bench-channel-size.ts: no rebuffering added)', () => {
    assert.equal(CHANNEL_SEGMENTS, 16);
    assert.equal(channelCapacity(1000, 3), 16 * 3, 'a long video: 16 keys per channel');
    assert.equal(channelCapacity(5, 3), 5 * 3, 'the rest of a short video');
    assert.equal(channelCapacity(0, 3), 3, 'at least one key');
  });

  it('the give-away goes through the OHTTP relay as a request encapsulated in advance, sent at once with keepalive and no credentials', async () => {
    const seen: { method?: string; url?: string; body: string }[] = [];
    const target = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString() });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(target.address() as { port: number }).port}`;
    const gw = await attachOhttpGateway(target);
    const relay = await startOhttpRelay({});
    const sent: { url: string; init?: RequestInit }[] = [];
    const native = globalThis.fetch;
    const spy: typeof fetch = (input, init) => (sent.push({ url: String(input), init }), native(input, init));
    const inst = installOhttp({ relay: relay.url, keys: { [`${base}${GATEWAY_PATH}`]: await gw.pins() }, check: 'off', mode: 'require', fetch: spy });
    try {
      const body = JSON.stringify({ sig: 'ab', final: { channel_id: 'cd', balance: 16, signature: 'ef' } });
      const ready = await inst.prepare(`${base}/channel/${'c'.repeat(64)}/close`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      assert.ok(ready, 'prepared');
      assert.equal(sent.length, 0, 'nothing sent while preparing (the key is pinned: no fetch)');
      ready.send(); // at pagehide: synchronous
      assert.equal(sent.length, 1, 'sent at once, not after an await');
      assert.ok(sent[0]!.url.startsWith(`${relay.url}/relay?gateway=`), `to the relay, not to the key server: ${sent[0]!.url}`);
      assert.equal(sent[0]!.init?.keepalive, true);
      assert.equal(sent[0]!.init?.credentials, 'omit');
      assert.ok(!new TextDecoder().decode(sent[0]!.init?.body as ArrayBuffer).includes('"final"'), 'the relay cannot read it');
      for (let i = 0; i < 50 && !seen.length; i++) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(seen, [{ method: 'POST', url: `/channel/${'c'.repeat(64)}/close`, body }], 'the key server gets the close, through the gateway');

      // Required OHTTP and no gateway for the server: nothing is prepared, so nothing goes out directly.
      assert.equal(await inst.prepare('http://127.0.0.1:9/channel/x/close', { method: 'POST', body: '{}' }), undefined);
    } finally {
      inst.uninstall();
      await relay.close();
      await new Promise((r) => target.close(r));
    }
  });
});

// ------------------------------------------------------------------ against the test mint

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('leftover channels at the key server (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  const SITE = 'a'.repeat(64);
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  /** Closes every channel when asked to close expiring ones: a give-away that never arrived, closed by the key server at the last balance. */
  let ksCloser: Awaited<ReturnType<typeof startKeyServer>>;
  let files: Awaited<ReturnType<typeof startSeeder>>;
  let video: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-giveaway-'));
    const common = { outDir: root, mintUrl: MINT, stateFile: ':memory:', referralEpochSec: 0 } as const;
    ks = await startKeyServer({ ...common, channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    ksCloser = await startKeyServer({ ...common, channels: { privkey: newSecpKey().sk, minLifetime: 1, closeMarginSec: 7200, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    files = await startSeeder({ roots: { '/content': join(root, 'public') } });
    video = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'give-away' });
    // The creator allows sites up to 10% commission on this video.
    await writeFile(join(root, 'private', video.contentId, 'terms.json'), JSON.stringify({ commission: { max: 10 } }));
  });
  after(async () => {
    await ks.close();
    await ksCloser.close();
    await files.close();
    await rm(root, { recursive: true, force: true });
  });

  /** One key of the 4-key video through a site (10% commission), then the tab closes: the give-away goes. */
  async function cutShort(server: { url: string }, o: { copies?: { n: number }; keep?: boolean; lose?: boolean } = {}) {
    const wallet = await ViewerWallet.open(MINT);
    await wallet.topUp(40);
    const payer = await ChannelPayer.load(wallet, memoryStore());
    const m = { ...video.signed.manifest, keyServer: server.url };
    const s = new KeySession(m, `${files.url}/content/${video.contentId}/manifest.json`, wallet, { budget: 100, mode: 'channel', channels: payer, referral: { pubkey: SITE, percent: 10 }, onEvent: () => undefined });
    await s.buyKey(0);
    const prepare: Prepare = async (url, init) => {
      const p = await directPrepare(url, init);
      return { send: () => (o.copies && o.copies.n++, o.lose ? undefined : p!.send()) };
    };
    const ga = new GiveAway(s, prepare, { keep: () => !!o.keep });
    await ga.arm();
    const id = payer.list()[0]!.channelId;
    assert.equal(ga.fire(), 1);
    return { wallet, payer, id };
  }
  const status = (server: { url: string }, id: string) => fetch(`${server.url}/channel/${id}`).then((r) => r.json() as Promise<{ closed: { balance: number } | null; consumed: number; capacity: number }>);
  const owed = (server: { url: string }) => fetch(`${server.url}/referrals/${SITE}`).then(async (r) => ((await r.json()) as { owedMsat: number }).owedMsat);
  async function closed(server: { url: string }, id: string) {
    for (let i = 0; i < 100; i++) {
      const st = await status(server, id);
      if (st.closed) return st;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail('the key server never closed the channel');
  }

  it('a given-away channel credits the site its commission on the whole closing balance, not only the keys sold', async () => {
    const before = await owed(ks);
    const { id } = await cutShort(ks);
    const st = await closed(ks, id);
    assert.deepEqual([st.closed!.balance, st.consumed], [4, 1], 'closed at the whole capacity, one key sold');
    for (let i = 0; i < 20 && (await owed(ks)) - before < 400; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal((await owed(ks)) - before, 400, '10% of 4 sat: 100 msat for the key sold, 300 for the 3 sat given');
  });

  it('the give-away goes twice (two encapsulations); the key server closes once and credits once', async () => {
    const before = await owed(ks);
    const closes = ks.stats.channelsClosed;
    const copies = { n: 0 };
    const { id } = await cutShort(ks, { copies });
    assert.equal(copies.n, 2, 'two copies sent');
    await closed(ks, id);
    await new Promise((r) => setTimeout(r, 500)); // the second copy, too
    assert.equal(ks.stats.channelsClosed - closes, 1, 'one close');
    assert.equal((await owed(ks)) - before, 400, 'credited once');
  });

  it('opt-in check: the record is kept (not left over, not "Close all"); a give-away that arrived leaves nothing to find', async () => {
    const { wallet, payer, id } = await cutShort(ks, { keep: true });
    const c = payer.list().find((x) => x.channelId === id)!;
    assert.equal(c.state, 'given');
    assert.ok(c.checkAfter! > c.expiry, `checked only after the channel's lifetime (${c.checkAfter} > ${c.expiry})`);
    assert.equal(payer.leftOver, 0);
    assert.equal(payer.lockedRemaining, 0);
    assert.equal((await payer.settle()).closed, 0, '"Close all" leaves it alone');
    assert.deepEqual(payer.givenDue(c.expiry), [], 'not due before its time');
    assert.deepEqual(payer.givenDue(c.checkAfter!), [id]);
    await closed(ks, id);
    const bal = wallet.balance;
    assert.deepEqual(await payer.checkGiven(id), { returned: 0, done: true });
    assert.equal(wallet.balance, bal);
    assert.deepEqual(payer.list(), [], 'the record is gone after the check');
  });

  it('opt-in check: a give-away that never arrived (the key server closed at the last balance) brings the change back', async () => {
    const { wallet, payer, id } = await cutShort(ksCloser, { keep: true, lose: true });
    assert.equal((await status(ksCloser, id)).closed, null, 'nothing arrived');
    await ksCloser.closeExpiringChannels();
    const st = await closed(ksCloser, id);
    assert.equal(st.closed!.balance, 1, 'closed at the one key signed for');
    const bal = wallet.balance;
    const r = await payer.checkGiven(id);
    assert.ok(r.done && r.returned >= 2, `the 3 sat of change, less fees, back: ${JSON.stringify(r)}`);
    assert.equal(wallet.balance, bal + r.returned);
    assert.deepEqual(payer.list(), []);
  });
});
