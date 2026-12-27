/** A channel given away just after it was closed at what was used: the creator gets the rest, as the viewer meant, and nobody else does. Needs a test mint (PPK_MINT). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import type { ChannelStatus, CloseRequest } from '../src/lib/channel-wire.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { putVideo } from './maxreview-lib.ts';
import { memoryStore } from './linkability-model.ts';
import { Cleanup, MINT, makeVideo, noMint, sleep } from './reviewret-lib.ts';

const CAPACITY = 64;
/** (As in a browser: the change of a close is fetched later, so it is still there when the page goes. Not after a settle() of everything: "Close all".) */
const LATER = { changeDelaySec: [3600, 3600] as [number, number] };
async function scene(clean: Cleanup, sweepDelaySec: [number, number]) {
  const out = await mkdtemp(join(tmpdir(), 'ppk-late-'));
  clean.add(() => rm(out, { recursive: true, force: true }));
  const v = makeVideo({ segments: 4, bytes: 16, price: 1 });
  await putVideo(out, v);
  const sk = newSecpKey().sk;
  const log: string[] = [];
  let port = 0;
  const start = async () => {
    const ks = await startKeyServer({ outDir: out, mintUrl: MINT, stateFile: join(out, 'ks.db'), port, log: (m) => void log.push(m), channels: { privkey: sk, sweepDelaySec } });
    port = Number(new URL(ks.url).port);
    clean.add(() => ks.close().catch(() => undefined));
    return ks;
  };
  const ks = await start();
  const wallet = await ViewerWallet.open(MINT);
  await wallet.topUp(200);
  const store = memoryStore();
  const payer = await ChannelPayer.load(wallet, store as never, LATER);
  const { res } = await payer.buy(ks.url, `${ks.url}/content/${v.manifest.contentId}/key/0`, 1, { capacity: CAPACITY, lifetime: 3600 });
  assert.equal(res.status, 200);
  const id = payer.list()[0]!.channelId;
  const [url, init] = payer.giveAwayRequest(id);
  const status = async () => (await (await fetch(`${ks.url}/channel/${id}`)).json()) as ChannelStatus;
  const until = async (what: () => boolean, ms = 15_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (what()) return true;
    return false;
  };
  return { ks, start, wallet, store, payer, id, url, init, status, until, log };
}

describe('a channel given away after its close', { skip: noMint, timeout: 60_000 }, () => {
  it('goes to the creator, also after a restart in between; not to whoever sends another key', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await scene(clean, [2, 2]);
    await s.payer.settle(s.ks.url);
    assert.equal((await s.status()).closed!.balance, 1, 'control: closed at what was used');
    const body = JSON.parse(String(s.init.body)) as CloseRequest;
    const wrong = await fetch(s.url, { ...s.init, body: JSON.stringify({ ...body, key: newSecpKey().sk }) });
    assert.equal(wrong.status, 200);
    assert.ok(!s.log.some((m) => /gave the rest after/.test(m)), 'a key that is not the channel’s');
    for (let i = 0; i < 2; i++) assert.equal((await fetch(s.url, s.init)).status, 200); // (it is sent twice)
    assert.equal(s.log.filter((m) => /gave the rest after/.test(m)).length, 1);
    await s.ks.close();
    const ks = await s.start();
    assert.ok(await s.until(() => ks.purse() >= CAPACITY - 2), `the key server holds ${ks.purse()} of ${CAPACITY}`);
    t.diagnostic(`it holds ${ks.purse()} of ${CAPACITY}; ${s.log.filter((m) => /what the payer gave/.test(m)).join('; ')}`);
  });

  it('ends the later check of a viewer who asked for one', async (t) => {
    const clean = new Cleanup();
    t.after(clean.run);
    const s = await scene(clean, [0, 0]);
    // The page's own settle closes it at what was used, but the page has gone by then: its record is as it was.
    const copy = memoryStore();
    for (const [k, v] of s.store.entries.all()) copy.entries.set(k, v);
    const other = await ChannelPayer.load(s.wallet, copy as never, LATER);
    s.payer.giveUp(s.id, true);
    await other.settle(s.ks.url);
    assert.equal((await fetch(s.url, s.init)).status, 200);
    assert.ok(await s.until(() => s.ks.purse() >= CAPACITY - 2), 'control: the creator has it');
    const r = await s.payer.checkGiven(s.id);
    assert.deepEqual(r, { returned: 0, done: true });
    assert.equal(s.payer.list().length, 0, 'and its record goes');
  });
});
