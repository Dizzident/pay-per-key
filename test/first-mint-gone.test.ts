/** A key server whose first mint is gone for good, and that has others: it goes on with those after a day, with nobody looking after it. Needs a test mint (PPK_MINT). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getTokenMetadata } from '@cashu/cashu-ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { pubkeyOf, sign } from '../src/tube/nostr.ts';
import { putVideo } from './maxreview-lib.ts';
import { front } from './maxreview3-lib.ts';
import { Cleanup, makeVideo, newSk, noMint, sleep } from './reviewret-lib.ts';

/** A day, here. */
const GONE = 2500;
const DOWN = () => [502, 'Bad gateway'] as [number, string];

async function setup(clean: Cleanup) {
  const [a, b] = [await front(clean), await front(clean)];
  const out = await mkdtemp(join(tmpdir(), 'ppk-gone-'));
  clean.add(() => rm(out, { recursive: true, force: true }));
  const v = makeVideo({ segments: 16, bytes: 16, price: 10 });
  await putVideo(out, v, { commission: { max: 50 } });
  const log: string[] = [];
  const start = async () => {
    const ks = await startKeyServer({ outDir: out, mintUrl: a.url, mints: [b.url], stateFile: join(out, 'ks.db'), referralEpochSec: 0, log: (m) => void log.push(m), channels: { privkey: newSecpKey().sk }, firstMintGoneMs: GONE, awayCheckMs: 200 });
    clean.add(() => ks.close().catch(() => undefined));
    return ks;
  };
  const site = newSk();
  let n = 0;
  const buy = async (ks: { url: string }, w: ViewerWallet) =>
    (await fetch(`${ks.url}/content/${v.manifest.contentId}/key/${n++ % 16}`, { headers: { 'X-Cashu': (await w.pay(10)).token, 'X-PPK-Referrer': pubkeyOf(site), 'X-PPK-Commission': '50' } })).status;
  const claim = async (ks: { url: string }, mint?: string) => {
    const url = `${ks.url}/referrals/claim`;
    const auth = sign({ kind: 27235, content: String(n++), tags: [['u', url], ['method', 'POST'], ['payout', newSecpKey().pk], ...(mint ? [['mint', mint]] : [])] }, site);
    const r = await fetch(url, { method: 'POST', headers: { Authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}` } });
    return { status: r.status, ...((await r.json()) as { token?: string; owedMsat?: number; error?: string }) };
  };
  /** The mints it asks a buyer to pay at. */
  const offered = async (ks: { url: string }) => (await (await fetch(`${ks.url}/channel/info?mint=${encodeURIComponent(a.url)}`)).status) === 200;
  const until = async (what: () => boolean | Promise<boolean>, ms = 15_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await what()) return true;
    return false;
  };
  return { a, b, start, buy, claim, offered, until, log };
}

describe('a key server with two mints, whose first one is gone', { skip: noMint, timeout: 120_000 }, () => {
  it('takes no more money there after a day, pays sites where they have a wallet, and takes it up again when it answers', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await setup(clean);
    const ks = await s.start();
    const [wa, wb] = [await ViewerWallet.open(s.a.url), await ViewerWallet.open(s.b.url)];
    await Promise.all([wa.topUp(100), wb.topUp(100)]);
    assert.deepEqual([await s.buy(ks, wa), await s.buy(ks, wb), await s.buy(ks, wb)], [200, 200, 200], 'control: both are taken');
    const held = ks.balances()[s.a.url]!.balance;
    assert.ok(held > 0);
    s.a.instead = DOWN;
    await sleep(800);
    assert.ok(await s.offered(ks), 'not after a moment: a mint may be away for hours');
    assert.ok(await s.until(async () => !(await s.offered(ks))), 'its first mint does not answer for a day, and it offers it still: ecash of nobody would be taken for keys');
    assert.equal(await s.buy(ks, wb), 200, 'the other mint is as good as before');
    const none = await s.claim(ks);
    t.diagnostic(`a claim that names no mint: ${JSON.stringify(none)}`);
    assert.ok(none.status === 503 && !none.token && none.owedMsat! > 0, 'a site that does not say where its wallet is keeps what it is owed');
    const paid = await s.claim(ks, s.b.url);
    assert.ok(paid.token, `commission: ${paid.error}`);
    assert.equal(getTokenMetadata(paid.token).mint, s.b.url);
    s.a.instead = undefined;
    assert.ok(await s.until(() => s.offered(ks)), 'it answers again, and is offered again');
    assert.equal(ks.balances()[s.a.url]!.balance, held, 'nothing that it held is lost');
    assert.equal(await s.buy(ks, wa), 200);
  });

  it('starts without it after a day, also if it was started again in between, and has what it held there when it answers', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await setup(clean);
    let ks = await s.start();
    const [wa, wb] = [await ViewerWallet.open(s.a.url), await ViewerWallet.open(s.b.url)];
    await Promise.all([wa.topUp(100), wb.topUp(100)]);
    assert.equal(await s.buy(ks, wa), 200);
    const held = ks.balances()[s.a.url]!.balance;
    s.a.instead = DOWN;
    await sleep(500);
    await ks.close();
    const t0 = Date.now();
    const up = await Promise.race([s.start(), sleep(20_000).then(() => undefined)]);
    assert.ok(up, 'it waits for ever for a mint that is gone, and sells nothing at the other');
    ks = up;
    t.diagnostic(`it started ${((Date.now() - t0) / 1000).toFixed(1)} s later, with a day of ${GONE / 1000} s`);
    assert.ok(Date.now() - t0 > GONE - 1500, 'and not at once');
    assert.equal(await s.buy(ks, wb), 200);
    assert.ok(!(await s.offered(ks)));
    s.a.instead = undefined;
    assert.ok(await s.until(() => s.offered(ks)), 'it answers again');
    assert.equal(ks.balances()[s.a.url]!.balance, held, 'what it held there');
    assert.equal(await s.buy(ks, wa), 200);
  });

  it('does not take it for gone while the other one does not answer either: it may be its own line', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await setup(clean);
    const ks = await s.start();
    (s.a.instead = DOWN), (s.b.instead = DOWN);
    await sleep(GONE + 1500);
    assert.ok(await s.offered(ks));
  });
});
