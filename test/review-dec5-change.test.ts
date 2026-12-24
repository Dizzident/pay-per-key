/**
 * Adversarial review, round 5: change kept for a wallet that could not store
 * it (947974a: `retire` keeps a record only if what the wallet holds unsaved
 * grew; what is fetched again goes through `adopt`). Each test asserts what
 * should hold, so it fails while its finding stands.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deserializeProofs } from '@cashu/cashu-ts';
import { generateCreatorKeys } from '../src/lib/crypto.ts';
import { packageContent, type PackageResult } from '../src/lib/packager.ts';
import { startKeyServer } from '../src/lib/keyserver.ts';
import { ViewerWallet } from '../src/lib/viewer-wallet.ts';
import { ChannelPayer } from '../src/lib/channel-payer.ts';
import { newSecpKey } from '../src/lib/locked.ts';
import { Quota } from './quota-store.ts';

const MINT = process.env.PPK_MINT ?? 'http://127.0.0.1:3338';
const mintUp = await fetch(`${MINT}/v1/info`).then((r) => r.ok, () => false);

describe('review-dec5: change the wallet could not store (needs the test mint)', { skip: !mintUp && `no mint at ${MINT}` }, () => {
  let root: string;
  let ks: Awaited<ReturnType<typeof startKeyServer>>;
  let v: PackageResult;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'ppk-rd5-change-'));
    ks = await startKeyServer({ outDir: root, mintUrl: MINT, stateFile: ':memory:', channels: { privkey: newSecpKey().sk, minLifetime: 1, checkMs: 3_600_000, checkOutputsMs: 3_600_000 } });
    v = await packageContent({ generateSeconds: 16, segmentSeconds: 4, unit: 'sat', keyServer: ks.url, mints: [MINT], creator: generateCreatorKeys(), outDir: root, pricePerSegment: 1, title: 'rd5-change' });
  });
  after(async () => {
    await ks?.close();
    await rm(root, { recursive: true, force: true });
  });

  /** A viewing that used `used` of a 16-sat channel, settled: its change waits. */
  async function viewing(used: number) {
    const qw = new Quota();
    const qc = new Quota();
    const ws = qw.store();
    const cs = qc.store();
    const w = await ViewerWallet.open(MINT, { store: ws });
    await w.topUp(60);
    const payer = await ChannelPayer.load(w, cs, { sweepsBy: 'caller' });
    const url = `${ks.url}/content/${v.contentId}/key/0`;
    const p = await payer.pay(ks.url, used, { capacity: 16, lifetime: 3600, scope: 'v' }, new URL(url).pathname);
    assert.equal((await fetch(url, { headers: { 'X-PPK-Channel': p.header } })).status, 200);
    const { later } = await payer.settle(undefined, { scope: 'v' });
    return { qw, ws, cs, w, payer, later, id: payer.list().find((c) => c.state === 'change')!.channelId };
  }

  it('a top-up held in the tab is stored while the sweep is at the mint, and takes the room there was: the sweep’s own change, now held, keeps its record (it would be lost with the page)', { timeout: 60_000 }, async () => {
    const { qw, ws, cs, w, payer, later, id } = await viewing(3);
    assert.equal(later, 13, '(precondition) the change waits');
    // Storage full: a top-up is held in this tab.
    qw.full(0);
    await w.topUp(63);
    assert.equal(w.unsavedBalance, 63, '(precondition) the top-up is held, unsaved');
    const rec = JSON.parse([...cs.m.values()][0]!) as { change: Parameters<typeof deserializeProofs>[0] };
    const change = new Set(deserializeProofs(rec.change).map((x) => x.secret));
    // While the sweep's swap is at the mint, room comes for the top-up (the wallet's own retry timer stores it), and no more.
    const native = globalThis.fetch;
    let flushed = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = await native(input, init);
      if (String(input instanceof Request ? input.url : input).endsWith('/v1/swap') && typeof init?.body === 'string' && (JSON.parse(init.body) as { inputs: { secret: string }[] }).inputs.some((i) => change.has(i.secret))) {
        qw.limit = Infinity;
        assert.equal(await w.saveUnsaved(), true);
        qw.full(0);
        flushed++;
      }
      return r;
    }) as typeof fetch;
    try {
      assert.equal((await payer.sweepChange(id)).done, true, '(precondition) swept at the mint');
    } finally {
      globalThis.fetch = native;
    }
    assert.deepEqual({ flushed, unsaved: w.unsavedBalance }, { flushed: 1, unsaved: 12 }, '(precondition) the top-up is stored; the 12 swept are held in this tab only');
    // The page goes. The next visit has room.
    const stored = w.balance;
    w.pageGone();
    payer.pageGone();
    qw.limit = Infinity;
    const w2 = await ViewerWallet.open(MINT, { store: ws });
    const p2 = await ChannelPayer.load(w2, cs, { sweepsBy: 'caller' });
    assert.equal(w2.balance, stored, '(precondition) what was stored is there');
    const listed = p2.list().length;
    await p2.settle(); // "Close all"
    // (Less the 1 sat fee of taking it in again: accepted.)
    assert.ok(w2.balance - stored >= 11, `the 12 sat of change swept are gone: ${listed} records left at the next visit (retire: unsaved 12 is not above the 63 before, so the record was forgotten, and its outputs are random); "Close all" gave ${w2.balance - stored}`);
  });

  it('1 sat of change the wallet could not store does not stay listed as left over for ever: "Close all" takes it back or lets it go', { timeout: 60_000 }, async () => {
    const { qw, ws, cs, w, payer, later, id } = await viewing(14);
    qw.full(0);
    assert.equal((await payer.sweepChange(id)).done, true, '(precondition) swept');
    assert.equal(w.unsavedBalance, 1, `(precondition) 1 sat held, of ${later}`);
    w.pageGone();
    payer.pageGone();
    qw.limit = Infinity;
    const w2 = await ViewerWallet.open(MINT, { store: ws });
    const p2 = await ChannelPayer.load(w2, cs, { sweepsBy: 'caller' });
    const before = w2.balance;
    for (let i = 0; i < 3; i++) await p2.settle();
    assert.deepEqual({ leftOver: p2.leftOver, records: p2.list().length }, { leftOver: 0, records: 0 }, `after "Close all" three times: gained ${w2.balance - before}, still ${p2.leftOver} sat "left over"`);
  });
});
